import { buildDeck, parseCard } from '../cards';
import { botBudget, botLevel, moreSamples, deadline, shuffled } from '../bots/search';
import * as bet from '../lib/betting';
import { bestHand, bestWithHole, eval5, type HandValue } from '../lib/pokerEval';
import { shuffle } from '../rng';
import { createState, hand, ids, log, moveCards, moveTop, name, nextSeat, placesFromScores, resetDeck, zone } from '../state';
import { familyRules, assertRule, RuleError, type Action, type ActionSpec, type GameConfig, type GameModule, type GameState } from '../types';
import { hardPokerMove, type Habit, type HardGame, type Move } from './pokerHard';
/** This family's settings in game.json (generated from the schema). */
export type { PokerRules } from '../schema.gen';

export interface PokerData {
  b: bet.BettingState;
  /** 0 = before any board cards, then one per street in `rules.board`. */
  street: number;
  showdown: boolean;
  button: number;
  sb: number;
  bb: number;
  handNo: number;
  /** Each seat's latest action this street ("Check", "Call 20", "Raise to 60"…). */
  acted: (string | null)[];
  /** End-of-hand summary. */
  result: { lines: string[]; winners: number[] } | null;
  /** The hand each seat was knocked out in (null while still playing), for final placings. */
  bustedAt?: (number | null)[];
  /** Draw poker: the ante, chips left in the pot from a deal everyone checked, who opened the betting, who has drawn. A tournament's Hold'em: everyone's ante before the blinds. */
  ante?: number;
  /** A tournament table: each hand is dealt by itself, and each seat's chips as the hand began are kept (see report). */
  tourney?: boolean;
  before?: number[];
  carry?: number;
  opener?: number | null;
  drawn?: (number | null)[];
  /** Cards discarded in the draw (shuffled into a new stock if it runs short). */
  discards?: string[];
  /** This hand's betting, move by move, as everyone saw it (the Hard bots read it). */
  history?: Move[];
  /** Each player's habits over the game so far, from the betting everyone saw. */
  habits?: Habit[];
}

const SUIT_ORDER = 'CDHS'; // stud ties: clubs lowest, then diamonds, hearts, spades

/**
 * How good the cards showing in a stud hand are, for who bets first: quads, trips, two pair, a
 * pair, then high cards (straights and flushes don't count until five cards are up).
 */
export function showingScore(cards: string[]): number {
  if (cards.length >= 5) return bestHand(cards).score;
  const ranks = cards.map((c) => parseCard(c).rank);
  const counts = new Map<number, number>();
  for (const r of ranks) counts.set(r, (counts.get(r) ?? 0) + 1);
  const groups = [...counts].sort((a, b) => b[1] - a[1] || b[0] - a[0]);
  const shape = groups.map((g) => g[1]).join('');
  const category = shape.startsWith('4') ? 7 : shape.startsWith('3') ? 3 : shape.startsWith('22') ? 2 : shape.startsWith('2') ? 1 : 0;
  // (eval5 scores put the category in front: scale to compare with them only among short hands)
  return groups.reduce((v, g) => v * 15 + g[0], category) * 15 ** (5 - groups.length);
}

type S = GameState<PokerData>;

const chipsOf = (s: S) => s.players.map((p) => p.chips);
/** A tournament table deals the next hand by itself after this long. */
export const TOURNEY_NEXT_MS = 4000;
/** A tournament's blinds (and ante), checked. */
function setBlinds(s: S, b: { sb: number; bb: number; ante?: number }) {
  const ok = (x: unknown, min: number) => typeof x === 'number' && Number.isInteger(x) && x >= min;
  if (!ok(b.bb, 1) || !ok(b.sb, 0) || b.sb > b.bb || (b.ante !== undefined && !ok(b.ante, 0))) throw new RuleError('Blinds that make sense');
  s.data.sb = b.sb;
  s.data.bb = b.bb;
  s.data.ante = b.ante || undefined;
}
const writeChips = (s: S, chips: number[]) => chips.forEach((c, i) => (s.players[i].chips = c));

