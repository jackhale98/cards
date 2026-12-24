import type { EventPersonal, EventPublic } from '../engine/events';
import type { OtherResult, TableChange } from '../engine/types';
import type { SignedMove } from './eventCrypto';
import type { EventTable, TableNews } from './host/event';
import type { Op } from './patch';
import type { Avatar, View } from './protocol';

/**
 * Messages in a tournament's own rooms (the director's: see src/net/director/desk.ts), between the
 * director and the phones signing up or finding their table, the screens showing the event, and
 * the phones hosting its tables. An older app ignores them (and can't open a tournament's code).
 */

/** Bumped when these messages change: a phone or table on another version is asked to reload. */
export const EVENT_PROTOCOL = 3;

/** A table's progress, for its tile on the screens: whether it's dealt, hands played, who's still to come, and the game's own totals. */
export interface TableTile {
  started: boolean;
  over: boolean;
  hands: number;
  /** Players the table is still waiting for (by name). */
  waiting: string[];
  /** The scoreboard's totals, as everyone sees them (null: none to show). */
  totals: { name: string; total: string }[] | null;
}

/** Someone signed up, as everyone may see: their name, look, and who they asked to partner (partnership games). */
export interface EventPerson {
  id: string;
  name: string;
  avatar?: Avatar;
  partner?: string;
  /** Duplicate teams: someone whose pair they'd like on their team. */
  team?: string;
  /** A bot the director put in. */
  bot?: boolean;
}

/**
 * What the screens show, as the director chooses: the tables, the standings, and the bracket (a
 * knockout) or the travellers (duplicate) in turn, or just one of them, or the tables live, one
 * after another.
 */
export type BoardShow = 'turn' | 'tables' | 'standings' | 'bracket' | 'travellers' | 'live';
export const BOARD_SHOWS: readonly BoardShow[] = ['turn', 'tables', 'standings', 'bracket', 'travellers', 'live'];

/** A standby's copy, at most (the relay passes on up to 512 KB a message). */
export const MAX_COPY = 480_000;

/** To the director. */
export type EventInMsg =
  /** Signing up: who they are and their secret (sent this once). */
  | { t: 'evJoin'; v: number; cid: string; name: string; avatar?: Avatar; secret: string }
  /** Back (signed up before): the director answers with a challenge. `quiet`: from a table (no board, only moves). */
  | { t: 'evBack'; v: number; cid: string; quiet?: boolean }
  /** At a table (on), or back at the event (off): see EventLink.setQuiet. */
  | { t: 'evQuiet'; on: boolean }
  /** A table's host linking up for its round and table: the director answers with a challenge. */
  | { t: 'evLink'; v: number; cid: string; round: number; table: number }
  /** The answer to the challenge. */
  | { t: 'evProve'; mac: string }
  /** A screen showing the event. */
  | { t: 'evScreen'; v: number }
  /** A standby director (a screen too), with the token from its link. */
  | { t: 'evStandby'; v: number; token: string }
  /** Partnership games: who they'd like to partner (null: nobody yet). */
  | { t: 'evPartner'; with: string | null }
  /** From a table's host: its news (sent again until acknowledged), its progress, its screen's view while featured. */
  | { t: 'evNews'; id: number; news: TableNews }
  | { t: 'evTile'; tile: TableTile }
  | { t: 'evView'; view: View }
  /**
   * From a table's host: the table's latest backup, sealed as its players' are (the relay keeps the
   * key), and the token that takes it over: if the host's phone goes quiet, the director hosts the
   * table from it (see Desk.adopt).
   */
  | { t: 'evTableBackup'; blob: string; v: number; token: string }
  /**
   * From a table's host: it's leaving, its game going on (knocked out, say). `handed`: someone
   * playing there hosts it next, and will link up; else nobody there can, and the director is to,
   * now (an older director sees the table go quiet, and takes it over then).
   */
  | { t: 'evLeaving'; handed: boolean }
  /** From a table's host: it's still here (when it has had nothing else to say for a while). */
  | { t: 'evAlive' }
  /** A board patch didn't fit the board this device has: the whole board again. */
  | { t: 'evResync' }
  /** From a standby: what it should have (see evAlive) and hasn't, a message having been lost: the copy, these tables' backups. */
  | { t: 'evMissing'; copy: boolean; tables: number[] };

/** What the screens show (see evBoard). */
export interface BoardBody {
  board: EventPublic;
  people: EventPerson[];
  tiles?: { table: number; tile: TableTile | null }[];
  live?: { table: number; view: View } | null;
  show?: BoardShow;
}

/** From the director. */
export type EventOutMsg =
  /** To each newcomer: the director is here (where the network can't vouch for its host, phones speak only to whoever says so). */
  | { t: 'evHere' }
  | { t: 'evChallenge'; n: string }
  /** In (signed up, or back): where they stand. */
  | { t: 'evWelcome'; you: EventPersonal }
  | { t: 'evRefused'; why: string; reload?: boolean }
  /** This room is full: that one instead. */
  | { t: 'evRoom'; code: string }
  | { t: 'evYou'; you: EventPersonal }
  /**
   * The event as the screens show it (and the people signed up, before it starts); `live`: a table
   * being featured. `v`: this board's version, which the next can be a patch on.
   */
  | ({ t: 'evBoard'; v?: number } & BoardBody)
  /**
   * What's changed since the board this device last had (version `base`): a hand at a poker table
   * moves a few stacks of a board that can run to a couple of hundred kilobytes.
   */
  | { t: 'evBoardPatch'; base: number; v: number; ops: Op[] }
  /** Go to this table. */
  | { t: 'evMove'; move: SignedMove }
  /** To a table's host: the table, who sits where (with their seats' keys), and what to deal. */
  | { t: 'evSeat'; table: EventTable }
  | { t: 'evHold'; on: boolean }
  | { t: 'evAdjust'; change: TableChange }
  | { t: 'evStandIn'; seat: number }
  /** Send the table's screen view while it's featured (or stop). */
  | { t: 'evFeature'; on: boolean }
  /** Duplicate teams: the results at the other table of its match, on the boards they've played (see Host.compare). */
  | { t: 'evCompare'; others: OtherResult[] }
  /** Pass these moves on to the players at the table (each signed for its player: see eventCrypto). */
  | { t: 'evForward'; moves: { cid: string; move: SignedMove }[] }
  | { t: 'evAck'; id: number }
  /** To a standby: the latest copy of the tournament, sealed (see director/standby.ts), and when it was made. */
  | { t: 'evBackup'; blob: string; at: number }
  /** To a standby: the latest backup of each table on a phone that has a new one, sealed as the copy is (see director/standby.ts TableCopy). */
  | { t: 'evTables'; tables: ({ table: number } & SealedTable)[] }
  /** To a standby: the director is still here; and when the copy and each table's backup it should have by now were made (0: one's coming). */
  | { t: 'evAlive'; copy?: number; tables?: [table: number, at: number][] };

/** A table's backup as a standby keeps it: sealed, and when that was. */
export interface SealedTable {
  at: number;
  blob: string;
}

export type EventMsg = EventInMsg | EventOutMsg;
