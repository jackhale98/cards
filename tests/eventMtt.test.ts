import { afterEach, describe, expect, it, vi } from 'vitest';
import { addEntrant, createEvent, standings, type EventState, type TableRound } from '../src/engine/events';
import { Director, type DirectorSnapshot } from '../src/net/director';
import { LocalTable, type TableLink } from '../src/net/director/tables';
import type { HostSnapshot } from '../src/net/host';
import './games';

/**
 * Multi-table poker run on one device, every seat a bot (stepped): tables held at the end of a
 * hand and re-seated as players go out, the blinds going up on the clock, down to one winner.
 */

function botEvent(n: number, seats: number, seed = 1): EventState {
  const e = createEvent(
    {
      name: 'Poker',
      format: 'mtt',
      game: { id: 'holdem', options: { stack: 200, bigBlind: 20 } },
      seats,
      sides: Array.from({ length: seats }, (_, i) => [i]),
      host: 'director',
      minutes: 10,
    },
    seed,
  );
  for (let i = 0; i < n; i++) addEntrant(e, { id: `b${i}`, name: `Bot ${i}`, members: [], bot: true });
  return e;
}

const made: number[] = [];
const makeTable = (round: number, t: TableRound, { restore }: { restore?: HostSnapshot } = {}) => {
  made.push(t.table);
  return new LocalTable(round, t.table, { code: `R${round}T${t.table}`, restore });
};

function director(event: EventState, restore?: DirectorSnapshot) {
  const d = new Director({ event, code: 'BCDFGH', makeTable, keyFor: (m) => `key-${m}`, pause: null, restore });
  d.resume();
  return d;
}

describe('multi-table poker on one device', () => {
  afterEach(() => vi.useRealTimers());

  it('eighteen bots at three tables: re-seated as they go out, the blinds going up, down to one winner', () => {
    vi.useFakeTimers();
    const e = botEvent(18, 6);
    const d = director(e);
    expect(d.start()).toBe(true);
    expect(e.rounds[0].tables.map((t) => t.seats.length)).toEqual([6, 6, 6]);
    let steps = 0;
    while (e.phase === 'playing' && steps < 200_000) {
      if (!d.step()) break;
      // (the clock: up a level every few hundred moves)
      if (++steps % 400 === 0) d.clockOn(10 * 60_000);
      // never more at a table than it seats, and everyone still in at exactly one table
      const r = e.rounds.at(-1)!;
      const live = Object.keys(e.mtt!.chips).filter((id) => e.mtt!.chips[id] > 0);
      const seated = r.tables.flatMap((t) => t.seats.map((s) => s.entrant!)).filter((id) => e.mtt!.chips[id] > 0);
      expect(seated.sort()).toEqual(live.sort());
    }
    expect(e.phase).toBe('done');
    expect(e.mtt!.level).toBeGreaterThan(0);
    // re-seated along the way, down to the final table
    expect(e.rounds.length).toBeGreaterThan(2);
    const rows = standings(e);
    expect(rows.map((x) => x.rank)).toEqual(rows.map((_, i) => i + 1));
    expect(rows[0].points).toBe(18 * 200);
    expect(d.view.mtt).toMatchObject({ left: 1, of: 18 });
    d.close();
  }, 120_000);

  it('a table’s “held”, said again after it was re-seated, isn’t taken for its new game’s', () => {
    vi.useFakeTimers();
    const e = botEvent(18, 6);
    // (tables somewhere else, who only say what they're told to here)
    const links: { round: number; table: number; link: TableLink }[] = [];
    const quiet = (round: number, t: TableRound) => {
      const link = { onNews: () => {}, idle: () => false, adjust: () => null, view: () => null, progress: () => null, snapshot: () => null, step: () => false };
      for (const k of ['seat', 'hold', 'close', 'feature', 'compare', 'standInFor']) Object.assign(link, { [k]: () => {} });
      links.push({ round, table: t.table, link: link as unknown as TableLink });
      return links.at(-1)!.link;
    };
    const d = new Director({ event: e, code: 'BCDFGH', makeTable: quiet, keyFor: (m) => m, pause: null });
    d.start();
    const at = (table: number) => links.filter((x) => x.table === table).at(-1)!.link;
    /** A hand at `table` in which its last `out` players lose everything to the first. */
    const knockOut = (table: number, out: number) => {
      const seats = e.rounds.at(-1)!.tables.find((t) => t.table === table)!.seats;
      const before = seats.map((x) => e.mtt!.chips[x.entrant!]);
      const lost = before.slice(-out).reduce((n, x) => n + x, 0);
      const stacks = before.map((x, i) => (i === 0 ? x + lost : i >= seats.length - out ? 0 : x));
      at(table).onNews({ kind: 'hand', report: { stacks, before } as never });
    };
    knockOut(1, 2);
    const first = at(1);
    first.onNews({ kind: 'held' });
    at(2).onNews({ kind: 'held' });
    expect(e.rounds).toHaveLength(2);
    expect(at(1)).not.toBe(first);
    // table 3 loses three: it and table 1 are to be evened, once both hands are over
    knockOut(3, 3);
    at(3).onNews({ kind: 'held' });
    first.onNews({ kind: 'held' });
    expect(e.rounds).toHaveLength(2);
    at(1).onNews({ kind: 'held' });
    expect(e.rounds).toHaveLength(3);
    d.close();
  });

  it('the director back after a reload while tables are held to be re-seated: they’re re-seated, and it plays on', () => {
    vi.useFakeTimers();
    const e = botEvent(12, 6, 4);
    const a = director(e);
    a.start();
    // (table 2 into its first hand, then table 1 plays on alone until a re-seat waits for table 2
    // to finish that hand)
    for (let i = 0; i < 3; i++) a.link(2)!.step();
    let steps = 0;
    const waiting = () => {
      const re = (a as unknown as { reseating: { tables: number[]; held: Set<number> } | null }).reseating;
      return !!re && re.held.size > 0 && re.held.size < re.tables.length;
    };
    while (!waiting() && steps++ < 100_000 && e.phase === 'playing') {
      a.step();
      if (steps % 400 === 0) a.clockOn(10 * 60_000);
    }
    expect(waiting()).toBe(true);
    const rounds = e.rounds.length;
    const snap = structuredClone(a.snapshot());
    a.close();
    const b = director(snap.event, snap);
    for (let i = 0; i < 100_000 && b.event.phase === 'playing'; i++) {
      if (!b.step()) break;
      if (i % 400 === 399) b.clockOn(10 * 60_000);
    }
    expect(b.event.phase).toBe('done');
    expect(b.event.rounds.length).toBeGreaterThan(rounds);
    b.close();
  }, 120_000);
});
