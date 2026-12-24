import { describe, expect, it, vi } from 'vitest';
import { newBackupKey, open, seal } from '../src/net/backup';
import { Client } from '../src/net/client';
import { BACKUP_EVERY_MS, BACKUP_SOON_MS, Host, STAND_IN, type HostSnapshot } from '../src/net/host';
import { HELLO_GAP_MS } from '../src/net/host/limits';
import type { Msg } from '../src/net/protocol';
import type { Transport } from '../src/net/transport';
import { GAMES } from './games';
import type { GameModule } from '../src/engine/types';

/** In-memory room (as in net.test.ts): delivers messages between transports, JSON-cloned like the wire. */
class Bus {
  members = new Map<string, MemTransport>();
  join(t: MemTransport) {
    const others = [...this.members.values()];
    this.members.set(t.selfId, t);
    for (const other of others) {
      other.onPeerJoin(t.selfId);
      t.onPeerJoin(other.selfId);
    }
  }
  leave(t: MemTransport) {
    this.members.delete(t.selfId);
    for (const other of this.members.values()) other.onPeerLeave(t.selfId);
  }
}

class MemTransport implements Transport {
  kind = 'memory';
  onMessage: Transport['onMessage'] = () => {};
  onPeerJoin: Transport['onPeerJoin'] = () => {};
  onPeerLeave: Transport['onPeerLeave'] = () => {};
  constructor(
    private bus: Bus,
    readonly selfId: string,
  ) {}
  send(msg: Msg, to?: string) {
    const wire = JSON.parse(JSON.stringify(msg));
    for (const m of this.bus.members.values()) if (m !== this && (!to || to === m.selfId)) m.onMessage(wire, this.selfId);
  }
  leave() {
    this.bus.leave(this);
  }
}

const look = { emoji: '🦊', color: '#e9c46a' };

describe('backups', () => {
  it('seal and open a snapshot; the wrong key opens nothing', async () => {
    const key = newBackupKey();
    expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const snap = { lobby: { code: 'ABCDE', seats: [], gameId: 'hearts', options: {}, spectators: 0, started: false }, state: null };
    const blob = await seal(snap as never, key);
    expect(blob).not.toContain('hearts');
    expect(await open(blob, key)).toEqual(snap);
    await expect(open(blob, newBackupKey())).rejects.toThrow();
  });

  it('backups are compressed: a fraction of the game, and open the same', async () => {
    const key = newBackupKey();
    const g = GAMES.hearts as GameModule;
    const state = g.setup(
      ['A', 'B', 'C', 'D'].map((name) => ({ name, bot: true })),
      1,
      {},
    );
    const snap = { lobby: { code: 'ABCDE', seats: [], gameId: 'hearts', options: {}, spectators: 0, started: true }, state };
    const blob = await seal(snap as never, key);
    // (under half, even as base64 text, which adds a third)
    expect(blob.length).toBeLessThan(JSON.stringify(snap).length / 2);
    expect(await open(blob, key)).toEqual(snap);
  });
});

