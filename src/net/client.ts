import type { Action } from '../engine/types';
import { isEventCode, isValidCode, type Avatar, type Frame, type HostMsg, type LobbyOp, type Night, type View } from './protocol';
import type { ExportFormat } from './exports/formats';
import type { Transport } from './transport';
import type { SignedMove } from './eventCrypto';
import { apply } from './patch';

/** No word from the host (which pings a quiet connection every 9 s or so) for this long means we've lost it. */
export const SILENT_AFTER_MS = 15_000;
/** Quiet for this long (a ping is overdue): see whether the connection itself has died. */
export const DOUBT_AFTER_MS = 11_000;
/** A move the host hasn't acknowledged goes again after this long (and the connection is checked)… */
export const ACT_AGAIN_MS = 2500;
/** …until this long after it was made: by then the table has moved on, and the player can see it. */
export const ACT_GIVE_UP_MS = 60_000;

/** A player's (or table display's) connection to the host. Holds the latest view. */
export class Client {
  view: View | null = null;
  hostPeer: string | null = null;
  connected = false;
  onView: (v: View) => void = () => {};
  onError: (msg: string) => void = () => {};
  onConnection: (connected: boolean) => void = () => {};
  /** Round-trip times from the host to each seat (ms), when they change. */
  onPings: (pings: (number | null)[]) => void = () => {};
  /** A moment of a finished hand, asked for with `replay` (null: there isn't one). */
  onFrame: (f: Frame | null) => void = () => {};
  /** The game as a file, asked for with `exportGame` (null: nothing to save). */
  onExport: (text: string | null) => void = () => {};
  /** Someone at the table reacted (see REACTIONS). */
  onReact: (id: string, e: number) => void = () => {};
  /** When we last heard anything from the host. */
  lastHeard = 0;
  /** The host's latest sealed backup of the game (only the relay can unlock it; see backup.ts). */
  backup: { blob: string; v: number; token?: string } | null = null;
  onBackup: (b: { blob: string; v: number; token?: string }) => void = () => {};
  /** The host is splitting the table (or sending a split-off table back): go to this one. */
  onMove: (m: {
    code: string;
    host?: boolean;
    night?: Night;
    parent?: string;
    back?: boolean;
    game?: { id: string; options: Record<string, number | boolean> };
    ev?: SignedMove;
  }) => void = () => {};
  /** Back from a table that split off: its code and finished games, sent with each hello. */
  returning: { from: string; night: Night } | null = null;
  /** A move is on its way and hasn't been acknowledged (true), or nothing is any more. */
  onSending: (sending: boolean) => void = () => {};
  /** The host took us off the table. */
  onRemoved: () => void = () => {};
  /** The host is leaving on purpose: `to` hosts from here (null: the table is closed). */
  onLeaving: (to: string | null) => void = () => {};
  /** Names this connection to the table, for the host to tell a move sent twice (with `seq`) from two moves. */
  private readonly nonce = Math.random().toString(36).slice(2, 12);
  /** Moves the host hasn't acknowledged, oldest first, and when each was made and last sent. */
  private moves: { a: Action; key: string; seq: number; hid: string | undefined; at: number; sent: number; offered: boolean }[] = [];
  private doubted = false;
  private seq = 0;
  /** The table's id (Lobby.tid), from the first host that answered. */
  private tid: string | undefined;
  private helloTimer: ReturnType<typeof setInterval>;

