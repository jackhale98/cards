import type { Msg } from './protocol';
import type { Transport } from './transport';
import { RELAY_URL } from './relayUrl';

export { RELAY_URL };

const ROOM_PREFIX = 'lamplight-v1-';
const ICE_SERVERS: RTCIceServer[] = [{ urls: 'stun:stun.cloudflare.com:3478' }];
/** With direct links carrying the game, the relay's socket is quiet: a ping this often keeps it open. */
const KEEPALIVE_MS = 25_000;
/**
 * Nothing at all from the relay for this long: ask it (a "ping", answered at the edge). At a table
 * the host pings everyone every 9 s or so, and they answer, so this asks only when something's up.
 */
export const QUIET_MS = 10_000;
/** Nor for this long when we have something to send: ask along with it (asking costs the relay nothing). */
const STALE_MS = 5000;
/**
 * …and if it doesn't answer in this long, the socket is dead, however open it looks: start another.
 * (Longer on a slow connection, from how long it has been taking to answer: see patience.)
 */
export const PONG_WAIT_MS = 6000;
const PONG_WAIT_MAX_MS = 20_000;
/** Asked because something says the network changed (a phone waking, back online, a move unanswered). */
export const CHECK_WAIT_MS = 3000;
/** A connection attempt that hasn't opened in this long is given up for a new one (longer each time: a slow network needs it). */
const CONNECT_WAIT_MS = 8000;
const CONNECT_WAIT_MAX_MS = 20_000;
/** While out of reach: try again after half a second, then twice as long each time, up to this… */
const RETRY_MAX_MS = 4000;
/** …and once it's been this long, less often (a phone left on a table with no signal). */
const LONG_OUT_MS = 120_000;
const RETRY_LONG_MS = 15_000;
/** A direct link not open this long after it was started is dropped. */
const LINK_WAIT_MS = 20_000;
/** After a direct link fails, the next try waits this long, twice as long each time (some networks never allow one). */
const LINK_AGAIN_MS = 5000;
const LINK_AGAIN_MAX_MS = 5 * 60_000;
/** Hosting: how often we remind the relay we're here (it lets players take over after 40s silent). */
const HOST_HEARTBEAT_MS = 15_000;
/** Messages kept while the relay is out of reach (fewer than it passes on in a second: see RATE there). */
const QUEUE_LIMIT = 100;
/**
 * Messages exchanged through the relay with a peer before a direct link is worth setting up.
 * Guests only say hello to each other (all game traffic goes through the host), so this keeps a
 * table to one link per guest instead of a link between every pair of phones.
 */
const LINK_AFTER = 3;

type FromRelay =
  | { t: 'welcome'; v?: number; peers: string[]; host?: string }
  | { t: 'taken' | 'moved' }
  | { t: 'join' | 'leave'; peer: string; h?: 1 }
  | { t: 'msg'; from: string; h?: 1; d?: Msg; s?: Signal }
  | { t: 'takeover'; key?: string; error?: string };
type Signal = { sdp: RTCSessionDescriptionInit } | { ice: RTCIceCandidateInit };

/** Tells when a phone moves between Wi-Fi and cell (where the browser says). */
const networkInfo = () => (navigator as { connection?: EventTarget }).connection;

interface Link {
  pc: RTCPeerConnection;
  dc: RTCDataChannel;
  /** ICE candidates that arrived before the remote description. */
  early: RTCIceCandidateInit[];
  /** It has been open (so it may have been carrying messages). */
  opened?: boolean;
  /** Gives up on a link that never opens. */
  timer: ReturnType<typeof setTimeout>;
}

const sha256 = async (text: string) =>
  [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, '0')).join('');

const randomId = () => Array.from(crypto.getRandomValues(new Uint8Array(9)), (b) => (b % 36).toString(36)).join('');

/**
 * Devices meet through the Lamplight relay (one WebSocket per device, one Durable Object per
 * table), which also passes along WebRTC offers so each pair of devices can open a direct data
 * channel. Messages go over the direct channel whenever it's open, so on the same WiFi game
 * traffic stays in the room; until then, or if a network won't allow direct links, the relay
 * carries them. Drops and reconnects are handled here, so callers just see peers come and go.
 */
