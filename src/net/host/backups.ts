import type { GameState } from '../../engine/types';
import { seal } from '../backup';
import type { Lobby } from '../protocol';
import type { HostEvent } from './event';
import type { HostSnapshot } from '../host';
import type { Transport } from '../transport';
import { BACKUP_EVERY_MS, BACKUP_HOLDERS, BACKUP_SOON_MS, END_PHASES } from './limits';

/** What a backup is made of and sent over: the host's table, as it is now. */
export interface BackupTable {
  readonly transport: Transport | null;
  readonly state: GameState | null;
  readonly lobby: Lobby;
  readonly keys: Record<string, string>;
  /** A tournament table's place in its event (see host/event.ts). */
  readonly event: HostEvent | null;
  /** The table's version now. */
  readonly v: number;
  /** Everything the host keeps (what a backup holds: see Host.snapshot). */
  readonly snap: HostSnapshot;
  /** transport peer → client id, and which peers are table screens. */
  readonly peers: Map<string, string>;
  readonly displays: Set<string>;
}

/**
 * Host handoff: two players hold a sealed backup of the table (one is enough to take over; two in
 * case one has gone too), sealed with a key only the relay holds. Sent at once when a game begins or
 * ends (until then what they hold is the lobby, or the last game) and when a hand ends (its scores
 * told: a tournament's director counts them, and mustn't see it played again), soon after a trick
 * ends or when someone new must hold one, and otherwise at most every BACKUP_EVERY_MS.
 */
export class Backups {
  /** The key backups are sealed with (held by the relay), and the token that lets a holder take over. */
  private key?: string;
  private token?: string;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** When the queued backup goes, and when the last one went. */
  private due = 0;
  private at = 0;
  private sent = -1;
  /**
   * Who holds the latest backup (client ids), and the connection it went on: one who's back on a new
   * connection is sent it again, as whatever went to the old one may never have arrived.
   */
  private holders = new Map<string, string>();
  /** The phase, and the cards on the trick, at the last broadcast: their change marks a trick or hand ending. */
  private seenPhase?: string;
  private seenGame = false;
  private seenTrick = 0;
  /** Someone away from the table holds the latest backup too: a tournament's director (see host/uplink.ts). */
  away: ((blob: string, v: number, token: string) => void) | null = null;
  /** The version they hold. */
  private awaySent = -1;

  /** The first backup made here has gone out (until then, the players hold the last host's: see App.openHost). */
  onFirst: () => void = () => {};

  constructor(private readonly t: BackupTable) {}

  /** The relay's sealing key and takeover token (none: no backups). */
  configure(key: string | undefined, token: string | undefined) {
    this.key = key;
    this.token = token;
  }

  stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /**
   * Queue a backup: at once when a game begins or ends or a hand ends, soon after a trick ends, or
   * when someone new must hold one (a holder has gone); otherwise within BACKUP_EVERY_MS of the last.
   */
  queue() {
    if (!this.t.transport || !this.key) return;
    const s = this.t.state;
    const trick = s?.zones.trick?.cards.length ?? 0;
    const ended = !!s && (s.phase !== this.seenPhase || (this.seenTrick > 0 && trick === 0));
    const now = Date.now();
    const atOnce = !!s !== this.seenGame || (!!s && s.phase !== this.seenPhase && END_PHASES.has(s.phase));
    this.seenGame = !!s;
    this.seenPhase = s?.phase;
    this.seenTrick = trick;
    const newHolder = this.chosen().some(([cid, peer]) => this.holders.get(cid) !== peer);
    const due = atOnce ? now : ended || newHolder ? now + BACKUP_SOON_MS : Math.max(now, this.at + BACKUP_EVERY_MS);
    if (this.timer) {
      if (this.due <= due) return;
      clearTimeout(this.timer);
    }
    this.due = due;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.send();
    }, due - now);
  }

  /**
   * The players to hold backups, and the connection to send each one's on: seated people who could
   * take over (not bots, not table screens), connected now. Those already holding one come first, so
   * a backup isn't passed around; then in seat order.
   */
  private chosen(): [string, string][] {
    const reach = new Map<string, string>();
    for (const [peer, cid] of this.t.peers) if (!this.t.displays.has(peer) && !reach.has(cid)) reach.set(cid, peer);
    const people = this.t.lobby.seats.filter((x) => !x.bot && !x.host && reach.has(x.id)).map((x) => x.id);
    const order = [...people.filter((c) => this.holders.has(c)), ...people.filter((c) => !this.holders.has(c))];
    return order.slice(0, BACKUP_HOLDERS).map((cid) => [cid, reach.get(cid)!]);
  }

  /**
   * A fresh backup for one player, now: the host is leaving, and they carry on from it. A
   * tournament's director has it too (should they not manage), and carries on from it if there's
   * no such player (`cid` null). False: none can be made, or they've gone.
   */
  async handTo(cid: string | null): Promise<boolean> {
    if (!this.key || !this.t.transport) return false;
    const v = this.t.v;
    const blob = await seal(this.t.snap, this.key);
    if (this.token) this.away?.(blob, v, this.token);
    if (cid === null) return !!this.token && !!this.away;
    const peer = [...this.t.peers].find(([p, c]) => c === cid && !this.t.displays.has(p))?.[0];
    if (!peer) return false;
    this.t.transport.send({ t: 'backup', blob, v, token: this.token }, peer);
    return true;
  }

  private async send() {
    const v = this.t.v;
    const to = this.chosen();
    // (nothing new: only a new holder needs it)
    const fresh = v === this.sent ? to.filter(([cid, peer]) => this.holders.get(cid) !== peer) : to;
    const away = this.token && v !== this.awaySent ? this.away : null;
    this.at = Date.now();
    if (!fresh.length && !away) return;
    // (noted before it's sealed, so a change meanwhile doesn't queue it all again)
    this.sent = v;
    this.holders = new Map(to);
    if (away) this.awaySent = v;
    const blob = await seal(this.t.snap, this.key!);
    for (const [, peer] of fresh) this.t.transport?.send({ t: 'backup', blob, v, token: this.token }, peer);
    if (fresh.length) {
      this.onFirst();
      this.onFirst = () => {};
    }
    away?.(blob, v, this.token!);
  }
}
