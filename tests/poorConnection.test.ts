import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ACT_AGAIN_MS, ACT_GIVE_UP_MS, Client } from '../src/net/client';
import { newBackupKey, open } from '../src/net/backup';
import { Host, HEARTBEAT_MS, PING_AFTER_MS, type HostSnapshot } from '../src/net/host';
import { LATE_MS, LOBBY_SEAT_MS } from '../src/net/host/limits';
import type { ClientMsg, HostMsg, Msg } from '../src/net/protocol';
import { Bus, MemTransport } from './netHarness';

/**
 * What a bad connection does to a table: messages lost without a word either way, phones dropping
 * out and coming back, the host's own connection failing. (The relay's side is in relay.test.ts.)
 */

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

/** A phone whose messages can be lost, each way, by `lose` (true: this one never arrives). */
class Flaky extends MemTransport {
  loseOut: (m: Msg) => boolean = () => false;
  loseIn: (m: Msg) => boolean = () => false;
  constructor(bus: Bus, id: string) {
    super(bus, id);
    let handler: MemTransport['onMessage'] = () => {};
    Object.defineProperty(this, 'onMessage', {
      get: () => (m: Msg, from: string) => void (this.loseIn(m) || handler(m, from)),
      set: (f) => (handler = f),
    });
  }
  send(m: Msg, to?: string) {
    if (!this.loseOut(m)) super.send(m, to);
  }
}

function table(names = ['a', 'b', 'c'], opts: ConstructorParameters<typeof Host>[4] = {}) {
  const bus = new Bus();
  const ht = new Flaky(bus, 'host-peer');
  const host = new Host(ht, 'ABCD', { cid: 'h', name: 'Hana' }, undefined, { seed: 7, ...opts });
  bus.join(ht);
  const sit = (cid: string, peer = `${cid}-peer`) => {
    const t = new Flaky(bus, peer);
    const c = new Client(t, cid, cid.toUpperCase(), undefined, false, `key-of-${cid}`);
    bus.join(t);
    return { t, c };
  };
  const people = Object.fromEntries(names.map((n) => [n, sit(n)]));
  return { bus, ht, host, sit, ...people } as { bus: Bus; ht: Flaky; host: Host; sit: typeof sit } & Record<string, ReturnType<typeof sit>>;
}
const isAct = (m: Msg) => (m as ClientMsg).t === 'act';
const passThree = (c: Client) => {
  const cards = c.view!.state!.zones[`hand:${c.view!.you}`].cards.slice(0, 3).map((x) => x.id);
  c.act({ type: 'pass', cards });
  return cards;
};
const passed = (host: Host, seat: number) => (host.state!.data as { passes: (string[] | null)[] }).passes[seat];

