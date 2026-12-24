import { parseCard, RANK_WORDS, rankPlural } from '../cards';
import { createState, deal, hand, ids, log, moveCards, name, nextSeat, placesFromScores, resetDeck, sortHand, zone } from '../state';
import { botLevel } from '../bots/search';
import { rngSalt } from '../rng';
import { ownOnly } from '../redact';
import { assertRule, type Action, type ActionSpec, type GameConfig, type GameModule, type GameState } from '../types';

/**
 * Cheat, aka Bullshit or I Doubt It (pagat.com/beating/cheat.html). Configured from `game.json`:
 *
 * ```jsonc
 * "rules": { "family": "cheat" }
 * ```
 * All the cards are dealt. In turn, players put one or more cards face down on the pile and say
 * they are the next rank in sequence (aces, then twos, threes … kings, aces again) — truthfully or
 * not. Before the next player plays, anyone may call "Cheat!": the cards are turned up, and whoever
 * was wrong (the player, if any card isn't that rank; otherwise the caller) picks up the whole pile.
 * Play carries on to the left of the player who was challenged. The first to get rid of their
 * cards, and survive any challenge to that last play, wins.
 */
export interface CheatData {
  /** The rank (2–14) that must be claimed next. */
  rank: number;
  /** The last play: who, how many, which rank they said — open to challenge until the next play. */
  last: { seat: number; count: number; rank: number } | null;
  /** The last challenge: the cards turned up (also in the `shown` zone), and how it went. */
  reveal: { caller: number; player: number; lied: boolean } | null;
  /** Who claimed each rank, and how many (public — bots use it). */
  claims: { seat: number; count: number; rank: number }[];
  /** Where the claims still in the pile start (everything before went to someone's hand). */
  pileFrom?: number;
  /** What each seat has put on the pile since it was last picked up (each sees only its own). */
  put?: string[][];
  /**
   * What each seat remembers of the others' hands (`memory[viewer][other]`; each sees only its own):
   * its own cards, and the cards turned up, that went to whoever picked up a pile. A play of the
   * rank they're known to hold is taken to use them.
   */
  memory?: string[][][];
  result: { lines: string[] } | null;
}

type S = GameState<CheatData>;

