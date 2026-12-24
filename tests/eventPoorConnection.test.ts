import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { newBackupKey } from '../src/net/backup';
import type { Desk } from '../src/net/director/desk';
import { RemoteTable } from '../src/net/director/remote';
import { roomEscrow, sealSave, takeOver, type DirectorSave, type Escrow } from '../src/net/director/standby';
import { LocalTable } from '../src/net/director/tables';
import { newSecret } from '../src/net/eventCrypto';
import { EventLink } from '../src/net/eventLink';
import type { Host } from '../src/net/host';
import { Uplink } from '../src/net/host/uplink';
import type { Transport } from '../src/net/transport';
import { CODE, director, FakeEscrow, Net, Phone, playOut, settle } from './eventHarness';
import './games';

/**
 * A tournament over bad connections: the director's own connection cut and back, messages lost with
 * nobody told, a standby that takes over from an old copy or whose answers are lost, and tables
 * held while they change hands.
 */

/** A table's hold, as its host has it. */
const held = (h: Host | null | undefined) => (h as unknown as { event: { held: boolean } | null })?.event?.held;
/** A phone's connection (its link's, or its table's): messages to it can be lost, with nobody told. */
const transportOf = (x: unknown) => (x as { transport: Transport }).transport;
/** The director's rooms, as its transports see them. */
const roomsOf = (desk: Desk) => [...(desk as unknown as { rooms: Map<string, { transport: Transport; peers: Map<string, unknown> }> }).rooms.values()];
/** The re-seating a poker director is waiting to do. */
const reseating = (d: unknown) => (d as { reseating: { tables: number[]; held: Set<number> } | null }).reseating;
const plan = (d: unknown) => (d as { plan(): void }).plan();