describe('moves on a poor connection', () => {
  function hearts() {
    const t = table();
    t.host.setGame('hearts');
    t.host.start();
    return t;
  }

  it('a move lost on the way goes again until the host has it', () => {
    const { host, a } = hearts();
    const sending: boolean[] = [];
    a.c.onSending = (s) => sending.push(s);
    let lost = 0;
    a.t.loseOut = (m) => isAct(m) && lost++ < 2;
    const cards = passThree(a.c);
    expect(passed(host, 1)).toBeNull();
    expect(sending).toEqual([true]);
    vi.advanceTimersByTime(ACT_AGAIN_MS * 4);
    expect(lost).toBe(3);
    expect(passed(host, 1)).toEqual(cards);
    expect(sending).toEqual([true, false]);
  });

  it('…and is made once, however many times it arrives', () => {
    const { host, a } = table(['a']);
    host.setGame('blackjack');
    host.start();
    const acts = vi.spyOn(host, 'act');
    const bet = a.c.view!.actions.find((x) => x.type === 'bet')!;
    // the host hears it at once, but its acknowledgement is lost, twice
    let lost = 0;
    a.t.loseIn = (m) => (m as HostMsg).t === 'ack' && lost++ < 2;
    a.c.act({ type: 'bet', amount: bet.amount!.min });
    vi.advanceTimersByTime(ACT_AGAIN_MS * 6);
    expect(acts).toHaveBeenCalledTimes(1);
  });

  it('a second tap while the first is still on its way is the same move', () => {
    const { host, a } = hearts();
    a.t.loseOut = isAct;
    passThree(a.c);
    a.t.loseOut = () => false;
    const acts = vi.spyOn(host, 'act');
    passThree(a.c);
    vi.advanceTimersByTime(ACT_AGAIN_MS * 4);
    expect(acts).toHaveBeenCalledTimes(1);
  });

  it('a move refused is refused once, and isn’t sent again', () => {
    const { host, a } = hearts();
    const errors: string[] = [];
    a.c.onError = (e) => errors.push(e);
    const acts = vi.spyOn(host, 'act');
    a.c.act({ type: 'pass', cards: ['nonsense'] });
    vi.advanceTimersByTime(ACT_AGAIN_MS * 6);
    expect(acts).toHaveBeenCalledTimes(1);
    expect(errors).toHaveLength(1);
  });

  it('a move that can’t get through is given up in the end, and a real-time one is never repeated', () => {
    const { a } = hearts();
    let sent = 0;
    a.t.loseOut = (m) => isAct(m) && !!++sent;
    passThree(a.c);
    vi.advanceTimersByTime(ACT_GIVE_UP_MS + 5000);
    const then = sent;
    expect(then).toBeGreaterThan(5);
    vi.advanceTimersByTime(30_000);
    expect(sent).toBe(then);
    a.c.act({ type: 'slap' }, true);
    vi.advanceTimersByTime(30_000);
    expect(sent).toBe(then + 1);
  });

  it('a host from before acknowledgements is sent each move once', () => {
    const { a } = hearts();
    delete a.c.view!.acks;
    let sent = 0;
    a.t.loseOut = (m) => isAct(m) && !!++sent;
    passThree(a.c);
    vi.advanceTimersByTime(30_000);
    expect(sent).toBe(1);
  });
});

describe('updates on a poor connection', () => {
  it('the last change before a quiet spell is lost: the next ping shows it', () => {
    const { host, a } = table();
    a.t.loseIn = (m) => (m as HostMsg).t === 'patch' || (m as HostMsg).t === 'view';
    host.setGame('cribbage');
    a.t.loseIn = () => false;
    expect(a.c.view!.lobby.gameId).not.toBe('cribbage');
    vi.advanceTimersByTime(PING_AFTER_MS + HEARTBEAT_MS * 2);
    expect(a.c.view!.lobby.gameId).toBe('cribbage');
  });

  it('a direct link that dies: the table is asked for again', () => {
    const { host, a } = table();
    a.t.loseIn = (m) => (m as HostMsg).t === 'patch' || (m as HostMsg).t === 'view';
    host.setGame('cribbage');
    a.t.loseIn = () => false;
    (a.t as { onDoubt?: (p: string) => void }).onDoubt!('host-peer');
    expect(a.c.view!.lobby.gameId).toBe('cribbage');
  });

  it('a phone the host had given up on, which never noticed, is asked who it is, and its move counts', () => {
    const { host, ht, a } = table();
    host.setGame('hearts');
    host.start();
    // (the relay told the host it left; it's still here)
    ht.onPeerLeave('a-peer');
    expect(host.lobby.seats[1].connected).toBe(false);
    const cards = passThree(a.c);
    vi.advanceTimersByTime(ACT_AGAIN_MS * 3);
    expect(host.lobby.seats[1].connected).toBe(true);
    expect(passed(host, 1)).toEqual(cards);
  });

  it('the host’s own connection drops and comes back: everyone is in their seat, with the table as it is now', () => {
    const { bus, host, ht, a, b, c } = table();
    host.setGame('hearts');
    host.start();
    bus.leave(ht);
    for (const p of [a, b, c]) ht.onPeerLeave(p.t.selfId);
    host.setLook({ back: 'waves', cloth: 'green' });
    expect(host.lobby.seats.filter((s) => s.connected)).toHaveLength(1);
    bus.join(ht);
    expect(host.lobby.seats.every((s) => s.connected)).toBe(true);
    for (const p of [a, b, c]) {
      expect(p.c.connected).toBe(true);
      expect(p.c.view!.lobby.look?.back).toBe('waves');
    }
  });
});

