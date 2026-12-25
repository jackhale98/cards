import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import './games';
import { Client } from '../src/net/client';
import { Host, STAND_IN, TAKE_SEAT, totalsOf } from '../src/net/host';
import { rulesFor } from '../src/games';
import type { GameState } from '../src/engine/types';
import type { View } from '../src/net/protocol';
import { Bus, MemTransport } from './netHarness';

/** Someone who comes to a game in progress takes over a bot's seat: its cards, its score, its place. */

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

function table(game: string, bots: number, options: Record<string, number | boolean> = {}) {
  const bus = new Bus();
  const t = new MemTransport(bus, 'h-peer');
  const host = new Host(t, 'ROOM1', { cid: 'h', name: 'Hana' });
  bus.join(t);
  const come = (id: string, name: string, peer = `${id}-peer`) => {
    const tr = new MemTransport(bus, peer);
    const c = new Client(tr, id, name, undefined, false, `${id}-key`);
    const errors: string[] = [];
    c.onError = (e) => errors.push(e);
    bus.join(tr);
    return { c, t: tr, errors };
  };
  host.setGame(game);
  for (const [k, v] of Object.entries(options)) host.setOption(k, v);
  for (let i = 0; i < bots; i++) host.addBot();
  return { bus, host, come };
}
const offer = (v: View | null) => v?.actions.find((a) => a.type === TAKE_SEAT);
const seatOf = (h: Host, id: string) => h.lobby.playing!.indexOf(id);
const dataOf = (h: Host) => h.state!.data as any;
const cards = (v: View | null, seat: number) => v!.state!.zones[`hand:${seat}`].cards.map((c) => c.id);