describe('a tournament over bad connections', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  async function setup(names = ['Ann', 'Bo', 'Cy', 'Di'], cfg = {}, escrowed = false) {
    const net = new Net();
    const escrow = new FakeEscrow(net);
    const backup = { key: newBackupKey(), token: newBackupKey() };
    const first = director(net, { rounds: 3, ...cfg }, { backup: { ...backup, escrow } });
    const phones = names.map((n) => new Phone(net, n, escrowed ? escrow : undefined));
    const standby = new EventLink(net.open, { code: CODE, cid: 'standby:1', name: 'Standby', secret: newSecret() }, { standby: backup.token });
    await settle();
    const copy = async () => {
      first.desk.sendBackup(await sealSave(first.save()));
      await settle(500);
      return standby.backup!.blob;
    };
    const stop = async () => {
      first.desk.close();
      first.d.close();
      await settle(500);
    };
    return { net, escrow, backup, first, phones, standby, copy, stop };
  }

  it('the director’s connection is cut and comes back, with nobody else told: phones and tables sign in again, and the results count', async () => {
    const { first, phones } = await setup();
    expect(first.desk.start()).toBeNull();
    await settle();
    // (its side saw everyone go and come back; theirs saw nothing: the relay held its place)
    for (const r of roomsOf(first.desk)) {
      const peers = [...r.peers.keys()];
      for (const p of peers) r.transport.onPeerLeave(p);
      for (const p of peers) r.transport.onPeerJoin(p);
    }
    await settle(5000);
    expect([...first.desk.tiles().values()].map((t) => t.linked)).toEqual([true, true]);
    expect(phones.map((p) => first.desk.online(p.id.cid))).toEqual([true, true, true, true]);
    await playOut(phones);
    await settle(5000);
    expect(first.d.event.phase).toBe('between');
    first.d.advance();
    await settle();
    expect(phones.map((p) => p.at?.round)).toEqual([2, 2, 2, 2]);
    phones.forEach((p) => p.sleep());
    first.desk.close();
  });

  it('a move lost on the way is sent again', async () => {
    const { first, phones } = await setup();
    first.desk.start();
    await settle();
    await playOut(phones);
    // one phone hears nothing for five seconds, on its link or at its table, just as the round is seated
    const p = phones.find((x) => !x.host)!;
    const lines = [transportOf(p.link), transportOf(p.client)];
    const were = lines.map((t) => t.onMessage);
    lines.forEach((t) => (t.onMessage = () => {}));
    first.d.advance();
    await settle(4000);
    expect(p.at?.round).toBe(1);
    lines.forEach((t, i) => (t.onMessage = were[i]));
    await settle(8000);
    expect(p.at?.round).toBe(2);
    phones.forEach((x) => x.sleep());
    first.desk.close();
  });

  it('a table’s host reloads: its old connection, told gone only later, doesn’t take the new one with it', async () => {
    const { net, first, phones } = await setup(['Ann', 'Bo']);
    first.desk.start();
    await settle();
    const h = phones.find((p) => p.host)!;
    const old = transportOf(h.uplink);
    const reallyLeave = old.leave.bind(old);
    old.onMessage = () => {};
    old.leave = () => {};
    h.uplink!.close();
    h.uplink = new Uplink(net.open, CODE, h.host!, { cid: h.id.cid, secret: h.id.secret, round: 1, table: 1 });
    await settle(3000);
    reallyLeave();
    await settle(3000);
    expect((first.d.link(1) as RemoteTable).link).toBeTruthy();
    first.d.link(1)!.hold(true);
    await settle(1000);
    expect(held(h.host)).toBe(true);
    phones.forEach((p) => p.sleep());
    first.desk.close();
  });

  it('a hold let go while the table’s host was away: it hears so when it’s back', async () => {
    const { net, first, phones } = await setup(['Ann', 'Bo']);
    first.desk.start();
    await settle();
    const h = phones.find((p) => p.host)!;
    first.d.link(1)!.hold(true);
    await settle(1000);
    expect(held(h.host)).toBe(true);
    h.uplink!.close();
    await settle(1000);
    first.d.link(1)!.hold(false);
    h.uplink = new Uplink(net.open, CODE, h.host!, { cid: h.id.cid, secret: h.id.secret, round: 1, table: 1 });
    await settle(3000);
    expect(held(h.host)).toBe(false);
    phones.forEach((p) => p.sleep());
    first.desk.close();
  });

  it('the director reloads while a table waits for its host to turn up: another player is still asked, in time', async () => {
    const { net, first, phones, stop } = await setup(['Ann', 'Bo']);
    // (whoever is asked to host is asleep)
    for (const p of phones) p.go = () => {};
    first.desk.start();
    await settle(5000);
    const asked = (first.d.link(1) as RemoteTable).hostCid;
    const save = JSON.parse(JSON.stringify(first.save())) as DirectorSave;
    await stop();
    const second = director(net, {}, { restore: save });
    await settle(30_000);
    expect((second.d.link(1) as RemoteTable).hostCid).toBe(asked);
    await settle(40_000);
    expect((second.d.link(1) as RemoteTable).hostCid).not.toBe(asked);
    phones.forEach((p) => p.sleep());
    second.desk.close();
  });

  it('a standby’s copy from the round before: everyone is brought back to that round, and it’s played', async () => {
    const { net, escrow, backup, first, phones, copy, stop } = await setup();
    first.desk.start();
    await settle();
    const blob = await copy();
    await playOut(phones);
    first.d.advance();
    await settle();
    expect(phones.map((p) => p.at?.round)).toEqual([2, 2, 2, 2]);
    await stop();
    const save = (await takeOver({ code: CODE, blob, token: backup.token, escrow, hostKey: 'n' })) as DirectorSave;
    const second = director(net, {}, { restore: save });
    // (nobody hosts round 1's tables now: they're given out again)
    await settle(75_000);
    expect(phones.map((p) => p.at?.round)).toEqual([1, 1, 1, 1]);
    expect([...second.desk.tiles().values()].map((t) => t.linked)).toEqual([true, true]);
    await playOut(phones, second.d);
    await settle(3000);
    expect(second.d.event.phase).toBe('between');
    phones.forEach((p) => p.sleep());
    second.desk.close();
  });

  it('taking over: a lost answer is asked for again under the same key, and a table’s room the relay holds on to is waited for', async () => {
    const { backup, first, copy } = await setup(['Ann', 'Bo'], { host: 'director' });
    first.desk.start();
    await settle();
    const blob = await copy();
    const table = first.d.link(1)!.room!;
    const asked: string[] = [];
    let n = 0;
    const escrow: Escrow = {
      deposit: () => {},
      async takeover(code, hostKey) {
        asked.push(`${code} ${hostKey}`);
        if (code === CODE) return ++n === 1 ? { error: 'offline' } : { key: backup.key };
        return asked.filter((a) => a.startsWith(code)).length < 4 ? { error: 'host-here' } : { key: backup.key };
      },
    };
    let got: DirectorSave | { error: string } | null = null;
    void takeOver({ code: CODE, blob, token: backup.token, escrow, hostKey: 'mine' }).then((r) => (got = r));
    await settle(20_000);
    expect(got).toMatchObject({ hostKey: 'mine' });
    expect(asked.filter((a) => a === `${CODE} mine`)).toHaveLength(2);
    expect(asked.filter((a) => a === `${table} mine`)).toHaveLength(4);
    first.desk.close();
  });

  it('…and a room that isn’t on our relay, or whose answer never comes, says so', async () => {
    const net = new Net();
    const got = takeOver({ code: CODE, blob: '', token: 't', escrow: roomEscrow((c) => net.open(c)), hostKey: 'k' });
    await settle(500);
    expect(await got).toEqual({ error: 'offline' });
  });

  it('a table one of its players has only asked for is still taken over here, if they never carry on', async () => {
    const { escrow, first, phones } = await setup(['Ann', 'Bo'], {}, true);
    first.desk.start();
    await settle();
    const host = phones.find((p) => p.host)!;
    for (let i = 0; i < 6; i++) host.host!.step();
    await settle(3000);
    // (the relay's answer while another's asking is fresh; after a while, it gives the key again)
    const real = escrow.takeover.bind(escrow);
    let busy = 2;
    escrow.takeover = async (...a) => (busy-- > 0 ? { error: 'no-backup' } : real(...a));
    host.sleep();
    await settle(110_000);
    expect(first.d.link(1)).toBeInstanceOf(LocalTable);
    phones.forEach((p) => p.sleep());
    first.desk.close();
  });
});