describe('the lobby on a poor connection', () => {
  const order = (host: Host) => host.lobby.seats.map((s) => s.id);

  it('a phone that drops out for a moment keeps its place', () => {
    const { bus, host, sit, a } = table();
    bus.leave(a.t);
    a.c.close();
    vi.advanceTimersByTime(LOBBY_SEAT_MS / 2);
    expect(order(host)).toEqual(['h', 'a', 'b', 'c']);
    sit('a', 'a-again');
    vi.advanceTimersByTime(LOBBY_SEAT_MS * 2);
    expect(order(host)).toEqual(['h', 'a', 'b', 'c']);
    expect(host.lobby.seats[1].connected).toBe(true);
  });

  it('leaving on purpose frees the seat at once; not coming back frees it in the end', () => {
    const { bus, host, a, b } = table();
    a.c.leave();
    expect(order(host)).toEqual(['h', 'b', 'c']);
    bus.leave(b.t);
    b.c.close();
    vi.advanceTimersByTime(LOBBY_SEAT_MS + 100);
    expect(order(host)).toEqual(['h', 'c']);
  });

  it('someone who dropped out a while ago isn’t dealt in; someone who just did, is', () => {
    const { bus, host, a, b } = table(['a', 'b', 'c', 'd']);
    host.setGame('go-fish');
    bus.leave(a.t);
    a.c.close();
    vi.advanceTimersByTime(LATE_MS + 1000);
    bus.leave(b.t);
    b.c.close();
    host.start();
    expect(host.lobby.playing).toEqual(['h', 'b', 'c', 'd']);
  });

  it('back to the lobby after a game: someone whose phone has just dropped still has their seat', () => {
    const { bus, host, a, b } = table();
    host.setGame('hearts');
    host.start();
    bus.leave(a.t);
    a.c.close();
    vi.advanceTimersByTime(LOBBY_SEAT_MS + 1000);
    bus.leave(b.t);
    b.c.close();
    host.endGame();
    expect(order(host)).toEqual(['h', 'b', 'c']);
  });

  it('a player the host removes is told, and isn’t asked back', () => {
    const { host, a } = table();
    let told = 0;
    a.c.onRemoved = () => told++;
    host.removeSeat('a');
    expect(told).toBe(1);
    a.t.send({ t: 'react', e: 0 } as Msg, 'host-peer');
    vi.advanceTimersByTime(5000);
    expect(order(host)).toEqual(['h', 'b', 'c']);
  });
});

describe('the host leaves on purpose', () => {
  it('hands the table to a player, who carries on from exactly there', async () => {
    vi.useRealTimers();
    const key = newBackupKey();
    const { host, a, b } = table(['a', 'b', 'c'], { backupKey: key, takeoverToken: 'the-token' });
    host.setGame('hearts');
    host.start();
    const cards = passThree(b.c);
    expect(host.heir?.id).toBe('a');
    const leaving: (string | null)[] = [];
    b.c.onLeaving = (to) => leaving.push(to);
    let backup = '';
    a.c.onLeaving = () => (backup = a.c.backup!.blob);
    expect(await host.handOver('a')).toBe(true);
    expect(leaving).toEqual(['a']);
    const snap = await open<HostSnapshot>(backup, key);
    expect((snap.state!.data as { passes: string[][] }).passes[2]).toEqual(cards);
    host.close();
    for (const p of [a, b]) p.c.close();
  });

  it('closes the table: everyone is told', () => {
    const { host, a } = table();
    let to: string | null | undefined;
    a.c.onLeaving = (x) => (to = x);
    host.sayClosed();
    expect(to).toBeNull();
  });
});