  constructor(
    private transport: Transport,
    private cid: string,
    private name: string,
    private avatar: Avatar | undefined,
    private display = false,
    /** The secret that holds our seat: only ever sent to the host. */
    private key = '',
  ) {
    transport.onPeerJoin = (peer) => this.hello(peer);
    transport.onPeerLeave = (peer) => {
      if (peer === this.hostPeer) this.setConnected(false);
    };
    // (a direct link died: whatever the host last sent over it may be lost, so ask for the table as it is)
    transport.onDoubt = (peer) => {
      if (peer !== this.hostPeer || !this.view) return;
      this.transport.send({ t: 'sync' }, peer);
      this.sendMoves(0);
    };
    transport.onMessage = (raw, from) => {
      const msg = raw as HostMsg;
      if (msg.t === 'ping') {
        this.transport.send({ t: 'pong', ts: msg.ts }, from);
        if (this.isHost(from)) this.heard();
        if (from === this.hostPeer && Array.isArray(msg.pings)) this.onPings(msg.pings.slice(0, 64));
        // (behind the host: its last change never arrived, and nothing has happened since to show it)
        if (from === this.hostPeer && this.view && msg.hid === this.view.hid && typeof msg.v === 'number' && msg.v > this.view.v)
          this.transport.send({ t: 'sync' }, from);
        return;
      }
      // everything else only counts from the host: other players can message us too
      if (!this.isHost(from)) return;
      if (msg.t === 'ack') {
        if (from === this.hostPeer && msg.n === this.nonce && typeof msg.seq === 'number') this.settle((m) => m.seq !== msg.seq);
        return;
      }
      if (msg.t === 'removed') {
        if (from === this.hostPeer) this.onRemoved();
        return;
      }
      if (msg.t === 'leaving') {
        if (from === this.hostPeer) this.onLeaving(typeof msg.to === 'string' ? msg.to : null);
        return;
      }
      if (msg.t === 'backup') {
        if (from !== this.hostPeer || typeof msg.blob !== 'string') return;
        this.backup = { blob: msg.blob, v: msg.v, ...(typeof msg.token === 'string' ? { token: msg.token } : {}) };
        this.onBackup(this.backup);
        return;
      }
      if (msg.t === 'move') {
        // (a tournament's move may be back to the event itself: its code, checked with its signature by the app)
        if (from !== this.hostPeer || typeof msg.code !== 'string' || !(isValidCode(msg.code) || (msg.ev && isEventCode(msg.code)))) return;
        this.onMove(msg);
        return;
      }
      if (msg.t === 'frame') {
        if (from !== this.hostPeer) return;
        const f = msg.frame;
        this.onFrame(f && typeof f === 'object' && f.state && f.status ? f : null);
        return;
      }
      if (msg.t === 'export') {
        if (from !== this.hostPeer) return;
        this.onExport(typeof msg.text === 'string' ? msg.text : null);
        return;
      }
      if (msg.t === 'view') {
        if (!msg.view || typeof msg.view !== 'object') return;
        // on networks that can't vouch for the host, keep to hosts of the table we joined (its id
        // survives the host reloading or a player taking over): a stranger who knows the code can't
        // pose as the host while we're reconnecting and collect our seat's key
        const tid = msg.view.lobby?.tid;
        if (this.tid && tid !== this.tid && this.transport.vouch?.(from) !== true) return;
        this.tid ??= typeof tid === 'string' ? tid : undefined;
        const fresh = from !== this.hostPeer;
        // the host asks who we are (we came in without showing our seat's key): tell it
        if (msg.view.who) {
          this.hostPeer = from;
          if (this.key) this.hello(from);
          return;
        }
        // the same host can reach us on several networks: take each version once, newest only
        // (a restarted host has a new id and starts counting again)
        const same = this.view && msg.view.hid === this.view.hid;
        if (same && msg.view.v <= this.view!.v) {
          if (from === this.hostPeer) this.heard();
          return;
        }
        this.hostPeer = from;
        this.heard();
        this.view = msg.view;
        // (another host now, reloaded or taken over: moves made to the last one aren't its business)
        this.settle((m) => m.hid === msg.view.hid);
        this.onView(msg.view);
        // a host we've only just found: show it our key, so it gives us our seat
        if (fresh) this.hello(from);
        // back in our seat: anything it didn't get goes again
        else if (msg.view.you >= 0) this.sendMoves(ACT_AGAIN_MS);
      } else if (msg.t === 'patch') {
        // what changed since the view we have: from the host we're with, on top of the version
        // it was made from (a repeat over a second network is skipped; one that doesn't fit, as
        // after a lost message, gets the whole view instead)
        if (!this.view || msg.hid !== this.view.hid || typeof msg.v !== 'number') return;
        // the host has moved us to another network: ask there for the whole view, then follow it
        if (from !== this.hostPeer) {
          if (msg.v > this.view.v) this.transport.send({ t: 'sync' }, from);
          return;
        }
        this.heard();
        if (msg.v <= this.view.v) return;
        const next = msg.base === this.view.v ? apply(this.view, msg.ops) : null;
        if (!next || typeof next !== 'object') return this.transport.send({ t: 'sync' }, from);
        // (the version isn't among the changes: it's the patch's own)
        next.v = msg.v;
        if (next.state && typeof next.state === 'object') next.state.v = msg.v;
        this.view = next;
        this.onView(next);
      } else if (msg.t === 'react') {
        if (from === this.hostPeer && typeof msg.id === 'string' && typeof msg.e === 'number') this.onReact(msg.id, msg.e);
      } else if (msg.t === 'err') {
        if (from !== this.hostPeer) return;
        if (typeof msg.seq === 'number') this.settle((m) => m.seq !== msg.seq);
        this.onError(String(msg.msg));
      }
    };
    // keep saying hello until a host answers (covers missed join events), and notice a host
    // that has gone quiet (it pings every few seconds) faster than WebRTC would
    this.helloTimer = setInterval(() => {
      const quiet = Date.now() - this.lastHeard;
      if (this.connected && quiet > DOUBT_AFTER_MS && !this.doubted) {
        this.doubted = true;
        this.transport.check?.();
      }
      if (this.connected && quiet > SILENT_AFTER_MS) this.setConnected(false);
      if (!this.connected) this.hello();
      else this.sendMoves(ACT_AGAIN_MS);
    }, 2000);
  }