/** Ranks in calling order: A, 2 … K. */
const SEQ = [14, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13];
const after = (rank: number) => SEQ[(SEQ.indexOf(rank) + 1) % SEQ.length];
const COUNT = ['', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'];
/** "two sevens", "one ace". */
const said = (count: number, rank: number) => `${COUNT[count] ?? count} ${count === 1 ? RANK_WORDS[rank] : rankPlural(rank)}`;

export function cheatFamily(config: GameConfig): GameModule<CheatData> {
  const decks = (s: S) => (s.players.length >= 7 ? 2 : 1);
  const maxPlay = (s: S) => 4 * decks(s);

  function start(s: S) {
    const d = s.data;
    resetDeck(s, { ...config, deck: { ...config.deck, decks: decks(s) } });
    for (const z of Object.values(s.zones)) if (z.id !== 'deck') z.cards = [];
    while (zone(s, 'deck').cards.length) deal(s, [{ to: 'hand', count: 1 }]);
    s.players.forEach((_, i) => sortHand(s, i));
    d.rank = 14;
    d.last = null;
    d.reveal = null;
    d.claims = [];
    d.pileFrom = 0;
    d.put = s.players.map(() => []);
    d.memory = s.players.map(() => s.players.map(() => []));
    d.result = null;
    s.phase = 'play';
    s.turn = nextSeat(s, s.dealer);
    log(s, `${name(s, s.dealer)} deals; ${name(s, s.turn)} starts with aces`);
  }

  /** Someone has played their last cards and nobody challenged in time: they win. */
  function finish(s: S, seat: number) {
    s.winner = [seat];
    s.phase = 'gameOver';
    s.turn = null;
    s.data.result = { lines: [`${name(s, seat)} is out of cards!`] };
    log(s, s.data.result.lines[0], seat, 'Out!');
  }

  /** The challenge window closes when the next player moves; an unchallenged empty hand wins. */
  function closeWindow(s: S) {
    const d = s.data;
    if (d.last && !hand(s, d.last.seat).cards.length) {
      finish(s, d.last.seat);
      return true;
    }
    return false;
  }

  function challenge(s: S, caller: number) {
    const d = s.data;
    collectShown(s);
    const last = d.last!;
    const pile = zone(s, 'pile').cards;
    const played = pile.slice(-last.count).map((c) => c.id);
    const lied = played.some((c) => parseCard(c).rank !== last.rank);
    const loser = lied ? last.seat : caller;
    // the challenged cards are shown face up; the rest of the pile goes straight to the loser
    moveCards(s, 'pile', 'shown', played, { up: true });
    const rest = ids(zone(s, 'pile'));
    moveCards(s, 'pile', `hand:${loser}`, rest);
    // everyone remembers where their own cards went, and the ones turned up
    if (d.put && d.memory) {
      s.players.forEach((_, v) => {
        if (v !== loser) d.memory![v][loser] = [...new Set([...d.memory![v][loser], ...d.put![v], ...played])];
      });
      d.put = s.players.map(() => []);
    }
    d.reveal = { caller, player: last.seat, lied };
    d.pileFrom = d.claims.length;
    log(
      s,
      `${name(s, caller)} calls Cheat! on ${name(s, last.seat)} — ${lied ? 'caught lying' : 'it was true'}; ${name(s, loser)} picks up the pile`,
      caller,
      'Cheat!',
    );
    d.last = null;
    // play goes on from the left of the player who was challenged; the next rank follows on
    s.turn = nextSeat(s, last.seat);
    d.rank = after(last.rank);
    // a player who went out and was truthful wins now
    if (!lied && !hand(s, last.seat).cards.length) return finish(s, last.seat);
    // the turned-up cards join the loser's hand once everyone has seen them (at the next play)
  }

  /** Cards turned up in a challenge go to whoever picked up the pile, when play moves on. */
  function collectShown(s: S) {
    const d = s.data;
    if (!d.reveal) return;
    const loser = d.reveal.lied ? d.reveal.player : d.reveal.caller;
    moveCards(s, 'shown', `hand:${loser}`, ids(zone(s, 'shown')), { up: false });
    sortHand(s, loser);
    d.reveal = null;
  }

  // ---- bots ------------------------------------------------------------------------------

  /** How many of `rank` a seat can see (its own hand and the cards turned up). */
  function seen(s: S, seat: number, rank: number) {
    return [...ids(hand(s, seat)), ...ids(zone(s, 'shown'))].filter((c) => parseCard(c).rank === rank).length;
  }

  function botPlay(s: S, seat: number): Action {
    const d = s.data;
    const own = ids(hand(s, seat));
    const true_ = own.filter((c) => parseCard(c).rank === d.rank);
    if (true_.length) {
      // the truth, sometimes padded with one more card when holding few
      const extra = own.filter((c) => parseCard(c).rank !== d.rank);
      const pad = Math.random() < [0.4, 0.25, 0.1][botLevel(s.options)] && extra.length && true_.length < maxPlay(s) ? [extra[0]] : [];
      return { type: 'play', cards: [...true_, ...pad] };
    }
    // nothing of the rank: get rid of a card we won't need for a while (Easy: any card)
    if (botLevel(s.options) === 0) return { type: 'play', cards: [own[Math.floor(Math.random() * own.length)]] };
    const soon = (r: number) => (SEQ.indexOf(r) - SEQ.indexOf(d.rank) + 13) % 13;
    const pick = [...own].sort((a, b) => soon(parseCard(b).rank) - soon(parseCard(a).rank))[0];
    return { type: 'play', cards: [pick] };
  }

  /**
   * Bot strength is card counting and patience. Easy doesn't count, seldom calls, and lies with
   * any card. Normal counts its own cards. Hard also adds up every claim of that rank still in the
   * pile, remembers what it put on the pile and where cards went when a pile was picked up, and
   * otherwise rarely risks a call. Someone playing their last cards costs nothing to challenge (if
   * they told the truth they win either way): Hard always does, Normal mostly.
   */
  function botCalls(s: S, seat: number): boolean {
    const d = s.data;
    const last = d.last;
    const level = botLevel(s.options);
    if (!last || last.seat === seat) return false;
    const total = 4 * decks(s);
    // certain: more claimed than can exist besides ours
    if (level > 0 && last.count + seen(s, seat, last.rank) > total) return true;
    // one decision per bot per play (the host asks bots again and again: don't re-roll)
    const roll = (((d.claims.length * 7919 + seat * 104729 + rngSalt(s)) * 2654435761) >>> 0) / 2 ** 32;
    // their last cards: worth a look
    if (!hand(s, last.seat).cards.length) return roll < [0.3, 0.85, 1][level];
    let odds = (last.count >= 3 ? 0.25 : last.count === 2 ? 0.08 : 0.03) + seen(s, seat, last.rank) * 0.1;
    // a wrong call costs the whole pile: Easy seldom dares (it lets lies go), Hard saves its calls for when the counting says so
    odds *= [0.6, 1, 0.5][level];
    if (level === 2) {
      // claims of this rank already in the pile, plus ours: if they add up past the deck, someone lied
      const earlier = d.claims.slice(d.pileFrom ?? 0, -1).filter((c) => c.rank === last.rank && c.seat !== seat);
      const claimed = earlier.reduce((n, c) => n + c.count, 0) + last.count + seen(s, seat, last.rank);
      if (claimed > total) odds = Math.max(odds, 0.75);
      const isRank = (c: string) => parseCard(c).rank === last.rank;
      // our own cards of the rank on the pile: they can't be in this play
      const ours = (d.put?.[seat] ?? []).filter(isRank).length;
      if (last.count + seen(s, seat, last.rank) + ours > total) return true;
      // what we know the others hold of it (they may have played it since, so not certain)
      const memory = d.memory?.[seat] ?? [];
      const elsewhere = memory.reduce((n, cards, i) => (i === last.seat || i === seat ? n : n + cards.filter(isRank).length), 0);
      if (last.count + seen(s, seat, last.rank) + ours + elsewhere > total) odds = Math.max(odds, 0.85);
      // they picked up enough of it: probably true
      if ((memory[last.seat] ?? []).filter(isRank).length >= last.count) odds *= 0.2;
    }
    return roll < odds;
  }

  return {
    config,
    botLevels: true,

    setup(players, seed, options) {
      const s = createState<CheatData>(config, players, seed, options, { rank: 14, last: null, reveal: null, claims: [], result: null });
      s.dealer = players.length - 1;
      start(s);
      return s;
    },

    actions(s, seat) {
      const d = s.data;
      if (s.phase === 'gameOver') return [{ type: 'rematch', label: 'New game', style: 'primary' }];
      if (s.phase !== 'play') return [];
      const out: ActionSpec[] = [];
      if (d.last && d.last.seat !== seat) out.push({ type: 'cheat', label: `Cheat! (${name(s, d.last.seat)})`, style: 'danger' });
      if (s.turn === seat) {
        const own = ids(hand(s, seat));
        out.unshift({
          type: 'play',
          label: `Play as ${rankPlural(d.rank)}`,
          style: 'primary',
          select: { min: 1, max: Math.min(maxPlay(s), own.length), cards: own },
        });
        if (d.last && !hand(s, d.last.seat).cards.length) out.push({ type: 'accept', label: `Let ${name(s, d.last.seat)} win` });
      }
      return out;
    },

    apply(s, seat, a) {
      const d = s.data;
      if (a.type === 'rematch') {
        assertRule(s.phase === 'gameOver', 'Game not over');
        s.winner = undefined;
        s.dealer = nextSeat(s, s.dealer);
        return start(s);
      }
      assertRule(s.phase === 'play', 'Not now');
      if (a.type === 'cheat') {
        assertRule(d.last && d.last.seat !== seat, 'Nothing to challenge');
        return challenge(s, seat);
      }
      assertRule(s.turn === seat, 'Not your turn');
      if (a.type === 'accept') {
        assertRule(d.last && !hand(s, d.last.seat).cards.length, 'Nothing to accept');
        return void closeWindow(s);
      }
      assertRule(a.type === 'play', `Unknown action ${a.type}`);
      const cards = a.cards ?? [];
      const own = ids(hand(s, seat));
      assertRule(
        cards.length >= 1 && cards.length <= maxPlay(s) && new Set(cards).size === cards.length && cards.every((c) => own.includes(c)),
        `Play 1 to ${maxPlay(s)} cards`,
      );
      // playing on accepts the last play
      if (closeWindow(s)) return;
      collectShown(s);
      moveCards(s, `hand:${seat}`, 'pile', cards, { up: false, by: seat });
      d.put?.[seat].push(...cards);
      // the others take it they played what they were known to hold of that rank
      d.memory?.forEach((rows, v) => {
        if (v === seat) return;
        let n = cards.length;
        rows[seat] = rows[seat].filter((c) => !(parseCard(c).rank === d.rank && n-- > 0));
      });
      d.last = { seat, count: cards.length, rank: d.rank };
      d.claims.push(d.last);
      log(s, `${name(s, seat)}: “${said(cards.length, d.rank)}”`, seat, said(cards.length, d.rank));
      d.rank = after(d.rank);
      s.turn = nextSeat(s, seat);
    },

    redactData(s, viewer) {
      const d = s.data;
      return {
        ...d,
        ...(d.put ? { put: ownOnly(d.put, viewer) } : {}),
        ...(d.memory ? { memory: d.memory.map((rows, v) => (v === viewer ? rows : rows.map(() => []))) } : {}),
      };
    },

    bot(s, seat) {
      if (s.phase !== 'play') return null;
      const d = s.data;
      if (d.last && d.last.seat !== seat && botCalls(s, seat)) return { type: 'cheat' };
      if (s.turn !== seat) return null;
      if (d.last && !hand(s, d.last.seat).cards.length) return { type: 'accept' };
      return botPlay(s, seat);
    },

    standings(s) {
      // fewest cards left places best (the cards just turned up count for whoever picks them up)
      const r = s.data.reveal;
      const picksUp = r ? (r.lied ? r.player : r.caller) : -1;
      return placesFromScores(
        s.players.map((_, i) => (s.winner?.includes(i) ? -1 : hand(s, i).cards.length + (i === picksUp ? zone(s, 'shown').cards.length : 0))),
        true,
      );
    },

    status(s, viewer) {
      const d = s.data;
      let headline: string;
      if (s.phase === 'play') {
        const lastText = d.last ? `${name(s, d.last.seat)} said “${said(d.last.count, d.last.rank)}”` : '';
        const shown = d.reveal
          ? `${name(s, d.reveal.player)} ${d.reveal.lied ? 'was lying' : 'told the truth'} — ${name(s, d.reveal.lied ? d.reveal.player : d.reveal.caller)} takes the pile`
          : '';
        const turnText = s.turn === viewer ? `Your turn: play ${rankPlural(d.rank)}` : `${name(s, s.turn!)} plays ${rankPlural(d.rank)}`;
        headline = [shown || lastText, turnText].filter(Boolean).join(' · ');
      } else headline = d.result?.lines[0] ?? '';
      return {
        headline,
        seats: s.players.map((_, i) => ({
          badge: `${hand(s, i).cards.length} card${hand(s, i).cards.length === 1 ? '' : 's'}`,
          tag: i === s.dealer ? 'D' : undefined,
        })),
        banner: s.phase === 'gameOver' ? { title: `${name(s, s.winner![0])} wins!`, lines: d.result?.lines ?? [] } : undefined,
      };
    },
  };
}