describe('taking over a bot’s seat mid-game', () => {
  it('offers a latecomer the bots’ seats, and gives them the one they pick: its cards, score and place', () => {
    const { host, come } = table('hearts', 3);
    host.start();
    const bots = [1, 2, 3].map((i) => host.state!.players[i].name);
    const kim = come('k', 'Kim');
    expect(kim.c.view!.you).toBe(-1);
    expect(offer(kim.c.view)).toMatchObject({ label: 'Take over for a bot', target: { seats: [1, 2, 3] } });
    // (the host is playing: nothing for them)
    expect(offer(host.viewFor('h'))).toBeUndefined();
    const theirs = host.state!.zones['hand:2'].cards.map((c) => c.id);
    expect(cards(kim.c.view, 2)).not.toEqual(theirs);

    kim.c.act({ type: TAKE_SEAT, seat: 2 });
    const v = kim.c.view!;
    expect(kim.errors).toEqual([]);
    expect(v.you).toBe(2);
    expect(cards(v, 2)).toEqual(theirs);
    // (only that seat's: the others' cards are as hidden as ever)
    for (const other of [0, 1, 3]) expect(cards(v, other).every((id) => id.startsWith('?'))).toBe(true);
    expect(v.state!.players[2]).toMatchObject({ name: 'Kim', bot: false });
    expect(v.state!.log.at(-1)!.text).toBe(`Kim takes over for ${bots[1]}`);
    expect(offer(v)).toBeUndefined();
    // their place at the table is the bot's, which has gone
    expect(host.lobby.seats.map((s) => s.name)).toEqual(['Hana', bots[0], 'Kim', bots[2]]);
    expect(host.lobby.playing![2]).toBe('k');
    expect(host.lobby.seats[2].out).toBeUndefined();
    // and it's theirs to play: the bots pass, and the table waits for Kim
    host.act('h', { type: 'pass', cards: host.state!.zones['hand:0'].cards.slice(0, 3).map((c) => c.id) });
    vi.advanceTimersByTime(10_000);
    if (host.state!.phase === 'pass') kim.c.act({ type: 'pass', cards: cards(kim.c.view, 2).slice(0, 3) });
    expect(host.state!.phase).toBe('play');
  });

  it('names the bot when there’s only one, and says so when someone else got the seat first', () => {
    const { host, come } = table('gin-rummy', 1);
    host.start();
    const bot = host.state!.players[1].name;
    const kim = come('k', 'Kim');
    const lee = come('l', 'Lee');
    expect(offer(kim.c.view)).toMatchObject({ label: `Take over for ${bot}`, target: { seats: [1] } });
    kim.c.act({ type: TAKE_SEAT, seat: 1 });
    expect(kim.c.view!.you).toBe(1);
    expect(offer(lee.c.view)).toBeUndefined();
    expect(host.act('l', { type: TAKE_SEAT, seat: 1 })).toBe('That seat isn’t free any more');
    expect(seatOf(host, 'k')).toBe(1);
    expect(lee.c.view!.you).toBe(-1);
  });

  it('refuses anyone it isn’t for: a player already in, a stranger, a seat that’s a person’s, nonsense', () => {
    const { host, come } = table('hearts', 2);
    const ann = come('a', 'Ann');
    host.start();
    come('k', 'Kim');
    const before = JSON.stringify([host.state, host.lobby.playing]);
    const no = 'That seat isn’t free any more';
    const bot = host.state!.players.findIndex((p) => p.bot);
    expect(host.act('a', { type: TAKE_SEAT, seat: bot })).toBe(no);
    expect(host.act('stranger', { type: TAKE_SEAT, seat: bot })).toBe(no);
    for (const seat of [0, seatOf(host, 'a'), -1, 9, 1.5, undefined, '1', null, {}]) expect(host.act('k', { type: TAKE_SEAT, seat } as never)).toBe(no);
    expect(JSON.stringify([host.state, host.lobby.playing])).toBe(before);
    expect(ann.c.view!.you).toBe(seatOf(host, 'a'));
  });

  it('never gives away the seat a bot is minding for someone who dropped out', () => {
    const { host, come } = table('hearts', 2);
    const ann = come('a', 'Ann');
    host.start();
    const seat = seatOf(host, 'a');
    const kim = come('k', 'Kim');
    ann.t.leave();
    vi.advanceTimersByTime(5000);
    expect(host.act('h', { type: STAND_IN, seat })).toBeNull();
    expect(host.state!.players[seat].bot).toBe(true);
    expect(offer(kim.c.view)!.target!.seats).not.toContain(seat);
    expect(offer(kim.c.view)!.target!.seats).toHaveLength(2);
    expect(host.act('k', { type: TAKE_SEAT, seat })).toBe('That seat isn’t free any more');
    // Ann comes back to it
    const again = come('a', 'Ann', 'a-peer-2');
    expect(again.c.view!.you).toBe(seat);
  });

  it('keeps the seat for whoever took it: they drop, a bot minds it, they’re back', () => {
    const { host, come } = table('hearts', 3);
    host.start();
    const kim = come('k', 'Kim');
    kim.c.act({ type: TAKE_SEAT, seat: 1 });
    kim.t.leave();
    vi.advanceTimersByTime(5000);
    expect(host.act('h', { type: STAND_IN, seat: 1 })).toBeNull();
    const back = come('k', 'Kim', 'k-peer-2');
    expect(back.c.view!.you).toBe(1);
    expect(host.state!.players[1]).toMatchObject({ name: 'Kim', bot: false });
  });

  it('is still theirs after the host’s phone reloads', () => {
    const { host, come } = table('hearts', 3);
    let saved: any;
    host.onPersist = (s) => (saved = structuredClone(s));
    host.start();
    const kim = come('k', 'Kim');
    kim.c.act({ type: TAKE_SEAT, seat: 3 });
    vi.advanceTimersByTime(2000);
    const again = new Host(null, 'ROOM1', { cid: 'h', name: 'Hana' }, saved);
    expect(seatOf(again, 'k')).toBe(3);
    expect(again.viewFor('k').you).toBe(3);
    expect(again.state!.players[3]).toMatchObject({ name: 'Kim', bot: false });
  });

  it('the scores so far go on, under the new name', () => {
    const { host, come } = table('holdem', 2);
    host.start();
    const kim = come('k', 'Kim');
    expect(host.lobby.scores!.names[1]).not.toBe('Kim');
    const totals = structuredClone(host.lobby.scores!.totals);
    kim.c.act({ type: TAKE_SEAT, seat: 1 });
    expect(host.lobby.scores).toEqual({ names: totalsOf(rulesFor('holdem')!, host.state!)!.names, totals });
    expect(host.lobby.scores!.names[1]).toBe('Kim');
  });

  it('tonight’s points go to whoever has the seat when the game ends', () => {
    const { host, come } = table('hearts', 3);
    host.start();
    const kim = come('k', 'Kim');
    kim.c.act({ type: TAKE_SEAT, seat: 1 });
    const s = structuredClone(host.state!) as GameState<any>;
    s.phase = 'gameOver';
    s.winner = [1];
    s.data.scores = [30, 2, 40, 104];
    (host as any).state = s;
    (host as any).commit();
    const results = host.lobby.night!.games[0].results;
    expect(results[1]).toMatchObject({ id: 'k', name: 'Kim', place: 0 });
    expect(results).toHaveLength(4);
    // the game's over: nothing left to take over
    expect(offer(come('l', 'Lee').c.view)).toBeUndefined();
    // back in the lobby Kim is one of the players, and the bot isn't
    host.endGame();
    const seat = host.lobby.seats.find((x) => x.id === 'k')!;
    expect(seat.out).toBeFalsy();
    expect(seat.sat ?? 0).toBe(0);
  });

  it('isn’t offered for a bot whose game is over: knocked out, or out of chips', () => {
    const { host, come } = table('holdem', 2);
    host.start();
    const kim = come('k', 'Kim');
    const s = structuredClone(host.state!) as GameState<any>;
    s.players[1].chips = 0;
    s.data.bustedAt = [null, 1, null];
    (host as any).state = s;
    (host as any).commit();
    expect(offer(kim.c.view)!.target!.seats).toEqual([2]);
    expect(host.act('k', { type: TAKE_SEAT, seat: 1 })).toBe('That seat isn’t free any more');
    // (a bot that has only folded this hand plays the next)
    const f = structuredClone(host.state!) as GameState<any>;
    f.data.b.folded[2] = true;
    (host as any).state = f;
    (host as any).commit();
    expect(offer(kim.c.view)!.target!.seats).toEqual([2]);
  });

  it('every game that knocks players out says who’s finished', () => {
    const over: [string, (d: any, s: any) => void][] = [
      ['holdem', (d) => (d.bustedAt = [null, 3, null])],
      ['slapjack', (d) => (d.out[1] = true)],
      ['egyptian-rat-screw', (d) => (d.out[1] = true)],
      ['spoons', (d) => (d.out[1] = true)],
      ['palace', (d) => d.finished.push(1)],
      ['blackjack', (_d, s) => (s.players[1].chips = 0)],
      ['baccarat', (_d, s) => (s.players[1].chips = 0)],
    ];
    for (const [id, end] of over) {
      const g = rulesFor(id)!;
      const s = g.setup(
        ['A', 'B', 'C'].map((name) => ({ name })),
        5,
        {},
      );
      expect([id, g.finished!(s, 1)]).toEqual([id, false]);
      end(s.data, s);
      expect([id, g.finished!(s, 1), g.finished!(s, 2)]).toEqual([id, true, false]);
    }
  });

  it('in a real-time game, the bot stops there and then: what it was about to do isn’t done for the person', () => {
    const { host, come } = table('slapjack', 1);
    host.start();
    const kim = come('k', 'Kim');
    const plans = (host as any).bots.botPlans as Map<number, unknown>;
    // the bot is about to turn over a card
    if (host.state!.turn === 0) expect(host.act('h', { type: host.viewFor('h').actions[0].type })).toBeNull();
    expect(host.state!.turn).toBe(1);
    expect(plans.has(1)).toBe(true);
    kim.c.act({ type: TAKE_SEAT, seat: 1 });
    expect(kim.c.view!.you).toBe(1);
    expect(plans.has(1)).toBe(false);
    const had = host.state!.zones['hand:1'].cards.length;
    // (it's Kim's turn now: the table waits, however long)
    vi.advanceTimersByTime(20_000);
    expect(host.state!.turn).toBe(1);
    expect(host.state!.zones['hand:1'].cards).toHaveLength(had);
  });

  it('someone who sat this one out may join too, the host included; a table screen may not', () => {
    const { host, come } = table('hearts', 0);
    const ann = come('a', 'Ann');
    host.setPlaying('h', false);
    for (let i = 0; i < 3; i++) host.addBot();
    host.start();
    expect(seatOf(host, 'h')).toBe(-1);
    expect(host.act('h', { type: TAKE_SEAT, seat: offer(host.viewFor('h'))!.target!.seats[0] })).toBeNull();
    expect(host.viewFor('h').you).toBeGreaterThan(0);
    expect(host.lobby.seats.find((s) => s.host)!.id).toBe('h');
    expect(ann.c.view!.you).toBe(seatOf(host, 'a'));

    const tv = table('hearts', 0);
    tv.host.setScreen(true);
    for (let i = 0; i < 4; i++) tv.host.addBot();
    tv.host.start();
    expect(offer(tv.host.viewFor('h'))).toBeUndefined();
    expect(offer(tv.host.viewFor(null))).toBeUndefined();
  });

  it('bridge practice stays with the person it began with', () => {
    const { host, come } = table('bridge', 3, { practice: 1 });
    host.moveSeat('h', 1);
    host.moveSeat('h', 1);
    host.start();
    expect(seatOf(host, 'h')).toBe(2);
    expect(dataOf(host).practice.student).toBe(2);
    const kim = come('k', 'Kim');
    kim.c.act({ type: TAKE_SEAT, seat: 0 });
    host.act('h', { type: 'practiceNew' });
    expect(dataOf(host).practice.student).toBe(2);
    expect(host.state!.dealer).toBe(2);
  });
});