export class RelayTransport implements Transport {
  readonly kind = 'relay';
  readonly selfId = randomId();
  /** Proves to the relay that a reconnect under our id is really us. */
  private readonly secret = randomId() + randomId();
  /** The peer the relay says is the host (it marks messages from the host's socket). */
  private hostPeer: string | null = null;
  /** The relay marks the host's messages (protocol 2 on): until it says so, we can't tell. */
  private marks = false;
  onMessage: Transport['onMessage'] = () => {};
  onPeerJoin: Transport['onPeerJoin'] = () => {};
  onPeerLeave: Transport['onPeerLeave'] = () => {};
  onDoubt: NonNullable<Transport['onDoubt']> = () => {};
  private ws: WebSocket | null = null;
  /** Peers the relay says are at the table. */
  private present = new Set<string>();
  /** Peers we've told our owner about (here via the relay, a direct link, or both). */
  private known = new Set<string>();
  private links = new Map<string, Link>();
  /** Messages exchanged with each peer through the relay (see LINK_AFTER). */
  private traffic = new Map<string, number>();
  private queue: string[] = [];
  private closed = false;
  private retries = 0;
  /** The next connection attempt, while waiting for it. */
  private again: ReturnType<typeof setTimeout> | null = null;
  /** The socket's health (see listen): the next look at it, and when the relay was last heard, and asked. */
  private pulse: ReturnType<typeof setTimeout> | null = null;
  private heard = Date.now();
  private asked = 0;
  private answerBy = 0;
  /** An answer came due while our own page was asleep: it had another chance. */
  private excused = false;
  /** How long the relay has lately taken to answer (or this connection to open), at the slow end. */
  private slow = 0;
  /** Sockets given up on, one after another, without a ping answered since. */
  private cuts = 0;
  /** Direct links that failed, by peer: how many times in a row. */
  private failures = new Map<string, number>();
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private readonly direct: boolean;

  /** Hosting: our secret claim on the table code (the relay turns away a different host). */
  private readonly hostKey?: string;
  /** Another host already holds this code: we've stopped, and the owner should pick a new one. */
  onTaken: () => void = () => {};
  /** Hosting: this same table has been opened on another page of this device; it hosts from there. */
  onMoved: () => void = () => {};
  /** Hosting: the key to our backups, left with the relay (again after every reconnect). */
  private backupKey: string | null = null;
  /** Hosting: hash of the token players need to take over (see deposit). */
  private gate: string | null = null;
  private takeoverReply: ((r: { key?: string; error?: string }) => void) | null = null;

  constructor(
    private code: string,
    private url = RELAY_URL,
    opts: { direct?: boolean; hostKey?: string } = {},
  ) {
    this.direct = (opts.direct ?? true) && typeof RTCPeerConnection !== 'undefined';
    this.hostKey = opts.hostKey;
    if (typeof window !== 'undefined') {
      window.addEventListener('online', this.woke);
      window.addEventListener('pageshow', this.woke);
      document.addEventListener('visibilitychange', this.woke);
      networkInfo()?.addEventListener('change', this.woke);
    }
    this.connect();
  }

  /** Back online, or the phone woke: the socket may have died without a word, so find out now. */
  private woke = () => {
    if (document.visibilityState !== 'hidden') this.check();
  };

  // ---- relay connection ----------------------------------------------------------------