const POKER = {
  name: 'Poker',
  format: 'mtt' as const,
  game: { id: 'holdem', options: { stack: 1000, bigBlind: 20 } },
  minutes: 1000,
  host: 'player' as const,
};
const single = (n: number) => ({ seats: n, sides: Array.from({ length: n }, (_, i) => [i]) });

describe('a poker tournament re-seating over bad connections', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  async function poker(seats: number) {
    const net = new Net();
    const escrow = new FakeEscrow(net);
    const first = director(net, { ...POKER, ...single(seats) }, { backup: { key: newBackupKey(), token: newBackupKey(), escrow } });
    const phones = ['Ann', 'Bo', 'Cy', 'Di', 'Ed', 'Flo', 'Gus', 'Hal'].map((n) => new Phone(net, n, escrow));
    await settle();
    expect(first.desk.start()).toBeNull();
    await settle();
    return { net, first, phones, hostOf: (n: number) => phones.find((p) => p.host && p.at!.table === n)! };
  }

  it('a table taken over by the director while it was to be held is held here too, and the re-seating goes ahead', async () => {
    const { first, phones, hostOf } = await poker(6);
    const { d } = first;
    const [h1, h2] = [hostOf(1), hostOf(2)];
    for (let i = 0; i < 3; i++) for (const h of [h1, h2]) h.host!.step();
    await settle(4000);
    h2.sleep();
    await settle(300);
    for (const s of d.event.rounds[0].tables[0].seats.slice(0, 2)) d.event.mtt!.chips[s.entrant!] = 0;
    plan(d);
    expect(reseating(d)?.tables).toContain(2);
    await settle(70_000);
    expect(d.link(2)).toBeInstanceOf(LocalTable);
    for (let k = 0; k < 400 && d.event.rounds.length === 1; k++) {
      h1.host?.step();
      const l = d.link(2);
      if (l instanceof LocalTable) l.step();
      if (k % 40 === 0) await settle(300);
    }
    await settle(5000);
    expect(d.event.rounds.length).toBeGreaterThan(1);
    phones.forEach((p) => p.sleep());
    first.desk.close();
  }, 60_000);

  it('the director reloads when a re-seating is no longer needed: the tables held for it play on', async () => {
    const { net, first, phones, hostOf } = await poker(4);
    const { d } = first;
    const guests = (n: number) => d.event.rounds[0].tables[n - 1].seats.filter((x) => x.member !== hostOf(n).id.cid).map((x) => x.entrant!);
    for (const e of guests(1).slice(0, 2)) d.event.mtt!.chips[e] = 0;
    plan(d);
    await settle(500);
    expect([1, 2].map((n) => held(hostOf(n).host))).toContain(true);
    for (const e of guests(2).slice(0, 1)) d.event.mtt!.chips[e] = 0;
    const save = JSON.parse(JSON.stringify(first.save())) as DirectorSave;
    first.desk.close();
    d.close();
    await settle(300);
    const second = director(net, {}, { restore: save });
    await settle(20_000);
    expect(reseating(second.d)).toBeNull();
    expect([1, 2].map((n) => held(hostOf(n).host))).toEqual([false, false]);
    phones.forEach((p) => p.sleep());
    second.desk.close();
  }, 60_000);
});