export function pokerFamily(config: GameConfig): GameModule<PokerData> {
  const R = familyRules(config, 'poker');
  const draw = R.draw;
  /** Streets: one per board deal; draw poker has the betting before the draw and after it. */
  const stud = !!R.stud;
  const lastStreet = draw ? 1 : stud ? 4 : R.board.length;
  const evaluate = (hole: string[], board: string[]) => bestWithHole(hole, board, R.useHole ?? 0);
  const streetName = (st: number, showdown: boolean) => {
    if (showdown) return 'Showdown';
    if (draw) return st === 0 ? 'Before the draw' : 'After the draw';
    if (stud) return ['Third street', 'Fourth street', 'Fifth street', 'Sixth street', 'Seventh street'][st];
    if (R.board.join() === '3,1,1') return ['Pre-flop', 'Flop', 'Turn', 'River'][st];
    return st === 0 ? 'Opening' : `Street ${st}`;
  };

  function startHand(s: S) {
    const d = s.data;
    const alive = s.players.filter((p) => p.chips > 0);
    if (alive.length < 2) {
      s.phase = 'gameOver';
      s.turn = null;
      s.winner = alive.map((p) => p.seat);
      return;
    }
    const out = s.players.map((p) => p.chips === 0);
    const skip = (i: number) => out[i];
    d.handNo++;
    d.history = [];
    d.button = d.handNo === 1 ? (out[d.button] ? nextSeat(s, d.button, skip) : d.button) : nextSeat(s, d.button, skip);
    s.dealer = d.button;
    d.result = null;
    d.street = 0;
    d.showdown = false;
    d.b = bet.newBetting(s.players.length, out);
    resetDeck(s, config);
    for (const [id, z] of Object.entries(s.zones)) if (id.startsWith('hand:')) z.visibility = 'owner';
    if (stud) s.players.forEach((p) => (zone(s, `up:${p.seat}`).label = p.name));

    // deal two cards each starting left of the button
    for (let r = 0; r < R.holeCards; r++) {
      let seat = d.button;
      for (let i = 0; i < alive.length; i++) {
        seat = nextSeat(s, seat, skip);
        // (stud: the third card is dealt face up, to the player's row on the table)
        if (stud && r === 2) moveTop(s, 'deck', `up:${seat}`, 1, { up: true });
        else moveTop(s, 'deck', `hand:${seat}`, 1);
      }
    }

    d.before = chipsOf(s);
    if (draw) return startDrawHand(s);
    if (stud) return startStudHand(s);
    const headsUp = alive.length === 2;
    const sbSeat = headsUp ? d.button : nextSeat(s, d.button, skip);
    const bbSeat = nextSeat(s, sbSeat, skip);
    const chips = chipsOf(s);
    // a tournament's ante: everyone puts it in before the blinds (in the pot, not a bet)
    if (d.ante) {
      for (const p of s.players) if (!out[p.seat]) bet.post(d.b, chips, p.seat, d.ante);
      d.b.bets.fill(0);
      d.b.currentBet = 0;
    }
    bet.post(d.b, chips, sbSeat, d.sb);
    bet.post(d.b, chips, bbSeat, d.bb);
    d.b.currentBet = Math.max(d.b.currentBet, d.bb);
    d.b.minRaise = d.bb;
    writeChips(s, chips);
    d.acted = s.players.map(() => null);
    d.acted[sbSeat] = `Small blind ${d.b.bets[sbSeat]}`;
    d.acted[bbSeat] = `Big blind ${d.b.bets[bbSeat]}`;
    log(s, `Hand #${d.handNo}: ${d.ante ? `everyone antes ${d.ante}; ` : ''}${name(s, sbSeat)} and ${name(s, bbSeat)} post blinds ${d.sb}/${d.bb}`);

    s.phase = 'betting';
    s.turn = nextActor(s, bbSeat);
    if (s.turn == null || bet.streetComplete(d.b)) advance(s);
  }

  /** Draw poker: everyone antes, then the player left of the dealer opens the betting. */
  function startDrawHand(s: S) {
    const d = s.data;
    const chips = chipsOf(s);
    for (const p of s.players) if (!d.b.out[p.seat]) bet.post(d.b, chips, p.seat, d.ante!);
    // antes go in the pot without being a bet in the first round
    d.b.bets.fill(0);
    d.b.currentBet = 0;
    d.b.minRaise = d.ante!;
    writeChips(s, chips);
    d.acted = s.players.map(() => null);
    d.opener = null;
    d.drawn = s.players.map(() => null);
    d.discards = [];
    const carried = d.carry ? ` (the pot carries ${d.carry})` : '';
    log(s, `Hand #${d.handNo}: everyone antes ${d.ante}${carried}`);
    s.phase = 'betting';
    s.turn = nextActor(s, d.button);
    if (s.turn == null || bet.streetComplete(d.b)) advance(s);
  }

  /** Stud: everyone antes; the lowest card showing must open with the bring-in. */
  function startStudHand(s: S) {
    const d = s.data;
    const chips = chipsOf(s);
    for (const p of s.players) if (!d.b.out[p.seat]) bet.post(d.b, chips, p.seat, d.ante!);
    d.b.bets.fill(0);
    d.b.currentBet = 0;
    const low = bringIn(s);
    bet.post(d.b, chips, low, d.sb);
    // the bring-in is a full turn: if everyone just calls it, the betting is over
    d.b.acted[low] = true;
    // anyone may complete it to the smallest bet (or raise more: no limit)
    d.b.minRaise = Math.max(1, d.bb - d.b.currentBet);
    writeChips(s, chips);
    d.acted = s.players.map(() => null);
    d.acted[low] = `Bring-in ${d.b.bets[low]}`;
    log(s, `Hand #${d.handNo}: everyone antes ${d.ante}; ${name(s, low)} brings it in for ${d.b.bets[low]}`, low, `Bring-in ${d.b.bets[low]}`);
    s.phase = 'betting';
    s.turn = nextActor(s, low);
    if (s.turn == null || bet.streetComplete(d.b)) advance(s);
  }

  const upCards = (s: S, seat: number) => ids(zone(s, `up:${seat}`));

  /** Stud: the lowest up card brings it in (ties: clubs, diamonds, hearts, spades from the lowest). */
  function bringIn(s: S): number {
    const key = (seat: number) => {
      const c = parseCard(upCards(s, seat)[0]);
      return c.rank * 4 + SUIT_ORDER.indexOf(c.suit);
    };
    return bet.live(s.data.b).reduce((lo, i) => (key(i) < key(lo) ? i : lo));
  }

  /** Stud, from fourth street: the best hand showing bets first (ties: the first from the dealer's left). */
  function studFirst(s: S): number | null {
    const d = s.data;
    const n = s.players.length;
    const order = bet
      .live(d.b)
      .sort((a, b) => showingScore(upCards(s, b)) - showingScore(upCards(s, a)) || ((a - d.button - 1 + n) % n) - ((b - d.button - 1 + n) % n));
    const first = order[0];
    if (first == null) return null;
    return bet.canAct(d.b, first) ? first : nextActor(s, first);
  }

  /** Draw poker: may this seat bet first? (With "jacks or better", only a pair of jacks or better opens.) */
  const mayOpen = (s: S, seat: number) => !s.options.jacks || eval5(ids(hand(s, seat))).score >= eval5(['JS', 'JH', '4C', '3D', '2C']).score;
  const opening = (s: S) => !!draw && s.data.street === 0 && s.data.b.currentBet === 0;

  /** Draw poker: cards a seat may swap (up to three; four if keeping an ace, with that option). */
  const drawLimit = (s: S, seat: number) => {
    const max = draw?.max ?? 3;
    return s.options.aceFour && ids(hand(s, seat)).some((c) => parseCard(c).rank === 14) ? max + 1 : max;
  };
  const toDraw = (s: S) => bet.live(s.data.b).filter((i) => s.data.drawn![i] == null);

  /** The first player still to draw, from the dealer's left. */
  function nextDrawer(s: S, from: number): number | null {
    const left = toDraw(s);
    for (let i = 1; i <= s.players.length; i++) {
      const seat = (from + i) % s.players.length;
      if (left.includes(seat)) return seat;
    }
    return null;
  }

  function afterDraw(s: S) {
    const d = s.data;
    d.street = 1;
    s.phase = 'betting';
    if (bet.bettingClosed(d.b)) return showdown(s);
    bet.newStreet(d.b, d.ante!);
    d.acted = d.acted.map(() => null);
    // the player who opened bets first (or the next one still in)
    const start = d.opener ?? d.button;
    s.turn = bet.canAct(d.b, start) ? start : nextActor(s, start);
  }

  /** A seat's cards: its hand and (stud) its face-up row. */
  const cardsOf = (s: S, seat: number) => (stud ? [...ids(hand(s, seat)), ...ids(zone(s, `up:${seat}`))] : ids(hand(s, seat)));

  /** What the Hard bots need to know of this game (see pokerHard.ts). */
  const hard: HardGame = {
    kind: stud ? 'stud' : draw ? 'draw' : R.holeCards === 2 ? 'holdem' : 'omaha',
    holeCards: R.holeCards,
    boardAt: R.board.reduce((at, n) => [...at, at.at(-1)! + n], [0]),
    lastStreet,
    evaluate,
    best: (cards) => (cards.length === 5 ? eval5(cards) : bestHand(cards)),
    deck: () => buildDeck(config.deck),
    discards: (s, seat) => botDiscards(s, seat),
  };

  function nextActor(s: S, from: number): number | null {
    const b = s.data.b;
    for (let i = 1; i <= s.players.length; i++) {
      const seat = (from + i) % s.players.length;
      if (bet.canAct(b, seat)) return seat;
    }
    return null;
  }

  /** Called after every betting action. */
  function advance(s: S) {
    const d = s.data;
    const live = bet.live(d.b);
    if (live.length === 1) return awardUncontested(s, live[0]);
    if (!bet.streetComplete(d.b)) {
      s.turn = nextActor(s, s.turn!);
      return;
    }
    if (d.street === lastStreet) return showdown(s);
    if (draw) {
      // nobody bet: the deal is thrown in and the pot stays for the next one (not when the ante took
      // someone's last chips: they'd have no hand to win it back with, so it's drawn and shown)
      if (d.b.currentBet === 0 && !live.some((i) => d.b.allIn[i])) return throwIn(s);
      s.phase = 'draw';
      s.turn = nextDrawer(s, d.button);
      return;
    }
    if (bet.bettingClosed(d.b)) {
      // everyone is all in: run the board out with a little drama
      s.phase = 'runout';
      s.turn = null;
      return;
    }
    dealStreet(s);
    bet.newStreet(d.b, d.bb);
    d.acted = d.acted.map(() => null);
    s.turn = stud ? studFirst(s) : nextActor(s, d.button);
  }

  function dealStreet(s: S) {
    const d = s.data;
    if (stud) {
      // a card to everyone still in, from the dealer's left: face up, the last one face down
      const n = s.players.length;
      const live = bet.live(d.b).sort((a, b) => ((a - d.button - 1 + n) % n) - ((b - d.button - 1 + n) % n));
      for (const seat of live) {
        if (d.street + 1 < lastStreet) moveTop(s, 'deck', `up:${seat}`, 1, { up: true });
        else moveTop(s, 'deck', `hand:${seat}`, 1);
      }
      d.street++;
      return;
    }
    moveTop(s, 'deck', 'muck', 1); // burn
    moveTop(s, 'deck', 'board', R.board[d.street], { up: true });
    d.street++;
  }

  function throwIn(s: S) {
    const d = s.data;
    d.carry = (d.carry ?? 0) + bet.potTotal(d.b);
    d.b.committed.fill(0);
    d.b.bets.fill(0);
    for (const seat of s.players.map((p) => p.seat)) moveCards(s, `hand:${seat}`, 'muck', ids(hand(s, seat)));
    noteHabits(s);
    d.result = { lines: [`Nobody opened — the pot (${d.carry}) stays for the next deal`], winners: [] };
    log(s, d.result.lines[0]);
    s.turn = null;
    s.phase = 'handOver';
  }

  function collect(s: S, winner: number, amount: number) {
    s.players[winner].chips += amount;
  }

  function awardUncontested(s: S, winner: number) {
    const d = s.data;
    const total = bet.potTotal(d.b) + (d.carry ?? 0);
    d.carry = 0;
    collect(s, winner, total);
    d.b.committed.fill(0);
    d.b.bets.fill(0);
    d.result = { lines: [`${name(s, winner)} wins ${total}`], winners: [winner] };
    log(s, d.result.lines[0]);
    endHand(s);
  }

  function showdown(s: S) {
    const d = s.data;
    d.showdown = true;
    const board = ids(zone(s, 'board'));
    const live = bet.live(d.b);
    const values = new Map<number, HandValue>();
    for (const seat of live) {
      values.set(seat, evaluate(cardsOf(s, seat), board));
      for (const c of hand(s, seat).cards) c.up = true; // reveal
    }
    let lines: string[] = [];
    const winners = new Set<number>();
    // a bet nobody could match in full: the rest of it goes back, it isn't won
    const all = bet.pots(d.b);
    const pots = all.filter((p) => p.eligible.length > 1);
    for (const p of all) if (p.eligible.length === 1) collect(s, p.eligible[0], p.amount);
    const shares: number[][] = [];
    // chips carried from a thrown-in deal belong to the main pot
    if (d.carry && pots.length) pots[0].amount += d.carry;
    d.carry = 0;
    pots.forEach((pot, pi) => {
      const top = Math.max(...pot.eligible.map((i) => values.get(i)!.score));
      const potWinners = pot.eligible.filter((i) => values.get(i)!.score === top);
      const share = Math.floor(pot.amount / potWinners.length);
      let odd = pot.amount - share * potWinners.length;
      // odd chips go to the winner nearest the dealer's left (the button itself is last)
      const n = s.players.length;
      const ordered = [...potWinners].sort((a, b) => ((a - d.button - 1 + n) % n) - ((b - d.button - 1 + n) % n));
      for (const w of ordered) {
        collect(s, w, share + (odd-- > 0 ? 1 : 0));
        winners.add(w);
      }
      shares.push(ordered);
      const label = pots.length > 1 ? (pi === 0 ? 'main pot' : `side pot ${pi}`) : 'the pot';
      lines.push(
        `${ordered.map((w) => name(s, w)).join(' & ')} ${ordered.length > 1 ? 'split' : 'wins'} ${label} (${pot.amount}) with ${values.get(ordered[0])!.name.toLowerCase()}`,
      );
    });
    // one player taking every pot: one line, not one a pot saying the same thing
    if (pots.length > 1 && shares.every((w) => w.length === 1 && w[0] === shares[0][0])) {
      const w = shares[0][0];
      lines = [`${name(s, w)} wins every pot (${pots.reduce((t, p) => t + p.amount, 0)}) with ${values.get(w)!.name.toLowerCase()}`];
    }
    d.b.committed.fill(0);
    d.b.bets.fill(0);
    d.result = { lines, winners: [...winners] };
    lines.forEach((l) => log(s, l));
    endHand(s);
  }

  /** The hand's betting goes into each player's habits (how many hands they play, how often they raise). */
  function noteHabits(s: S) {
    const d = s.data;
    const moves = d.history ?? [];
    d.habits ??= s.players.map(() => ({ hands: 0, played: 0, raises: 0, calls: 0 }));
    s.players.forEach((_p, i) => {
      if (d.b.out[i]) return;
      const h = (d.habits![i] ??= { hands: 0, played: 0, raises: 0, calls: 0 });
      const own = moves.filter((m) => m.seat === i);
      h.hands++;
      if (own.some((m) => m.street === 0 && (m.act === 'raise' || m.act === 'call'))) h.played++;
      h.raises += own.filter((m) => m.act === 'raise').length;
      h.calls += own.filter((m) => m.act === 'call').length;
    });
  }

  function endHand(s: S) {
    s.turn = null;
    noteHabits(s);
    // note who was knocked out this hand: later knockouts finish higher on game night
    const d = s.data;
    d.bustedAt ??= s.players.map(() => null);
    s.players.forEach((p, i) => p.chips === 0 && d.bustedAt![i] == null && (d.bustedAt![i] = d.handNo));
    const alive = s.players.filter((p) => p.chips > 0);
    if (alive.length < 2) {
      s.phase = 'gameOver';
      s.winner = alive.map((p) => p.seat);
    } else {
      s.phase = 'handOver';
    }
  }

  const module: GameModule<PokerData> = {
    botLevels: true,
    config,

    setup(players, seed, options, table) {
      const bb = Number(draw ? (options.ante ?? config.chips!.ante ?? 10) : (options.bigBlind ?? config.chips!.bigBlind));
      // (stud: the smallest bet; the bring-in is half of it)
      const studAnte = stud ? Number(options.ante ?? config.chips!.ante ?? Math.max(1, Math.floor(bb / 5))) : 0;
      const s = createState<PokerData>(config, players, seed, options, {
        b: bet.newBetting(
          players.length,
          players.map(() => false),
        ),
        street: 0,
        showdown: false,
        button: 0,
        sb: Math.max(1, Math.floor(bb / 2)),
        bb,
        handNo: 0,
        acted: [],
        result: null,
        ...(draw ? { ante: bb, carry: 0, opener: null, drawn: [], discards: [] } : {}),
        ...(stud ? { ante: studAnte } : {}),
      });
      const stack = Number(options.stack ?? config.chips!.start);
      s.players.forEach((p) => (p.chips = stack));
      // a tournament table: everyone's chips as they come to it, who has the button, the blinds now
      if (table?.chips || table?.blinds || table?.button != null) {
        if (draw || stud) throw new Error('Tournament tables are for flop games');
        if (table.chips) {
          if (table.chips.length !== players.length || table.chips.some((c) => !Number.isInteger(c) || c < 0)) throw new Error('A stack for every seat');
          s.players.forEach((p, i) => (p.chips = table.chips![i]));
        }
        if (table.button != null) s.data.button = Math.max(0, Math.min(players.length - 1, table.button));
        if (table.blinds) setBlinds(s, table.blinds);
        s.data.tourney = true;
      }
      startHand(s);
      return s;
    },

    // a tournament's blinds go up between hands (the next hand is dealt with them)
    adjust(s, change) {
      if (!s.data.tourney || draw || stud) throw new RuleError('Not a tournament table');
      setBlinds(s, change.blinds);
    },

    report(s) {
      return { hand: s.data.handNo, button: s.data.button, stacks: chipsOf(s), ...(s.data.before ? { before: [...s.data.before] } : {}) };
    },

    actions(s, seat) {
      const d = s.data;
      if (s.phase === 'handOver' && s.players[seat].chips > 0) return [{ type: 'next', label: 'Deal next hand', style: 'primary' }];
      if (s.phase === 'gameOver') return [{ type: 'rematch', label: 'New game', style: 'primary' }];
      if (s.phase === 'draw' && s.turn === seat) {
        const max = drawLimit(s, seat);
        return [
          { type: 'draw', label: 'Draw', style: 'primary', select: { min: 1, max, cards: ids(hand(s, seat)) } },
          { type: 'standPat', label: 'Stand pat' },
        ];
      }
      if (s.phase !== 'betting' || s.turn !== seat) return [];
      const o = bet.options(d.b, chipsOf(s), seat);
      // jacks or better: without them you can only check (or fold) until someone opens
      if (opening(s) && !mayOpen(s, seat)) o.canRaise = false;
      const chips = s.players[seat].chips;
      const out: ActionSpec[] = [{ type: 'fold', label: 'Fold', style: o.canCheck ? 'quiet' : 'danger' }];
      out.push(o.canCheck ? { type: 'check', label: 'Check' } : { type: 'call', label: `Call ${o.toCall}`, style: 'primary' });
      if (o.canRaise && o.maxRaiseTo > o.minRaiseTo) {
        out.push({
          type: 'raise',
          label: d.b.currentBet === 0 ? 'Bet' : 'Raise to',
          amount: { min: o.minRaiseTo, max: o.maxRaiseTo, step: Math.max(1, d.sb), default: o.minRaiseTo, label: 'chips' },
        });
      }
      if (chips > 0 && o.canRaise) out.push({ type: 'allin', label: `All in · ${chips + d.b.bets[seat]}`, style: 'quiet' });
      return out;
    },

    apply(s, seat, a) {
      const d = s.data;
      if (a.type === 'next') {
        assertRule(s.phase === 'handOver', 'Hand still in progress');
        return startHand(s);
      }
      if (a.type === 'rematch') {
        assertRule(s.phase === 'gameOver', 'Game not over');
        const stack = Number(s.options.stack ?? config.chips!.start);
        s.players.forEach((p) => (p.chips = stack));
        s.winner = undefined;
        d.handNo = 0;
        d.bustedAt = s.players.map(() => null);
        d.carry = 0;
        return startHand(s);
      }
      if (a.type === 'draw' || a.type === 'standPat') {
        assertRule(s.phase === 'draw' && s.turn === seat, 'Not your turn to draw');
        const cards = a.type === 'standPat' ? [] : (a.cards ?? []);
        const own = ids(hand(s, seat));
        const max = drawLimit(s, seat);
        assertRule(cards.length <= max && new Set(cards).size === cards.length && cards.every((c) => own.includes(c)), `Discard up to ${max} cards`);
        if (max > (draw?.max ?? 3) && cards.length === max)
          assertRule(
            own.some((c) => parseCard(c).rank === 14 && !cards.includes(c)),
            'Drawing four means keeping an ace',
          );
        moveCards(s, `hand:${seat}`, 'muck', cards);
        d.discards!.push(...cards);
        // short of cards: the discards so far become a new stock
        if (zone(s, 'deck').cards.length < cards.length) {
          const back = d.discards!.filter((c) => !cards.includes(c));
          moveCards(s, 'muck', 'deck', back);
          zone(s, 'deck').cards = shuffle(zone(s, 'deck').cards, s);
          d.discards = [...cards];
          log(s, 'The stock is short — earlier discards are shuffled in');
        }
        moveTop(s, 'deck', `hand:${seat}`, cards.length);
        d.drawn![seat] = cards.length;
        const said = cards.length ? `Drew ${cards.length}` : 'Stands pat';
        d.acted[seat] = said;
        log(s, `${name(s, seat)} ${cards.length ? `draws ${cards.length}` : 'stands pat'}`, seat, said);
        const next = nextDrawer(s, seat);
        if (next == null) afterDraw(s);
        else s.turn = next;
        return;
      }
      assertRule(s.phase === 'betting' && s.turn === seat, 'Not your turn');
      if (opening(s) && !mayOpen(s, seat)) assertRule(a.type !== 'raise' && a.type !== 'allin', 'You need jacks or better to open');
      const chips = chipsOf(s);
      const betBefore = d.b.currentBet;
      const before = { toCall: bet.options(d.b, chips, seat).toCall, bet: betBefore, pot: bet.potTotal(d.b) };
      try {
        if (a.type === 'raise') bet.act(d.b, chips, seat, { type: 'raise', to: Math.floor(a.amount ?? 0) });
        else if (a.type === 'fold' || a.type === 'check' || a.type === 'call' || a.type === 'allin') bet.act(d.b, chips, seat, { type: a.type });
        else assertRule(false, `Unknown action ${a.type}`);
      } catch (e) {
        assertRule(false, (e as Error).message);
      }
      // stud: completing the bring-in is a full bet, so the next raise is at least that much again
      if (stud && betBefore < d.bb && d.b.currentBet >= d.bb) d.b.minRaise = Math.max(d.b.minRaise, d.b.currentBet);
      writeChips(s, chips);
      const put = d.b.bets[seat];
      const raised = put > betBefore;
      const [verb, short] = {
        fold: ['folds', 'Fold'],
        check: ['checks', 'Check'],
        call: [`calls ${put}`, `Call ${put}`],
        raise: betBefore === 0 ? [`bets ${put}`, `Bet ${put}`] : [`raises to ${put}`, `Raise to ${put}`],
        allin: raised ? [`goes all in for ${put}`, `All in ${put}`] : [`calls all in for ${put}`, `All in ${put}`],
      }[a.type as 'fold' | 'check' | 'call' | 'raise' | 'allin'];
      d.acted[seat] = short;
      const act = a.type === 'allin' ? (raised ? 'raise' : 'call') : (a.type as Move['act']);
      (d.history ??= []).push({ seat, street: d.street, act, ...before, to: put });
      if (draw && d.street === 0 && raised && d.opener == null) d.opener = seat;
      log(s, `${name(s, seat)} ${verb}`, seat, short);
      if (a.type === 'fold') {
        moveCards(s, `hand:${seat}`, 'muck', ids(hand(s, seat)));
        if (stud) moveCards(s, `up:${seat}`, 'muck', upCards(s, seat));
      }
      advance(s);
    },

    system(s) {
      // only bots left with chips: nobody can press "Deal next hand", so keep dealing; at a
      // tournament table the next hand is dealt by itself, as a dealer would (a moment to see this one)
      if (s.phase === 'handOver' && (s.data.tourney || !s.players.some((p) => !p.bot && p.chips > 0)))
        return { delay: s.data.tourney ? TOURNEY_NEXT_MS : 2500, run: (s) => startHand(s) };
      if (s.phase !== 'runout') return null;
      return {
        delay: 1100,
        run: (s) => {
          if (s.data.street === lastStreet) {
            s.phase = 'betting';
            showdown(s);
          } else dealStreet(s);
        },
      };
    },

    // draw poker: the cards thrown away go face down (kept only to reshuffle a short stock)
    redactData(s) {
      return s.data.discards ? { ...s.data, discards: [] } : s.data;
    },

    bot(s, seat) {
      if (s.phase === 'draw' && s.turn === seat) {
        const cards = botDiscards(s, seat);
        return cards.length ? { type: 'draw', cards } : { type: 'standPat' };
      }
      if (s.phase !== 'betting' || s.turn !== seat) return null;
      const d = s.data;
      const o = bet.options(d.b, chipsOf(s), seat);
      if (opening(s) && !mayOpen(s, seat)) return o.canCheck ? { type: 'check' } : { type: 'fold' };
      const r = Math.random();
      const pot = bet.potTotal(d.b);
      // with too few chips for a full raise, the only way up is all in (as the action bar offers)
      const raise = (to: number): Action => (o.maxRaiseTo > o.minRaiseTo ? { type: 'raise', amount: to } : { type: 'allin' });
      const level = botLevel(s.options);
      if (level === 2) return hardPokerMove(hard, s, seat, o, raise, botBudget(s.options)!);
      if (level > 0) return oddsBot(s, seat, o, level, raise);
      // Easy: a beginner who likes to see what happens. It calls a lot (any pair, most starting
      // hands, and a cheap look now and then with nothing), bets only a good hand and hardly ever
      // bluffs: fun to play against, and beaten by betting your good hands into it.
      const strength = handStrength(s, seat);
      const half = Math.min(o.maxRaiseTo, Math.max(o.minRaiseTo, d.b.currentBet + Math.round(pot * 0.5)));
      if (o.canCheck) {
        if (o.canRaise && strength > 0.7 && r < 0.6) return raise(half);
        if (o.canRaise && strength > 0.5 && r < 0.25) return raise(o.minRaiseTo);
        return { type: 'check' };
      }
      if (o.canRaise && strength > 0.85 && r < 0.5) return raise(half);
      const price = o.toCall / Math.max(1, pot + o.toCall);
      // (most of its chips at stake: it thinks twice)
      const big = o.toCall >= s.players[seat].chips * 0.5;
      const keen = strength >= 0.37 || (price < 0.3 && r < 0.45);
      if (big ? strength > 0.55 : keen) return { type: 'call' };
      return { type: 'fold' };
    },

    finished: (s, seat) => s.data.bustedAt?.[seat] != null,

    standings(s) {
      // players still in by chips, then the knocked-out by how long they lasted
      const out = s.data.bustedAt ?? [];
      return placesFromScores(s.players.map((p, i) => (p.chips > 0 ? 1e9 + p.chips : (out[i] ?? 0))));
    },

    status(s, viewer) {
      const d = s.data;
      const stageName = streetName(d.street, d.showdown);
      let headline = stageName;
      if (s.phase === 'draw' && s.turn != null) {
        headline = s.turn === viewer ? `The draw · discard up to ${drawLimit(s, viewer)} (none to stand pat)` : `The draw · ${name(s, s.turn)} to draw`;
      } else if (s.phase === 'betting' && s.turn != null) {
        if (s.turn === viewer) {
          const o = bet.options(d.b, chipsOf(s), viewer);
          headline = o.canCheck ? `${stageName} · your move` : `${stageName} · ${o.toCall} to call`;
          if (opening(s) && !mayOpen(s, viewer)) headline = `${stageName} · you need jacks or better to open`;
        } else headline = `${stageName} · ${name(s, s.turn)} to act`;
      } else if (s.phase === 'handOver') {
        // (after a showdown the hands lie in the middle, labelled with what each holds: the
        // headline needn't say it again, just who won what)
        const turned = s.players.some((p) => !d.b.folded[p.seat] && hand(s, p.seat).cards.length > 0 && hand(s, p.seat).cards.every((c) => c.up));
        headline = d.result?.lines.map((l) => (turned ? l.replace(/ with [^·]*$/, '') : l)).join(' · ') ?? 'Hand over';
      } else if (s.phase === 'gameOver') headline = 'Game over';

      const handName = (seat: number) => {
        const cards = cardsOf(s, seat);
        const board = ids(zone(s, 'board'));
        if (stud) return cards.length >= 5 && !cards.some((c) => c.startsWith('?')) ? bestHand(cards).name : undefined;
        if (cards.length !== R.holeCards || cards.some((c) => c.startsWith('?')) || cards.length + board.length < 5) return undefined;
        if (R.useHole && board.length < 5 - R.useHole) return undefined;
        return evaluate(cards, board).name;
      };

      // a showdown: everyone's hand that was turned over (all face up), the winners first, beside
      // the board (your own stays in your hand at the bottom)
      const shownDown =
        s.phase === 'handOver' || s.phase === 'gameOver'
          ? s.players
              .map((p) => p.seat)
              .filter((i) => i !== viewer && !d.b.folded[i] && !d.b.out[i] && hand(s, i).cards.length > 0 && hand(s, i).cards.every((c) => c.up))
              .sort((a, b) => Number(!!d.result?.winners?.includes(b)) - Number(!!d.result?.winners?.includes(a)))
              .map((i) => {
                const won = !!d.result?.winners?.includes(i);
                const what = handName(i);
                return {
                  seat: i,
                  label: `${name(s, i)}${won ? ' wins' : ''}${what ? ` · ${what}` : ''}`,
                  zones: stud ? [`hand:${i}`, `up:${i}`] : [`hand:${i}`],
                };
              })
          : [];
      return {
        headline,
        pot: bet.potTotal(d.b) + (d.carry ?? 0),
        seats: s.players.map((_p, i) => ({
          out: d.b.out[i] || d.b.folded[i],
          // (once the hand is over its last bets are history: who won it, instead)
          badge: d.b.out[i]
            ? 'Out'
            : d.b.folded[i]
              ? 'Folded'
              : s.phase === 'handOver' || s.phase === 'gameOver'
                ? d.result?.winners.includes(i)
                  ? 'Won'
                  : undefined
                : (d.acted?.[i] ?? (d.b.allIn[i] ? 'All in' : d.b.bets[i] ? `Bet ${d.b.bets[i]}` : undefined)),
          tag: i === d.button ? 'D' : undefined,
        })),
        hint: viewer >= 0 ? handName(viewer) : undefined,
        showdown: shownDown.length ? shownDown : undefined,
        banner: s.phase === 'gameOver' ? { title: `${s.winner!.map((w) => name(s, w)).join(' & ')} wins it all!`, lines: d.result?.lines ?? [] } : undefined,
      };
    },
  };

  /**
   * How often `seat` wins from here, by dealing the cards it can't see many times over: the other
   * players' hands, the rest of the board, and (before the draw) the cards it would draw.
   */
  function equity(s: S, seat: number, level: number): number {
    if (stud) return studEquity(s, seat, level);
    const d = s.data;
    const budget = botBudget({ botLevel: level })!;
    const rivals = s.players.map((p) => p.seat).filter((i) => i !== seat && !d.b.folded[i] && !d.b.out[i]);
    if (!rivals.length) return 1;
    const mine = ids(hand(s, seat));
    const board = ids(zone(s, 'board'));
    const seen = new Set([...mine, ...board]); // (others' draw discards are face down: still unseen)
    const unseen = buildDeck(config.deck).filter((c) => !seen.has(c));
    const boardLeft = draw ? 0 : R.board.reduce((a, b) => a + b, 0) - board.length;
    const tossed = draw && d.street === 0 && d.drawn?.[seat] == null ? botDiscards(s, seat) : [];
    const kept = mine.filter((c) => !tossed.includes(c));
    const score = (hole: string[], b: string[]) => (draw ? eval5(hole).score : evaluate(hole, b).score);
    // whoever has bet or raised this street likely holds something: a pair, two big cards or an ace
    // before the flop, at least a pair after it (draw poker: a pair)
    const aggressive = rivals.map((i) => d.b.currentBet > 0 && d.b.bets[i] === d.b.currentBet && (d.street > 0 || draw || d.b.currentBet > d.bb));
    const plausible = (hole: string[]) => {
      if (draw) return eval5(hole).category >= 1;
      if (!board.length) {
        const r = hole.map((c) => parseCard(c).rank);
        return new Set(r).size < r.length || r.filter((x) => x >= 10).length >= 2 || r.includes(14);
      }
      return evaluate(hole, board).category >= 1;
    };
    let won = 0;
    let runs = 0;
    const stop = deadline(budget.ms);
    // hand values are cheap next to the search's playouts: many more deals in the same time
    while (moreSamples(runs, budget.samples * 8, 20, stop)) {
      const deck = shuffled([...unseen]);
      let k = 0;
      const take = (n: number) => deck.slice(k, (k += n));
      const me = [...kept, ...take(tossed.length)];
      const theirs = rivals.map((_, j) => {
        let h = take(R.holeCards);
        // re-deal a bettor's hand (a few tries) until it fits their betting
        // (keeping enough cards back for everyone else and the board)
        const spare = () => deck.length - k >= R.holeCards * (rivals.length + 1) + boardLeft;
        for (let t = 0; t < 6 && aggressive[j] && !plausible(h) && spare(); t++) h = take(R.holeCards);
        return h;
      });
      const full = [...board, ...take(boardLeft)];
      const v = score(me, full);
      const best = Math.max(...theirs.map((h) => score(h, full)));
      if (v > best) won += 1;
      else if (v === best) won += 1 / (1 + theirs.filter((h) => score(h, full) === best).length);
      runs++;
    }
    return won / runs;
  }

  /**
   * Stud: the same, dealing out everyone's face-down and future cards around what's showing. A
   * rival who bet this street is assumed to have at least a pair among the cards it holds now.
   */
  function studEquity(s: S, seat: number, level: number): number {
    const d = s.data;
    const budget = botBudget({ botLevel: level })!;
    const rivals = bet.live(d.b).filter((i) => i !== seat);
    if (!rivals.length) return 1;
    const mine = cardsOf(s, seat);
    const shown = rivals.map((i) => upCards(s, i));
    const downs = rivals.map((i) => hand(s, i).cards.length);
    const seen = new Set([...mine, ...shown.flat()]);
    const unseen = buildDeck(config.deck).filter((c) => !seen.has(c));
    const toCome = 7 - mine.length;
    const aggressive = rivals.map((i) => d.b.currentBet > d.sb && d.b.bets[i] === d.b.currentBet);
    const pair = (cards: string[]) => new Set(cards.map((c) => parseCard(c).rank)).size < cards.length;
    let won = 0;
    let runs = 0;
    const stop = deadline(budget.ms);
    // seven-card hands cost more to value than hold'em ones: fewer deals
    while (moreSamples(runs, budget.samples * 3, 20, stop)) {
      const deck = shuffled([...unseen]);
      let k = 0;
      const take = (n: number) => deck.slice(k, (k += n));
      const theirs = rivals.map((_, j) => {
        let down = take(downs[j]);
        for (let t = 0; t < 4 && aggressive[j] && !pair([...shown[j], ...down]) && deck.length - k > 7 * rivals.length; t++) down = take(downs[j]);
        return [...shown[j], ...down, ...take(toCome)];
      });
      const me = [...mine, ...take(toCome)];
      const v = bestHand(me).score;
      const scores = theirs.map((h) => bestHand(h).score);
      const best = Math.max(...scores);
      if (v > best) won += 1;
      else if (v === best) won += 1 / (1 + scores.filter((x) => x === best).length);
      runs++;
    }
    return won / runs;
  }

  /** Whether `seat` acts last on this street among those still able to bet (it has position). */
  function actsLast(s: S, seat: number): boolean {
    const d = s.data;
    const n = s.players.length;
    // after the first street the action starts left of the button, so the button acts last
    const order = (x: number) => (x - d.button - 1 + n) % n;
    return s.players.every((p) => p.seat === seat || !bet.canAct(d.b, p.seat) || order(p.seat) < order(seat));
  }

  /**
   * Normal and Hard bots bet on their real chances: they call when the pot (counting some of what's
   * still to come) pays for the risk, and bet or raise when well ahead. Hard also plays like a good
   * player: it steals the blinds from late position, bets when everyone checks to it with few left
   * to fold (often as a bluff), and raises with a draw. Normal makes those moves now and then.
   */
  function oddsBot(s: S, seat: number, o: bet.BetOptions, level: number, raise: (to: number) => Action): Action {
    const d = s.data;
    const eq = equity(s, seat, level);
    const rivals = s.players.filter((p) => p.seat !== seat && !d.b.folded[p.seat] && !d.b.out[p.seat]).length;
    const pot = bet.potTotal(d.b);
    const r = Math.random();
    // against several players a hand needs to be better than its fair share to be "strong"
    // (aces win about 85% heads-up but only about 64% against three others)
    const fair = 1 / (rivals + 1);
    const strong = eq > Math.min(0.75, fair * 1.8);
    const good = eq > Math.min(0.6, fair * 1.3);
    const sized = (frac: number) => Math.min(o.maxRaiseTo, Math.max(o.minRaiseTo, d.b.currentBet + Math.round(pot * frac)));
    // how often it makes a move without the cards for it: Normal now and then, Hard as a good player does
    const nerve = level >= 2 ? 1 : 0.4;
    const inPosition = actsLast(s, seat);
    const postflop = d.street > 0;
    // first in before the flop (nobody but the blinds has bet), from late position: raise to steal the blinds
    const firstIn =
      !postflop && !stud && d.b.currentBet === d.bb && s.players.every((p) => d.b.bets[p.seat] === 0 || d.acted[p.seat]?.endsWith(`blind ${d.b.bets[p.seat]}`));
    if (firstIn && o.canRaise && !good) {
      const toAct = s.players.filter((p) => p.seat !== seat && bet.canAct(d.b, p.seat) && !d.acted[p.seat]).length;
      const late = toAct <= 2 || (rivals === 1 && seat === d.button);
      if (late && eq > fair * 0.9 && r < 0.5 * nerve) return raise(Math.min(o.maxRaiseTo, Math.max(o.minRaiseTo, Math.round(d.bb * 2.5))));
    }
    if (o.canCheck) {
      if (o.canRaise && strong) return raise(sized(0.66));
      if (o.canRaise && good && r < 0.5) return raise(sized(0.5));
      // checked to it with one or two left: a bet now and then takes the pot (not too often: against
      // a player who calls, bluffs cost more than they win; tried against Normal and Easy in tests/selfplay)
      if (o.canRaise && postflop && rivals <= 2 && r < ((inPosition ? 0.2 : 0.1) * nerve) / rivals) return raise(sized(0.5));
      return { type: 'check' };
    }
    if (o.canRaise && strong && r < 0.6) return raise(sized(1));
    // a draw heads-up before the river: raise, to win now or improve later
    if (o.canRaise && postflop && d.street < lastStreet && rivals === 1 && eq > 0.3 && !good && r < 0.2 * nerve) return raise(sized(1));
    // the price of calling, counting some of what the others will put in on later streets
    const later = d.street < lastStreet ? o.toCall * rivals * 0.5 : 0;
    const price = o.toCall / Math.max(1, pot + o.toCall + later);
    if (eq > price + 0.02) return { type: 'call' };
    return { type: 'fold' };
  }

  /** Draw poker: what a bot throws away — keep made hands, pairs, four to a flush or an open straight. */
  function botDiscards(s: S, seat: number): string[] {
    const cards = ids(hand(s, seat));
    const v = eval5(cards);
    if (v.category >= 4) return []; // straight or better: stand pat
    const max = drawLimit(s, seat);
    const rank = (c: string) => parseCard(c).rank;
    const count = (r: number) => cards.filter((c) => rank(c) === r).length;
    if (v.category >= 1) {
      // keep the pairs, trips or quads; draw to the rest
      const junk = cards.filter((c) => count(rank(c)) === 1);
      return v.category === 2 ? junk : junk.slice(0, max);
    }
    for (const suit of ['S', 'H', 'D', 'C']) {
      const inSuit = cards.filter((c) => parseCard(c).suit === suit);
      if (inSuit.length === 4) return cards.filter((c) => !inSuit.includes(c));
    }
    const sorted = [...cards].sort((a, b) => rank(a) - rank(b));
    for (const four of [sorted.slice(0, 4), sorted.slice(1)]) {
      const r = four.map(rank);
      if (new Set(r).size === 4 && r[3] - r[0] === 3) return cards.filter((c) => !four.includes(c));
    }
    // nothing: keep the highest card (or two) and draw the rest
    const high = [...cards].sort((a, b) => rank(b) - rank(a));
    return high.slice(cards.length - max);
  }

  /** Crude 0–1 hand strength used by bots. */
  function handStrength(s: S, seat: number): number {
    const cards = cardsOf(s, seat);
    if (stud) {
      if (cards.length >= 5) return Math.min(1, 0.2 + bestHand(cards).category * 0.17);
      const ranks = cards.map((c) => parseCard(c).rank);
      const paired = Math.max(...ranks.filter((r, i) => ranks.indexOf(r) !== i), 0);
      return paired ? Math.min(1, 0.55 + paired / 35) : Math.max(...ranks) / 28;
    }
    const board = ids(zone(s, 'board'));
    if (draw) {
      const v = eval5(cards);
      const hi = Math.max(...cards.map((c) => parseCard(c).rank));
      return Math.min(
        1,
        v.category === 0 ? hi / 40 : v.category === 1 ? 0.35 + (v.score / eval5(['AS', 'AH', 'KC', 'QD', 'JC']).score) * 0.2 : 0.55 + v.category * 0.07,
      );
    }
    if (board.length === 0) {
      const [a, b] = cards.map(parseCard).sort((x, y) => y.rank - x.rank);
      const hi = Math.max(a.rank, b.rank);
      const lo = Math.min(a.rank, b.rank);
      let v = (hi + lo) / 28;
      if (a.rank === b.rank) v = 0.6 + a.rank / 35;
      if (a.suit === b.suit) v += 0.05;
      if (hi - lo === 1) v += 0.03;
      return Math.min(1, v);
    }
    const best = evaluate(cards, board);
    const boardOnly = board.length >= 5 ? bestHand(board).category : 0;
    const cat = best.category > boardOnly ? best.category : Math.min(best.category, 0.5);
    return Math.min(1, 0.2 + cat * 0.17);
  }

  return module;
}