  /**
   * Whether a message from `from` may be from the host. Our relay vouches for who the host is;
   * on networks that can't, we keep to the host we found first, unless it has gone quiet.
   */
  private isHost(from: string): boolean {
    const vouched = this.transport.vouch?.(from);
    if (vouched !== undefined) return vouched;
    return !this.hostPeer || from === this.hostPeer || !this.connected;
  }

  private heard() {
    this.lastHeard = Date.now();
    this.doubted = false;
    this.setConnected(true);
  }

  /** Say hello to everyone again (e.g. when the phone wakes up). */
  nudge() {
    this.hello();
  }

  private setConnected(c: boolean) {
    if (c === this.connected) return;
    this.connected = c;
    this.onConnection(c);
  }

  /** Say hello: to everyone while we look for the host, with our seat's key only to the host. */
  private hello(peer?: string) {
    const back = this.returning ? { from: this.returning.from, merge: this.returning.night.games } : {};
    const key = this.key && peer && peer === this.hostPeer ? { key: this.key } : {};
    const seen = this.view?.hid ? { seen: this.view.hid } : {};
    this.transport.send({ t: 'hello', cid: this.cid, name: this.name, avatar: this.avatar, display: this.display, ...key, ...back, ...seen }, peer);
  }

  /** Change name/avatar; the host applies it to your seat. */
  updateProfile(name: string, avatar?: Avatar) {
    this.name = name;
    this.avatar = avatar;
    if (this.hostPeer) this.hello(this.hostPeer);
  }

  /** Ask the host for a moment of a finished hand (see Frame). */
  replay(hand: number, step: number) {
    if (this.hostPeer) this.transport.send({ t: 'replay', hand, step }, this.hostPeer);
  }

  /** Ask the host for the game so far as a file (see Host.exportFile). */
  exportGame(format: ExportFormat = 'csv') {
    if (this.hostPeer) this.transport.send({ t: 'export', format }, this.hostPeer);
  }

  /** A lobby button, from the player holding the controls while the host's device is the table screen. */
  lobbyOp(op: LobbyOp) {
    if (!this.hostPeer) return this.onError('Not connected to the host yet');
    this.transport.send({ t: 'lobby', op }, this.hostPeer);
  }

  react(e: number) {
    if (this.hostPeer) this.transport.send({ t: 'react', e }, this.hostPeer);
  }

  /**
   * Make a move. It's sent again until the host acknowledges it (a phone's connection can die
   * without a word, taking the move with it), and the host makes it once however often it comes.
   * The same move again while the first is still on its way (a second tap, seeing nothing happen) is
   * the same move, not another. `once`: a real-time game's: a slap a few seconds late is no slap.
   */
  act(a: Action, once = false) {
    if (!this.hostPeer) return this.onError('Not connected to the host yet');
    const seq = ++this.seq;
    const now = Date.now();
    // (a host from before acknowledgements)
    if (once || !this.view?.acks) return this.transport.send({ t: 'act', a, seq }, this.hostPeer);
    const key = JSON.stringify(a);
    if (this.moves.some((m) => m.key === key)) return;
    this.moves.push({ a, key, seq, hid: this.view.hid, at: now, sent: now, offered: this.offers(a) });
    if (this.moves.length === 1) this.onSending(true);
    this.transport.send({ t: 'act', a, seq, n: this.nonce }, this.hostPeer);
  }

  private offers(a: Action) {
    return !!this.view?.actions?.some((x) => x.type === a.type);
  }

  /** Moves not acknowledged, sent at least `after` ms ago: again (the first time, the connection is checked too). */
  private sendMoves(after: number) {
    const now = Date.now();
    // (nor one that's no longer ours to make: it got there and its answer didn't, or a bot played for us)
    this.settle((m) => now - m.at < ACT_GIVE_UP_MS && (!m.offered || this.offers(m.a)));
    if (!this.moves.length || !this.hostPeer || !this.connected) return;
    if (now - this.moves[0].sent < after) return;
    if (this.moves[0].sent === this.moves[0].at) this.transport.check?.();
    for (const m of this.moves) {
      m.sent = now;
      this.transport.send({ t: 'act', a: m.a, seq: m.seq, n: this.nonce }, this.hostPeer);
    }
  }

  /** Keep only these moves waiting: the rest are done with. */
  private settle(keep: (m: Client['moves'][number]) => boolean) {
    if (!this.moves.length) return;
    this.moves = this.moves.filter(keep);
    if (!this.moves.length) this.onSending(false);
  }

  /** Leave the table on purpose: the host hears it at once (in the lobby, the seat is free). */
  leave() {
    clearInterval(this.helloTimer);
    this.transport.onMessage = () => {};
    this.transport.onPeerJoin = () => {};
    this.transport.onPeerLeave = () => {};
    if (this.hostPeer) this.transport.send({ t: 'bye' }, this.hostPeer);
    // (a moment for it to get away: a direct link drops what it hasn't sent)
    setTimeout(() => this.transport.leave(), 300);
  }

  close() {
    clearInterval(this.helloTimer);
    this.transport.leave();
  }
}
