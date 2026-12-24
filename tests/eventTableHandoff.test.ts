import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { newBackupKey } from '../src/net/backup';
import type { Director } from '../src/net/director';
import { RemoteTable } from '../src/net/director/remote';
import { sealSave, takeOver, type DirectorSave } from '../src/net/director/standby';
import { LocalTable } from '../src/net/director/tables';
import type { Host } from '../src/net/host';
import { CODE, director, FakeEscrow, Net, Phone, settle } from './eventHarness';
import './games';

/**
 * A tournament's tables on players' phones, changing hands: a host knocked out of a poker
 * tournament hands their table on, on purpose, and it plays on at once; and a director back from a
 * reload (or a standby) still takes over a table whose host has gone for good.
 */

const POKER = { name: 'Poker', format: 'mtt', host: 'player', minutes: 1000 } as const;
const seated = (n: number) => ({ seats: n, sides: Array.from({ length: n }, (_, i) => [i]) });
const total = (d: Director) => Object.values(d.event.mtt!.chips).reduce((a, b) => a + b, 0);
const entrant = (d: Director, cid: string) => d.event.entrants.find((e) => e.members[0] === cid)!.id;
describe('a tournament table on a phone changes hands', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  /** Tables of four hosted on phones: `people`, and bots to fill the first. */
  async function table(people: string[], options = { stack: 1000, bigBlind: 20 }) {
    const net = new Net();
    const escrow = new FakeEscrow(net);
    const first = director(
      net,
      { ...POKER, game: { id: 'holdem', options }, ...seated(4) },
      { backup: { key: newBackupKey(), token: newBackupKey(), escrow } },
    );
    const phones = people.map((n) => new Phone(net, n, escrow));
    for (let i = people.length; i < 4; i++) first.registry.addBot();
    await settle();
    expect(first.desk.start()).toBeNull();
    await settle();
    const h = phones.find((p) => p.host)!;
    const done = () => {
      phones.forEach((p) => p.sleep());
      first.desk.close();
      first.d.close();
    };
    return { ...first, first, phones, h, done };
  }

  /** Play on until `h`, hosting, is knocked out (nearly all their chips given away between hands). */
  async function knockOut(d: Director, h: Phone) {
    const host = h.host!;
    const me = host.lobby.playing!.indexOf(h.id.cid);
    for (let i = 0; i < 1500 && d.event.mtt!.chips[entrant(d, h.id.cid)] > 0; i++) {
      const p = host.state!.players;
      const next = p.findIndex((x, k) => k !== me && x.chips > 0);
      if (host.state!.phase === 'handOver' && p[me].chips > 1) {
        p[next].chips += p[me].chips - 1;
        p[me].chips = 1;
      }
      if (!host.step()) break;
      await settle(100);
    }
    expect(d.event.mtt!.chips[entrant(d, h.id.cid)]).toBe(0);
  }

  it('its host is knocked out: another player’s phone hosts it within a few seconds, from the end of that hand', async () => {
    const { d, desk, phones, h, done } = await table(['Ann', 'Bo', 'Cy', 'Di']);
    await knockOut(d, h);
    const chips = { ...d.event.mtt!.chips };
    const { v } = h.host!.state!;
    const seats = h.host!.lobby.seats.map((s) => s.id);
    await settle(4000);
    // the knocked-out host is at the event now, and someone still in it hosts the table
    expect(h.host).toBeNull();
    expect(h.at?.table).toBe(0);
    const next = phones.find((p) => p.host)!;
    expect(chips[entrant(d, next.id.cid)]).toBeGreaterThan(0);
    expect(next.host!.state!.v).toBeGreaterThanOrEqual(v);
    expect(next.host!.lobby.seats.map((s) => s.id)).toEqual(seats);
    // the director follows it there: linked up, and hosted by them
    const link = d.link(1) as RemoteTable;
    expect(link).toBeInstanceOf(RemoteTable);
    expect(link).toMatchObject({ hostCid: next.id.cid, left: false });
    expect(link.link).toBeTruthy();
    expect(desk.tiles().get(1)).toMatchObject({ linked: true, host: next.id.cid });
    // and it plays on: the same chips, the same player out, their next hand counted
    expect(d.event.mtt!.chips).toEqual(chips);
    const hand = d.event.rounds[0].tables[0].report!.hand!;
    for (let i = 0; i < 300 && d.event.rounds[0].tables[0].report!.hand === hand; i++) {
      next.host!.step();
      await settle(100);
    }
    expect(d.event.rounds[0].tables[0].report!.hand).toBe(hand + 1);
    expect(total(d)).toBe(4000);
    expect(d.event.mtt!.out.filter((x) => x === entrant(d, h.id.cid))).toHaveLength(1);
    done();
  }, 60_000);

  it('…with only bots left there: the director hosts it, as soon', async () => {
    const { d, phones, h, done } = await table(['Ann']);
    await knockOut(d, h);
    const chips = { ...d.event.mtt!.chips };
    await settle(5000);
    expect(phones.some((p) => p.host)).toBe(false);
    const link = d.link(1) as LocalTable;
    expect(link).toBeInstanceOf(LocalTable);
    expect(d.event.mtt!.chips).toEqual(chips);
    // and it plays on: its next hand counted
    const hand = d.event.rounds[0].tables[0].report!.hand!;
    for (let i = 0; i < 300 && d.event.rounds[0].tables[0].report!.hand === hand && link.step(); i++);
    expect(d.event.rounds[0].tables[0].report!.hand).toBe(hand + 1);
    done();
  }, 60_000);

  it('…and the phone it’s handed to can’t host it: the director does, once it’s been quiet, from the end of that hand', async () => {
    const { d, phones, h, done } = await table(['Ann', 'Bo', 'Cy', 'Di']);
    for (const p of phones) Object.assign(p, { takeOver: async () => {} });
    await knockOut(d, h);
    const chips = { ...d.event.mtt!.chips };
    const { v } = h.host!.state!;
    await settle(10_000);
    expect(d.link(1)).toMatchObject({ left: true, link: null });
    // (whoever asks meanwhile is sent there to play: nobody opens the table afresh)
    await settle(50_000);
    const { host } = d.link(1) as LocalTable;
    expect(d.link(1)).toBeInstanceOf(LocalTable);
    expect(host.state!.v).toBeGreaterThanOrEqual(v);
    expect(d.event.mtt!.chips).toEqual(chips);
    for (const p of phones) if (p !== h && chips[entrant(d, p.id.cid)] > 0) expect(p.client?.connected).toBe(true);
    done();
  }, 60_000);

  it('a whole tournament on players’ phones, two tables down to one, hosts knocked out as it goes: no table is left without a host, and one player has every chip', async () => {
    const { d, phones, done } = await table(['Ann', 'Bo', 'Cy', 'Di', 'Ed', 'Flo', 'Gus', 'Hal'], { stack: 1000, bigBlind: 100 });
    expect(d.event.rounds[0].tables).toHaveLength(2);
    /** Whoever hosts table `n` now: a phone, or the director. */
    const hostOf = (n: number): Host | undefined => {
      const l = d.link(n);
      return l instanceof LocalTable ? l.host : (phones.find((p) => p.host && p.at!.table === n && p.at!.room === l?.room)?.host ?? undefined);
    };
    const hosts = new Set<Host>();
    const without = new Map<number, number>();
    for (let i = 0; i < 6000 && d.event.phase === 'playing'; i++) {
      for (const t of d.event.rounds.at(-1)!.tables) {
        const host = hostOf(t.table);
        without.set(t.table, host ? 0 : (without.get(t.table) ?? 0) + 1);
        // (a few seconds to change hands, or for a new round's tables to open: never the 45 it takes to notice one's gone quiet)
        expect(without.get(t.table)).toBeLessThan(60);
        if (!host?.state) continue;
        hosts.add(host);
        host.step();
      }
      await settle(100);
    }
    expect(d.event.phase).toBe('done');
    expect(d.event.rounds.length).toBeGreaterThan(1);
    // (more than hosted each round's tables to start with: some changed hands)
    expect(hosts.size).toBeGreaterThan(d.event.rounds.flatMap((r) => r.tables.filter((t) => !t.carried)).length);
    expect(d.event.mtt!.out).toHaveLength(7);
    expect(new Set(d.event.mtt!.out).size).toBe(7);
    expect(Object.values(d.event.mtt!.chips).sort((a, b) => b - a)).toEqual([8000, 0, 0, 0, 0, 0, 0, 0]);
    done();
  }, 90_000);

  it('a phone that hosted its table comes back to it as a player, the way its director sends it', async () => {
    const { d, phones, h, done } = await table(['Ann', 'Bo', 'Cy', 'Di']);
    for (let i = 0; i < 6; i++) h.host!.step();
    await settle(3000);
    h.sleep();
    await settle(60_000);
    const { host } = d.link(1) as LocalTable;
    expect(host.lobby.seats.find((s) => s.id === h.id.cid)?.connected).toBe(false);
    h.wake();
    await settle(5000);
    expect(host.lobby.seats.find((s) => s.id === h.id.cid)?.connected).toBe(true);
    expect(phones.every((p) => p.client?.connected)).toBe(true);
    done();
  }, 60_000);

  it('the blinds went up after the backup a table was taken over from: it’s told again', async () => {
    const { d, h, done } = await table(['Ann', 'Bo', 'Cy', 'Di']);
    const host = h.host!;
    const play = async (at: () => Host | null, until: () => boolean) => {
      for (let i = 0; i < 400 && !until(); i++) {
        at()?.step();
        await settle(100);
      }
    };
    d.clockOn(1000 * 60_000);
    const link = d.link(1) as RemoteTable;
    // (the backup made at the hand's end, before the director's word about the blinds came back)
    await play(
      () => host,
      () => host.state!.phase === 'handOver',
    );
    const before = link.backup!;
    await settle(500);
    link.backup = before;
    const blinds = (x: Host) => (x.state!.data as { sb: number; bb: number }).bb;
    h.sleep();
    link.backup = before;
    await settle(60_000);
    const local = d.link(1) as LocalTable;
    expect(local).toBeInstanceOf(LocalTable);
    const level = d.view.mtt!.blinds.bb;
    expect(level).toBeGreaterThan(20);
    const hand = () => (local.host.state!.data as { handNo: number }).handNo;
    const first = hand();
    await play(
      () => local.host,
      () => hand() >= first + 2,
    );
    expect(blinds(local.host)).toBe(level);
    done();
  }, 60_000);

  /** One table of gin on a phone, a few moves in, whose host's phone then goes for good. */
  async function hostGone() {
    const net = new Net();
    const escrow = new FakeEscrow(net);
    const backup = { key: newBackupKey(), token: newBackupKey(), escrow };
    const first = director(net, { rounds: 1 }, { backup });
    const phones = ['Ann', 'Bo'].map((n) => new Phone(net, n, escrow));
    await settle();
    expect(first.desk.start()).toBeNull();
    await settle();
    const h = phones.find((p) => p.host)!;
    const other = phones.find((p) => p !== h)!;
    for (let i = 0; i < 6; i++) h.host!.step();
    await settle(35_000);
    // (its host still there: the director keeps its backup; a standby's copy, sent every few seconds, needn't)
    expect(first.save().desk.tables[1].backup).toMatchObject({ token: expect.any(String) });
    expect(first.save(true).desk.tables[1].backup).toBeUndefined();
    h.sleep();
    await settle(1000);
    expect(first.save(true).desk.tables[1].backup).toEqual(first.save().desk.tables[1].backup);
    const stop = async () => {
      first.desk.close();
      first.d.close();
      await settle(500);
    };
    /** The director now takes the table over, and it's played out. */
    const carriesOn = async (second: ReturnType<typeof director>) => {
      await settle(20_000);
      // (as long as any host gets, first, to be back)
      expect(second.d.link(1)).toBeInstanceOf(RemoteTable);
      await settle(40_000);
      const link = second.d.link(1) as LocalTable;
      expect(link).toBeInstanceOf(LocalTable);
      expect(other.client?.connected).toBe(true);
      for (let i = 0; i < 3000 && link.host.step(); i++);
      await settle(1000);
      expect(second.d.event.phase).toBe('between');
      phones.forEach((p) => p.sleep());
      second.desk.close();
      second.d.close();
    };
    return { net, escrow, backup, first, stop, carriesOn };
  }

  it('the director reloads after a table’s host has gone: it still takes the table over', async () => {
    const { net, backup, first, stop, carriesOn } = await hostGone();
    const save = JSON.parse(JSON.stringify(first.save())) as DirectorSave;
    await stop();
    await carriesOn(director(net, { rounds: 1 }, { restore: save, backup }));
  }, 60_000);

  it('a standby takes over after a table’s host has gone: so does it', async () => {
    const { net, escrow, backup, first, stop, carriesOn } = await hostGone();
    const copy = await sealSave(first.save(true));
    await stop();
    const save = (await takeOver({ code: CODE, blob: copy, token: backup.token, escrow, hostKey: 'new-host' })) as DirectorSave;
    await carriesOn(director(net, { rounds: 1 }, { restore: save, backup }));
  }, 60_000);
});