  private connect() {
    if (this.closed) return;
    if (this.again) clearTimeout(this.again);
    this.again = null;
    const host = this.hostKey ? `&host=${encodeURIComponent(this.hostKey)}` : '';
    const ws = new WebSocket(`${this.url.replace(/\/$/, '')}/room/${ROOM_PREFIX}${this.code}?peer=${this.selfId}&secret=${this.secret}${host}`);
    this.ws = ws;
    const started = Date.now();
    // (on a bad network an attempt can hang for minutes: give up on it and try again)
    this.pulse = setTimeout(() => this.lost(ws), Math.min(CONNECT_WAIT_MAX_MS, CONNECT_WAIT_MS + this.retries * 2000));
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.retries = 0;
      this.answered();
      this.slow = Date.now() - started;
      if (this.backupKey) ws.send(this.depositText());
      for (const text of this.queue.splice(0)) ws.send(text);
      for (const w of this.openWaiters.splice(0)) w();
      this.listen();
      this.startHeartbeat();
    };
    ws.onmessage = (e) => {
      if (this.ws !== ws) return;
      this.answered();
      if (e.data === 'pong') {
        this.cuts = 0;
        return;
      }
      try {
        this.fromRelay(JSON.parse(e.data as string) as FromRelay);
      } catch (err) {
        console.warn('Bad relay message', err);
      }
    };
    ws.onclose = () => this.lost(ws);
  }

  /** Something has come from the relay: it's there. */
  private answered() {
    const now = Date.now();
    if (this.asked) this.slow = Math.max(now - this.asked, this.slow * 0.7);
    this.heard = now;
    this.asked = 0;
    this.excused = false;
  }

  /** How long to wait for an answer: `ms`, or more where answers have been slow to come (cutting off a slow connection only makes it slower). */
  private patience(ms: number) {
    return Math.min(PONG_WAIT_MAX_MS, Math.max(ms * 1.5 ** this.cuts, this.slow * 3));
  }

  /** The socket has gone (closed, never opened, or not answering): everyone we only reached through it is gone for now. */
  private lost(ws: WebSocket) {
    if (this.ws !== ws) return;
    this.ws = null;
    // (closing a dead socket can take the browser minutes: nothing it says counts any more)
    ws.onopen = ws.onmessage = ws.onclose = null;
    try {
      ws.close();
    } catch {
      /* already gone */
    }
    if (this.pulse) clearTimeout(this.pulse);
    this.pulse = null;
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    for (const peer of [...this.present]) {
      this.present.delete(peer);
      this.update(peer);
    }
    if (this.closed) return;
    // (we may be on another network now, where a direct link can be made)
    this.failures.clear();
    this.linkAfter.clear();
    const most = Date.now() - this.heard > LONG_OUT_MS ? RETRY_LONG_MS : RETRY_MAX_MS;
    const delay = Math.min(most, 500 * 2 ** this.retries++) * (0.75 + Math.random() * 0.5);
    this.again = setTimeout(() => this.connect(), delay);
  }

  /**
   * Whether the relay is still there. A phone that changes networks, or walks out of range, keeps a
   * socket that looks open and takes whatever it's given, for minutes. So: heard from lately, fine;
   * quiet for a while, ask; no answer, start again.
   */
  private listen() {
    if (this.pulse) clearTimeout(this.pulse);
    const now = Date.now();
    const next = this.asked ? this.answerBy : this.heard + (this.linked ? KEEPALIVE_MS : QUIET_MS);
    this.pulse = setTimeout(() => this.beat(), Math.max(0, next - now));
  }
  private beat() {
    const ws = this.ws;
    if (ws?.readyState !== WebSocket.OPEN) return;
    const now = Date.now();
    if (this.asked && now >= this.answerBy) {
      // (our own page was asleep: its timers ran late, so the relay gets another chance to answer)
      if (this.excused || now - this.answerBy < PONG_WAIT_MS) {
        // (perhaps it was only slow: wait longer next time)
        this.cuts++;
        return this.lost(ws);
      }
      this.excused = true;
      this.ask(CHECK_WAIT_MS);
    } else if (!this.asked && now - this.heard >= (this.linked ? KEEPALIVE_MS : QUIET_MS)) this.ask(PONG_WAIT_MS);
    this.listen();
  }

  private ask(wait: number) {
    const now = Date.now();
    this.asked = now;
    this.answerBy = now + this.patience(wait);
    this.ws?.send('ping');
  }

  /**
   * Something suggests the connection isn't what it seems (the phone woke, or a move went
   * unanswered): ask the relay now, and don't wait long. While reconnecting, try at once.
   */
  check() {
    if (this.closed) return;
    if (this.again) return this.connect();
    if (this.ws?.readyState !== WebSocket.OPEN || (this.asked && this.answerBy - Date.now() <= this.patience(CHECK_WAIT_MS))) return;
    this.ask(CHECK_WAIT_MS);
    this.listen();
  }

  /** Some direct link is open. */
  private get linked() {
    return [...this.links.keys()].some((p) => this.linkOpen(p));
  }

  private toRelay(envelope: { to?: string; d?: Msg; s?: Signal }) {
    const text = JSON.stringify(envelope);
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(text);
      // (sending says nothing about whether anyone's there: a dead socket takes it all the same)
      if (!this.asked && Date.now() - this.heard > STALE_MS) {
        this.ask(PONG_WAIT_MS);
        this.listen();
      }
      return;
    }
    // (a ping or its answer is no use late)
    if (envelope.d?.t === 'ping' || envelope.d?.t === 'pong') return;
    if (this.queue.length < QUEUE_LIMIT) this.queue.push(text);
  }

  private fromRelay(m: FromRelay) {
    if (m.t === 'takeover') {
      this.takeoverReply?.(m);
      this.takeoverReply = null;
    } else if (m.t === 'taken') {
      this.leave();
      this.onTaken();
    } else if (m.t === 'moved') {
      this.leave();
      this.onMoved();
    } else if (m.t === 'welcome') {
      this.marks = (m.v ?? 1) >= 2;
      if (m.host) this.hostPeer = m.host;
      for (const p of m.peers) this.arrived(p);
    } else if (m.t === 'join') {
      // (known before it says a word: a device waiting for the host greets it at once)
      if (m.h) this.hostPeer = m.peer;
      this.arrived(m.peer);
    } else if (m.t === 'leave') {
      this.present.delete(m.peer);
      this.update(m.peer);
    } else if (m.t === 'msg') {
      if (m.h) this.hostPeer = m.from;
      if (m.s) void this.signal(m.from, m.s);
      else if (m.d) {
        this.counted(m.from);
        this.onMessage(m.d, m.from);
      }
    }
  }

  private arrived(peer: string) {
    this.present.add(peer);
    this.update(peer);
  }

  /** Count a message through the relay; peers that really talk get a direct link. */
  private counted(peer: string) {
    const n = (this.traffic.get(peer) ?? 0) + 1;
    this.traffic.set(peer, n);
    if (n >= LINK_AFTER) this.offerLink(peer);
  }

  /** Tell our owner when a peer becomes reachable (relay or direct) or stops being reachable. */
  private update(peer: string) {
    const here = this.present.has(peer) || this.linkOpen(peer);
    if (here && !this.known.has(peer)) {
      this.known.add(peer);
      this.onPeerJoin(peer);
    } else if (!here && this.known.has(peer)) {
      this.known.delete(peer);
      this.dropLink(peer);
      this.onPeerLeave(peer);
    }
  }

  // ---- direct WebRTC links ---------------------------------------------------------------

  /**
   * A direct link we can send on: open, and its connection answering. A link whose network has gone
   * stays "open" for half a minute, swallowing messages: once it stops answering ("disconnected",
   * a few seconds), everything goes through the relay, until it recovers or fails.
   */
  private linkOpen(peer: string) {
    const link = this.links.get(peer);
    return link?.dc.readyState === 'open' && link.pc.connectionState !== 'disconnected' && link.pc.connectionState !== 'failed';
  }

  private makeLink(peer: string): Link {
    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    // both sides create the same pre-agreed channel, so neither has to wait to be offered one
    const dc = pc.createDataChannel('m', { negotiated: true, id: 0, ordered: true });
    const link: Link = { pc, dc, early: [], timer: setTimeout(() => dc.readyState !== 'open' && this.linkLost(peer, link), LINK_WAIT_MS) };
    this.links.set(peer, link);
    pc.onicecandidate = (e) => e.candidate && this.toRelay({ to: peer, s: { ice: e.candidate.toJSON() } });
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed') return this.linkLost(peer, link);
      if (this.links.get(peer) !== link) return;
      this.update(peer);
      // (what was last sent over it may not have arrived)
      if (pc.connectionState === 'disconnected' && this.known.has(peer)) this.onDoubt(peer);
    };
    dc.onopen = () => {
      clearTimeout(link.timer);
      link.opened = true;
      this.failures.delete(peer);
      this.update(peer);
    };
    dc.onclose = () => this.linkLost(peer, link);
    dc.onmessage = (e) => {
      try {
        this.onMessage(JSON.parse(e.data as string) as Msg, peer);
      } catch (err) {
        console.warn('Bad direct message', err);
      }
    };
    return link;
  }

  /** The lower id makes the offer, so two devices never offer each other at once. */
  private offerLink(peer: string) {
    if (!this.direct || this.closed || this.links.has(peer) || this.selfId > peer || Date.now() < (this.linkAfter.get(peer) ?? 0)) return;
    const { pc } = this.makeLink(peer);
    void (async () => {
      try {
        await pc.setLocalDescription(await pc.createOffer());
        this.toRelay({ to: peer, s: { sdp: pc.localDescription!.toJSON() } });
      } catch (e) {
        console.warn('Direct link offer failed', e);
      }
    })();
  }

  private async signal(from: string, s: Signal) {
    if (!this.direct || this.closed) return;
    try {
      if ('sdp' in s) {
        if (s.sdp.type === 'offer') {
          // a fresh offer replaces any half-made link (the other side may have restarted)
          this.dropLink(from);
          const link = this.makeLink(from);
          await link.pc.setRemoteDescription(s.sdp);
          await link.pc.setLocalDescription(await link.pc.createAnswer());
          this.toRelay({ to: from, s: { sdp: link.pc.localDescription!.toJSON() } });
          for (const c of link.early.splice(0)) await link.pc.addIceCandidate(c);
        } else {
          const link = this.links.get(from);
          if (link?.pc.signalingState !== 'have-local-offer') return;
          await link.pc.setRemoteDescription(s.sdp);
          for (const c of link.early.splice(0)) await link.pc.addIceCandidate(c);
        }
      } else {
        const link = this.links.get(from);
        if (!link) return;
        if (link.pc.remoteDescription) await link.pc.addIceCandidate(s.ice);
        else link.early.push(s.ice);
      }
    } catch (e) {
      console.warn('Direct link signalling failed', e);
    }
  }

  private linkLost(peer: string, link: Link) {
    if (this.links.get(peer) !== link) return;
    this.dropLink(peer);
    this.update(peer);
    if (link.opened && this.known.has(peer)) this.onDoubt(peer);
    // try again in a while if they're still at the table (e.g. after switching networks), waiting
    // longer each time: where a direct link can't be made, trying over and over only costs battery
    const n = this.failures.get(peer) ?? 0;
    this.failures.set(peer, n + 1);
    const wait = Math.min(LINK_AGAIN_MAX_MS, LINK_AGAIN_MS * 2 ** n);
    this.linkAfter.set(peer, Date.now() + wait);
    setTimeout(() => this.present.has(peer) && this.offerLink(peer), wait + 10);
  }
  /** Not to offer a peer another direct link before this time (one has just failed). */
  private linkAfter = new Map<string, number>();

  private dropLink(peer: string) {
    const link = this.links.get(peer);
    if (!link) return;
    this.links.delete(peer);
    clearTimeout(link.timer);
    link.dc.onclose = null;
    link.pc.onconnectionstatechange = null;
    link.dc.close();
    link.pc.close();
  }

  // ---- Transport -------------------------------------------------------------------------

  send(msg: Msg, to?: string) {
    if (!to) {
      for (const peer of this.known) this.send(msg, peer);
      return;
    }
    const link = this.links.get(to);
    if (link && this.linkOpen(to)) {
      try {
        link.dc.send(JSON.stringify(msg));
        return;
      } catch {
        /* fall back to the relay */
      }
    }
    this.counted(to);
    this.toRelay({ to, d: msg });
  }

  /**
   * Hosting: leave the key to our backups with the relay (see backup.ts), and the hash of `gate`,
   * the token players get with their backups (only they may take over).
   */
  async deposit(key: string, token?: string) {
    const gate = token ? await sha256(token) : null;
    if (this.closed) return;
    this.backupKey = key;
    this.gate = gate;
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(this.depositText());
    this.startHeartbeat();
  }

  /** Hosting: hand the table over now (a player's takeover needn't wait to see that we've gone). */
  release() {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    this.backupKey = null;
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ k: 'release' }));
  }

  private depositText() {
    return JSON.stringify({ k: 'deposit', key: this.backupKey, ...(this.gate ? { gate: this.gate } : {}) });
  }

  /**
   * Whether `peer` is the table's host, as the relay vouches (it marks the host's messages). Over
   * a direct link the peer is the one the relay introduced, so the same answer holds.
   */
  vouch(peer: string): boolean | undefined {
    return this.marks ? peer === this.hostPeer : undefined;
  }

  /** Hosting: repeat the deposit as a heartbeat, so the relay can tell we're really still here. */
  private startHeartbeat() {
    if (!this.backupKey || this.heartbeat || this.ws?.readyState !== WebSocket.OPEN) return;
    const ws = this.ws;
    this.heartbeat = setInterval(() => ws.readyState === WebSocket.OPEN && ws.send(this.depositText()), HOST_HEARTBEAT_MS);
  }

  /**
   * Ask to take over this table from a host that has gone: on success the relay gives us the key
   * to the backups and moves the table's code to `newHostKey`. Errors: `host-here` (it's back),
   * `too-soon` (it only just left), `no-backup` (none left, or someone else took over first),
   * `offline` (no answer from the relay).
   */
  takeover(newHostKey: string, token?: string): Promise<{ key?: string; error?: string }> {
    return new Promise((resolve) => {
      if (this.ws?.readyState !== WebSocket.OPEN) return resolve({ error: 'offline' });
      const timer = setTimeout(() => {
        this.takeoverReply = null;
        resolve({ error: 'offline' });
      }, 5000);
      this.takeoverReply = (r) => {
        clearTimeout(timer);
        resolve(r);
      };
      this.ws.send(JSON.stringify({ k: 'takeover', host: newHostKey, ...(token ? { token } : {}) }));
    });
  }

  /** Connected to the relay (false: not within `ms`). */
  opened(ms = 8000): Promise<boolean> {
    if (this.ws?.readyState === WebSocket.OPEN) return Promise.resolve(true);
    if (this.closed) return Promise.resolve(false);
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        this.openWaiters = this.openWaiters.filter((w) => w !== done);
        resolve(false);
      }, ms);
      this.openWaiters.push(done);
    });
  }
  private openWaiters: (() => void)[] = [];

  /** The relay counts as one "relay"; `direct` is how many devices we reach without it. */
  /** (`hosted`: whether the relay says a host is here; unknown until it has welcomed us, or from an older relay) */
  relays(): { up: number; total: number; direct: number; hosted?: boolean } {
    return {
      ...(this.marks ? { hosted: this.hostPeer !== null && this.present.has(this.hostPeer) } : {}),
      up: this.ws?.readyState === WebSocket.OPEN ? 1 : 0,
      total: 1,
      direct: [...this.links.keys()].filter((p) => this.linkOpen(p)).length,
    };
  }

  leave() {
    this.closed = true;
    if (this.pulse) clearTimeout(this.pulse);
    if (this.again) clearTimeout(this.again);
    if (this.heartbeat) clearInterval(this.heartbeat);
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', this.woke);
      window.removeEventListener('pageshow', this.woke);
      document.removeEventListener('visibilitychange', this.woke);
      networkInfo()?.removeEventListener('change', this.woke);
    }
    for (const peer of [...this.links.keys()]) this.dropLink(peer);
    this.ws?.close();
    this.ws = null;
  }
}