describe('host handoff', () => {
  it('a player takes over a game in progress: same cards, same seats, and the old host can come back', async () => {
    const bus = new Bus();
    const key = newBackupKey();
    const ht = new MemTransport(bus, 'host-peer');
    const host = new Host(ht, 'HNDFF', { cid: 'h', name: 'Hana', avatar: look }, undefined, { backupKey: key });
    bus.join(ht);
    const join = (cid: string, name: string) => {
      const t = new MemTransport(bus, `${cid}-peer-${Math.random()}`);
      const c = new Client(t, cid, name, look);
      bus.join(t);
      return { c, t };
    };
    const ann = join('a', 'Ann');
    const ben = join('b', 'Ben');
    host.setGame('hearts');
    host.addBot();
    host.start();
    expect(host.lobby.seats.map((s) => s.name)).toEqual(['Hana', 'Ann', 'Ben', expect.any(String)]);
    const before = structuredClone(host.state!);

    // players are sent a sealed backup (not the table screen, not bots) soon after the deal; it reveals nothing
    await vi.waitFor(() => expect(ann.c.backup).not.toBeNull(), { timeout: BACKUP_SOON_MS + 3000 });
    const blob = ann.c.backup!.blob;
    for (const z of Object.values(before.zones)) for (const c of z.cards) expect(blob).not.toContain(`"${c.id}"`);

    // the host's phone dies
    host.close();
    await vi.waitFor(() => expect(ben.c.connected).toBe(false), { timeout: 15_000 });

    // Ann takes over with the key the relay releases
    const snap = await open(blob, key);
    ann.c.close();
    const at = new MemTransport(bus, 'ann-host-peer');
    const next = new Host(at, 'HNDFF', { cid: 'a', name: 'Ann', avatar: look }, snap, { backupKey: newBackupKey(), takeover: true });
    bus.join(at);
    next.resume();
    expect(next.lobby.seats.map((s) => [s.name, !!s.host])).toEqual([
      ['Hana', false],
      ['Ann', true],
      ['Ben', false],
      [expect.any(String), false],
    ]);
    expect(next.lobby.seats[0].connected).toBe(false);
    // the game carries on exactly where it was
    expect(next.state!.zones).toEqual(before.zones);

    // Ben finds the new host and plays on from his own seat
    await vi.waitFor(() => expect(ben.c.connected).toBe(true), { timeout: 5000 });
    expect(ben.c.view!.you).toBe(2);
    const cards = before.zones['hand:2'].cards.slice(0, 3).map((c) => c.id);
    ben.c.act({ type: 'pass', cards });
    expect((next.state!.data as { passes: string[][] }).passes[2]).toEqual(cards);

    // Hana comes back as a player, into her own seat
    const hana = join('h', 'Hana');
    await vi.waitFor(() => expect(hana.c.view?.you).toBe(0), { timeout: 5000 });
    expect(next.lobby.seats[0].connected).toBe(true);
    next.close();
    ben.c.close();
    hana.c.close();
  }, 30_000);

  it('two players hold the backup: sent when a trick or hand ends, otherwise every 30 s at most, and passed on when a holder leaves', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    // (sealing is real crypto, off the clock: give it real time to finish)
    const settle = async () => {
      const end = performance.now() + 150;
      while (performance.now() < end) await new Promise((r) => setImmediate(r));
    };
    const bus = new Bus();
    const ht = new MemTransport(bus, 'host-peer');
    const host = new Host(ht, 'HOLDS', { cid: 'h', name: 'Hana', avatar: look }, undefined, { backupKey: newBackupKey() });
    bus.join(ht);
    const got: Record<string, number> = { a: 0, b: 0, c: 0 };
    const people = ['a', 'b', 'c'].map((cid) => {
      const t = new MemTransport(bus, `${cid}-peer`);
      const c = new Client(t, cid, cid.toUpperCase(), look);
      c.onBackup = () => got[cid]++;
      bus.join(t);
      return { c, t };
    });
    host.setGame('hearts');
    host.start();
    await vi.advanceTimersByTimeAsync(BACKUP_SOON_MS + 100);
    await settle();
    // the first two players hold one; the third doesn't need it
    expect(got).toEqual({ a: 1, b: 1, c: 0 });

    // a move mid-hand waits for the 30-second backup
    const s = () => host.state!;
    const pass = (cid: string, seat: number) =>
      expect(
        host.act(cid, {
          type: 'pass',
          cards: s()
            .zones[`hand:${seat}`].cards.slice(0, 3)
            .map((c) => c.id),
        }),
      ).toBeNull();
    pass('h', 0);
    await vi.advanceTimersByTimeAsync(BACKUP_SOON_MS + 100);
    await settle();
    expect(got).toEqual({ a: 1, b: 1, c: 0 });
    await vi.advanceTimersByTimeAsync(BACKUP_EVERY_MS);
    await settle();
    expect(got).toEqual({ a: 2, b: 2, c: 0 });

    // the passing ends (the phase changes): a backup at once
    pass('a', 1);
    pass('b', 2);
    pass('c', 3);
    expect(s().phase).not.toBe('pass');
    await vi.advanceTimersByTimeAsync(BACKUP_SOON_MS + 100);
    await settle();
    expect(got).toEqual({ a: 3, b: 3, c: 0 });

    // Ann leaves: Cal holds one now (and Ben a fresh one, as the table has changed: Ann's seat is empty)
    people[0].t.leave();
    await vi.advanceTimersByTimeAsync(BACKUP_SOON_MS + 100);
    await settle();
    expect(got).toEqual({ a: 3, b: 4, c: 1 });
    host.close();
    for (const p of people) p.c.close();
    vi.useRealTimers();
  });

  it('the deal is backed up at once, and a holder who drops out and comes back is sent the latest again', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const settle = async () => {
      const end = performance.now() + 150;
      while (performance.now() < end) await new Promise((r) => setImmediate(r));
    };
    const bus = new Bus();
    const ht = new MemTransport(bus, 'host-peer');
    const key = newBackupKey();
    const host = new Host(ht, 'HOLDS', { cid: 'h', name: 'Hana', avatar: look }, undefined, { backupKey: key });
    bus.join(ht);
    const sit = (cid: string, peer: string) => {
      const t = new MemTransport(bus, peer);
      const c = new Client(t, cid, cid.toUpperCase(), look, false, `key-of-${cid}`);
      bus.join(t);
      return { c, t };
    };
    const ann = sit('a', 'a-peer');
    const ben = sit('b', 'b-peer');
    const phaseIn = async (c: Client) => (await open<HostSnapshot>(c.backup!.blob, key)).state?.phase;
    host.setGame('hearts');
    await vi.advanceTimersByTimeAsync(BACKUP_SOON_MS + 100);
    await settle();
    expect(await phaseIn(ann.c)).toBeUndefined();
    // dealt: were the host's phone to die now, the game would be lost with a backup from the lobby
    host.start();
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(await phaseIn(ann.c)).toBe('pass');
    expect(await phaseIn(ben.c)).toBe('pass');

    // Ann's phone changes networks: whatever was sent to it lately may never have arrived
    ann.t.leave();
    const again = sit('a', 'a-new-peer');
    await vi.advanceTimersByTimeAsync(HELLO_GAP_MS + BACKUP_SOON_MS + 100);
    await settle();
    expect(again.c.backup).not.toBeNull();
    expect(await phaseIn(again.c)).toBe('pass');
    host.close();
    for (const p of [ann, ben, again]) p.c.close();
    vi.useRealTimers();
  });

  it('the end of a hand is backed up at once: a host gone the next moment doesn’t have it played again', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const bus = new Bus();
    const ht = new MemTransport(bus, 'host-peer');
    const key = newBackupKey();
    const host = new Host(ht, 'HANDS', { cid: 'h', name: 'Hana', avatar: look }, undefined, { backupKey: key, still: true, seed: 7 });
    bus.join(ht);
    const t = new MemTransport(bus, 'a-peer');
    const ann = new Client(t, 'a', 'Ann', look, false, 'ann-key');
    bus.join(t);
    host.setGame('gin-rummy');
    host.start();
    for (let i = 0; i < 400 && host.state!.phase !== 'handOver'; i++) host.step();
    expect(host.state!.phase).toBe('handOver');
    // (sealed in real time, the clock here held still: nothing that waits a second is sent)
    await vi.advanceTimersByTimeAsync(1);
    const end = performance.now() + 300;
    while (performance.now() < end) await new Promise((r) => setImmediate(r));
    expect((await open<HostSnapshot>(ann.backup!.blob, key)).state?.phase).toBe('handOver');
    host.close();
    ann.close();
    vi.useRealTimers();
  });

  it('a takeover in the middle of the bidding carries on, and a bot can bid for the host that dropped', () => {
    vi.useFakeTimers();
    const bus = new Bus();
    const ht = new MemTransport(bus, 'host-peer');
    const host = new Host(ht, 'BIDDS', { cid: 'h', name: 'Hana', avatar: look });
    bus.join(ht);
    const t = new MemTransport(bus, 'ann-peer');
    const ann = new Client(t, 'a', 'Ann', look, false, 'ann-key');
    bus.join(t);
    host.setGame('spades');
    host.addBot();
    host.addBot();
    host.start();
    // the bots bid until it's one of the people's turn
    vi.advanceTimersByTime(5000);
    expect(host.state!.phase).toBe('bid');
    const snap = structuredClone({ lobby: host.lobby, state: host.state, keys: { h: 'host-key', a: 'ann-key' } });
    host.close();
    ann.close();
    // Ann's phone hosts from the backup
    const at = new MemTransport(bus, 'ann-host-peer');
    const next = new Host(at, 'BIDDS', { cid: 'a', name: 'Ann', avatar: look, key: 'ann-key' }, snap, { takeover: true });
    bus.join(at);
    next.resume();
    expect(next.state!.phase).toBe('bid');
    // Hana's seat waits for her, unless a bot plays it: bidding goes round to Ann
    expect(next.act('a', { type: STAND_IN, seat: 0 })).toBeNull();
    for (let i = 0; i < 20 && next.state!.turn !== 1 && next.state!.phase === 'bid'; i++) vi.advanceTimersByTime(2000);
    expect(next.state!.players[0].bot).toBe(true);
    // Hana's seat has bid (by the bot), and the table is waiting on Ann, or has moved on to play
    expect((next.state!.data as { bids: (number | null)[] }).bids[0]).not.toBeNull();
    expect(next.state!.phase === 'play' || next.state!.turn === 1).toBe(true);
    next.close();
    vi.useRealTimers();
  });

  it('a takeover of a real-time game keeps it going (the bots carry on at once)', () => {
    vi.useFakeTimers();
    const host = new Host(null, 'SLAPS', { cid: 'h', name: 'Hana', avatar: look });
    host.setGame('slapjack');
    host.addBot();
    host.addBot();
    host.start();
    vi.advanceTimersByTime(3000);
    const snap = structuredClone({ lobby: host.lobby, state: host.state, keys: {} });
    host.close();
    const next = new Host(null, 'SLAPS', { cid: 'h', name: 'Hana', avatar: look }, snap);
    const v = next.state!.v;
    next.resume();
    vi.advanceTimersByTime(20_000);
    expect(next.state!.v).toBeGreaterThan(v);
    next.close();
    vi.useRealTimers();
  });
});
