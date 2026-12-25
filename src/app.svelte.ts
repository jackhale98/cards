import type { Action } from './engine/types';
import { EXPORT_FILE, type ExportFormat } from './net/exports/formats';
import { newBackupKey, open as openBackup } from './net/backup';
import { workerBrain, type Brain } from './net/brain';
import { workerSolver } from './net/solver';
import { Client } from './net/client';
import { getGame, loadRules } from './games';
import type { Host, HostSnapshot } from './net/host';
import {
  AVATAR_COLORS,
  AVATAR_EMOJI,
  cleanAvatar,
  isEventCode,
  makeRoomCode,
  type Avatar,
  type Frame,
  type LobbyEvent,
  type Night,
  type View,
} from './net/protocol';
import type { SignedMove } from './net/eventCrypto';
import type { Events } from './event.svelte';
import type { MultiTransport, NetworkStatus } from './net/multiTransport';
import type { LocalTransport } from './net/localTransport';
import type { RelayTransport } from './net/relayTransport';
import { closeTopDialog } from './ui/dialog';
import { noteGames } from './ui/record';
import { createTransport, eventRooms, FALLBACK_AFTER_MS, RELAY_GRACE_MS, type TransportKind } from './net/transport';

/** The host's table is saved this long after a change (and at once when the page is hidden). */
const SAVE_AFTER_MS = 800;
/** A host out of reach of the relay this long, with everyone gone at once, is told it's offline. */
const OFFLINE_AFTER_MS = 3000;
/** Without our relay (which mends its own connection), a guest that has lost the host for this long rebuilds it from scratch. */
const REJOIN_AFTER_MS = 8000;
/** A host gone this long can be taken over by a player (the relay itself waits 20s). */
export const TAKEOVER_OFFER_MS = 25_000;
/** Taking over keeps asking this long (the answer lost on a bad connection, the relay still waiting to be sure the host has gone). */
const TAKEOVER_TRY_MS = 60_000;
const TAKEOVER_AGAIN_MS = 2500;

/** What holds the key to a table's backups (see App.keeper). */
type KeyKeeper = Pick<RelayTransport, 'release' | 'takeover'> & { deposit(key: string, token: string): unknown; check?(): void };

export type Route =
  | { name: 'home'; code?: string }
  | { name: 'room'; code: string }
  /** A table screen, or (a tournament's six-letter code) the tournament's board. */
  | { name: 'display'; code: string }
  /** A phone in a tournament: signing up, or waiting between tables. */
  | { name: 'event'; code: string }
  /** The device directing a tournament. */
  | { name: 'direct'; code: string }
  /** A device standing by to direct a tournament (`token`: from the director's standby link). */
  | { name: 'standby'; code: string; token: string }
  /** A TV waiting to be paired with a table (`/tv`, or a Chromecast at `/?cast=1`). */
  | { name: 'tv' };

/** The lobby buttons (see App.controls). */
export interface TableControls {
  setGame(id: string): void;
  setOption(id: string, value: number | boolean): void;
  addBot(): void;
  setPlaying(id: string, on: boolean): void;
  moveSeat(id: string, dir: -1 | 1): void;
  removeSeat(id: string): void;
  start(): void;
  endGame(): void;
  setLook(look: { back: string; cloth: string }): void;
  setTakeBacks(on: boolean): void;
}

const store = {
  get(k: string) {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set(k: string, v: string | null) {
    try {
      if (v == null) localStorage.removeItem(k);
      else localStorage.setItem(k, v);
    } catch {
      /* private mode */
    }
  },
};

/** Per-tab secret that claims a table code on the relay while this tab hosts it (kept across reloads). */
function hostKey(fresh = false): string {
  try {
    let key = fresh ? null : sessionStorage.getItem('cards.hostKey');
    if (!key) {
      key = crypto.randomUUID();
      sessionStorage.setItem('cards.hostKey', key);
    }
    return key;
  } catch {
    return crypto.randomUUID();
  }
}

/**
 * Per-tab secret that holds our seat at a table (the client id is public; this is only ever sent
 * to the host). Lives exactly as long as the client id.
 */
function seatKey(): string {
  try {
    let key = sessionStorage.getItem('cards.seatKey');
    if (!key) {
      key = newBackupKey();
      sessionStorage.setItem('cards.seatKey', key);
    }
    return key;
  } catch {
    return fallbackKey;
  }
}
const fallbackKey = newBackupKey();

/** Take on a client id and seat key for this tab (one an earlier tab or session held). */
function useIdentity(cid: string, key?: string, host?: string) {
  try {
    sessionStorage.setItem('cards.cid', cid);
    if (key) sessionStorage.setItem('cards.seatKey', key);
    if (host) sessionStorage.setItem('cards.hostKey', host);
  } catch {
    /* private mode */
  }
}

/**
 * While a tab uses a client id it holds a lock named after it, so another tab can tell the id is
 * taken (see inUse). Browsers without Web Locks skip this.
 */
let tabLock = 0;
let releaseTab: (() => void) | null = null;
function holdIdentity(cid: string) {
  const mine = ++tabLock;
  releaseTab?.();
  releaseTab = null;
  try {
    // (a request that's granted after we've moved on to another id lets go at once)
    void navigator.locks?.request(`cards.tab.${cid}`, () => (tabLock === mine ? new Promise<void>((r) => (releaseTab = r)) : undefined));
  } catch {
    /* no Web Locks */
  }
}
async function inUse(cid: string): Promise<boolean> {
  try {
    return !!(await navigator.locks?.query())?.held?.some((l) => l.name === `cards.tab.${cid}`);
  } catch {
    return false;
  }
}

/**
 * The seat this device last held at each table (code → client id and seat key), so closing the tab
 * (or the whole browser) doesn't cost you your seat: open the table again and you sit back down.
 */
interface HeldSeat {
  cid: string;
  key: string;
  at: number;
  /** We were really at this table (not just a code that was typed). */
  sat?: true;
  /** A tournament's table: its phone finds its way back through the director. */
  event?: true;
}
/** The home screen offers the way back to a table this long after we were last there. */
const WAY_BACK_MS = 3 * 3600_000;
const HELD_FOR_MS = 12 * 3600_000;
function heldSeats(): Record<string, HeldSeat> {
  try {
    const all = JSON.parse(store.get('cards.seats') ?? '{}') as Record<string, HeldSeat>;
    return Object.fromEntries(
      Object.entries(all).filter(([, s]) => s && typeof s.cid === 'string' && typeof s.key === 'string' && Date.now() - s.at < HELD_FOR_MS),
    );
  } catch {
    return {};
  }
}
function rememberSeat(code: string, cid: string, key: string, more: Pick<HeldSeat, 'sat' | 'event'> = {}) {
  const all = heldSeats();
  all[code] = { ...(all[code]?.cid === cid ? all[code] : {}), ...more, cid, key, at: Date.now() };
  // (the latest few tables are plenty)
  const keep = Object.entries(all)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, 8);
  store.set('cards.seats', JSON.stringify(Object.fromEntries(keep)));
}

/** The table's gone (closed, or we were taken off it): no seat to go back to. */
function forgetSeat(code: string | null) {
  const all = heldSeats();
  if (!code || !all[code]) return;
  delete all[code];
  store.set('cards.seats', JSON.stringify(all));
}

/** The table this tab is opening (until it's saved), so reloading a page that couldn't finish opens it again. */
const opening = {
  get(): string | null {
    try {
      return sessionStorage.getItem('cards.opening');
    } catch {
      return null;
    }
  },
  set(code: string | null) {
    try {
      if (code) sessionStorage.setItem('cards.opening', code);
      else sessionStorage.removeItem('cards.opening');
    } catch {
      /* private mode */
    }
  },
};

/** Per-tab client id: survives a reload (so you keep your seat) but differs between tabs. */
function clientId(): string {
  try {
    let id = sessionStorage.getItem('cards.cid');
    if (!id) {
      id = crypto.randomUUID();
      sessionStorage.setItem('cards.cid', id);
    }
    return id;
  } catch {
    return crypto.randomUUID();
  }
}

/**
 * The link friends are sent: the code rides in the query (`?join=CODE`), which survives being
 * pasted into any app; some drop everything after a `#`. Other query flags (`net=…`) are kept.
 */
export function inviteUrl(code: string): string {
  const q = new URLSearchParams(location.search);
  q.delete('join');
  q.set('join', code);
  return `${location.origin}${location.pathname}?${q}`;
}

/** Arrived by an invite (`?join=CODE`): turn it into the join route, so the code doesn't linger in the address. */
function takeInvite() {
  const q = new URLSearchParams(location.search);
  const code = q.get('join');
  if (!code) return;
  q.delete('join');
  const rest = q.toString();
  history.replaceState(null, '', `${location.pathname}${rest ? `?${rest}` : ''}#/join/${code}`);
}

export function parseHash(hash = location.hash): Route {
  // (anything after a `?` in the hash is a setting someone added to the address, not the route)
  const [, kind, code, token] = hash.replace(/\?.*$/, '').replace(/^#\/?/, '/').split('/');
  if (kind === 'room' && code) return { name: 'room', code: code.toUpperCase() };
  if (kind === 'display' && code) return { name: 'display', code: code.toUpperCase() };
  if (kind === 'event' && code) return { name: 'event', code: code.toUpperCase() };
  if (kind === 'direct' && code) return { name: 'direct', code: code.toUpperCase() };
  if (kind === 'standby' && code && token) return { name: 'standby', code: code.toUpperCase(), token };
  if (kind === 'join' && code) return { name: 'home', code: code.toUpperCase() };
  if (kind === 'tv' || /\/tv\/?$/.test(location.pathname) || new URLSearchParams(location.search).has('cast')) return { name: 'tv' };
  return { name: 'home' };
}

/** Development builds: a table dealt from a fixed seed and/or held still (see Host's options). */
function devTable(still = false): { seed?: number; still?: boolean } {
  if (!import.meta.env.DEV) return {};
  const q = new URLSearchParams(location.search);
  const seed = Number(q.get('seed'));
  return { seed: q.has('seed') && Number.isFinite(seed) ? seed : undefined, still: still || q.has('still') };
}

/** A debug snapshot: the table as it stood on one device (see App.debugSnapshot). */
export interface DebugSnapshot {
  kind: 'lamplight-snapshot';
  at: string;
  /** The screen it was on, and what the table's sizes were worked out from (see TableSizing.debug). */
  screen: { w: number; h: number; dpr: number };
  sizes: unknown;
  /** The host's whole table (seat keys left out), or, from a player's phone, just what they saw. */
  snap?: HostSnapshot;
  view?: View | null;
}

function loadAvatar(): Avatar {
  try {
    const saved = cleanAvatar(JSON.parse(store.get('cards.avatar') ?? 'null'));
    if (saved) return saved;
  } catch {
    /* ignore */
  }
  const pick = <T>(a: T[]) => a[Math.floor(Math.random() * a.length)];
  return { emoji: pick(AVATAR_EMOJI), color: pick(AVATAR_COLORS) };
}

interface SavedHost {
  code: string;
  /** Tab that hosts it; other tabs on this device join as normal players. */
  cid: string;
  /** That tab's seat key (to sit back down as a player if someone took over meanwhile). */
  key?: string;
  /** Its claim on the code at the relay: a new tab resuming the table brings the same claim. */
  hostKey?: string;
  snap: HostSnapshot;
  at: number;
  /** The key its backups are sealed with and the token that goes with them: kept over a reload, so the ones players hold stay good. */
  escrow?: { key: string; token: string };
  /** Taken over from a host that had gone, and not hosted here yet (its seats are still as that host left them). */
  takeover?: true;
}

class App {
  /** Where the host's bots think: a background worker, started on first use and kept. */
  private get brain(): Brain {
    return (this._brain ??= workerBrain());
  }
  private _brain: Brain | null = null;
  route = $state<Route>((takeInvite(), parseHash()));
  name = $state(store.get('cards.name') ?? '');
  avatar = $state.raw<Avatar>(loadAvatar());
  view = $state.raw<View | null>(null);
  /** A view that came in this frame after one already shown: it's shown next frame (see showView). */
  private pendingView: View | null = null;
  private viewFrame = 0;

  /**
   * One view a frame on screen, at a player's device. Each one shown is a whole update of the table:
   * its cards measured and eased to their new places, what else moved slid there. Views that come
   * from the host faster than the screen is drawn (a tournament's table played on quickly, catching
   * up after a reconnect) show only the latest: on a slow phone, every one of hundreds took seconds,
   * and it heard nothing else meanwhile. The first goes at once, so a move is never late; a hidden
   * page, where frames don't come, takes each. (The host's own screen shows every view it makes.)
   */
  private showView(v: View) {
    if (this.viewFrame && !document.hidden) {
      this.pendingView = v;
      return;
    }
    this.view = v;
    if (typeof requestAnimationFrame !== 'function' || document.hidden) return;
    this.viewFrame = requestAnimationFrame(() => {
      this.viewFrame = 0;
      const next = this.pendingView;
      this.pendingView = null;
      if (next) this.showView(next);
    });
  }
  isHost = $state(false);
  /** This device is opening its own table (its screen says so, not "Finding table"). */
  starting = $state(false);
  /** …and couldn't (its code didn't download, say). */
  openFailed = $state(false);
  /** Asking whether to hand the table on or close it (see leaveTable). */
  leaving = $state(false);
  /** The code last typed on the home screen: still there if the table wasn't found. */
  typedCode = '';
  connected = $state(false);
  toast = $state<{ text: string; id: number } | null>(null);
  /** Host → player round-trip times by seat (ms; host 0, bots/unknown null). */
  pings = $state.raw<(number | null)[]>([]);
  /** The latest reaction at the table: who (lobby seat id), which (REACTIONS index), and when. */
  reaction = $state.raw<{ id: string; e: number; at: number } | null>(null);
  /** Relay networks in use and how many of their relays are reachable. */
  netStatus = $state.raw<NetworkStatus | null>(null);
  /** With a table screen connected, show just your hand and private info on this phone. */
  handMode = $state(store.get('cards.handMode') !== 'off');
  /** When this device started trying to join the current table (for the "Finding table" screen). */
  joinStarted = $state(0);
  cid = clientId();
  /**
   * Tournaments on this device (see event.svelte.ts): loaded the first time one is needed (a
   * tournament's route, or a move or table from one), so a game night's phones never fetch them.
   */
  events = $state.raw<Events | null>(null);
  private eventsLoading: Promise<Events> | null = null;
  loadEvents(): Promise<Events> {
    return (this.eventsLoading ??= import('./event.svelte').then(({ Events }) => {
      const events = new Events({
        get cid() {
          return app.cid;
        },
        get name() {
          return app.name;
        },
        get avatar() {
          return app.avatar;
        },
        get net() {
          return app.net;
        },
        go: (hash) => this.go(hash),
        say: (text) => this.say(text),
        becomeId: (cid) => this.becomeId(cid),
        inUse,
        sit: (m, key) => this.sit(m, key),
        passTableOn: () => this.passTableOn(),
        brain: () => this.brain,
        still: !!devTable().still,
        seed: devTable().seed,
      });
      this.events = events;
      return events;
    }));
  }
  readonly net: TransportKind = (['local', 'relay', 'public'] as const).find((k) => k === new URLSearchParams(location.search).get('net')) ?? 'p2p';

  host: Host | null = null;
  private client: Client | null = null;
  private currentCode: string | null = null;
  private transport: MultiTransport | null = null;
  private addNext: (() => Promise<boolean>) | null = null;
  private addAll: (() => Promise<void>) | null = null;
  private watch: ReturnType<typeof setInterval> | null = null;
  private lostSince = 0;
  /** The host has been gone a while and we hold a backup: offer to take over the table. */
  canTakeOver = $state(false);
  /** When we lost the host (kept through reconnect attempts, unlike lostSince). */
  private hostGoneSince = 0;
  takingOver = $state(false);
  /** The host has been gone a while (or: it's our own connection that's down). */
  hostGone = $state(false);
  offline = $state(false);
  /** A move we made hasn't reached the host yet. */
  sending = $state(false);
  /** Our claim on the table while taking it over: the same however many times we have to ask. */
  private takeoverKey: { code: string; key: string } | null = null;
  /** Backups of this table that players hold were sealed with these (see SavedHost.escrow). */
  private escrow: { key: string; token: string } | null = null;

  constructor() {
    addEventListener('hashchange', () => {
      const ours = this.going === location.hash;
      this.going = null;
      const to = parseHash();
      if (!ours && this.staysPut(to)) return;
      this.leaving = false;
      this.route = to;
      void this.sync();
    });
    holdIdentity(this.cid);
    // (a page going away writes the table, or the tournament it directs, first: see saveSoon)
    const save = () => {
      this.saveNow();
      this.events?.saveIfDue();
    };
    addEventListener('pagehide', save);
    document.addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && save());
    // a phone waking up says hello straight away instead of waiting for the next retry
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') this.client?.nudge();
    });
  }

  setHandMode(on: boolean) {
    this.handMode = on;
    store.set('cards.handMode', on ? null : 'off');
  }

  setName(n: string) {
    this.setProfile(n, this.avatar);
  }

  /** Save name/avatar locally and tell the table, if we're at one. */
  setProfile(name: string, avatar: Avatar) {
    this.name = name.slice(0, 20);
    avatar = { emoji: avatar.emoji, color: avatar.color };
    this.avatar = avatar;
    store.set('cards.name', this.name);
    store.set('cards.avatar', JSON.stringify(avatar));
    this.host?.updateSelf(this.name || 'Host', avatar);
    this.client?.updateProfile(this.name || 'Player', avatar);
  }

  /** Games this device hosted most recently (newest first), for the picker. */
  get recentGames(): string[] {
    try {
      const list = JSON.parse(store.get('cards.recent') ?? '[]');
      return Array.isArray(list) ? list.filter((x) => typeof x === 'string') : [];
    } catch {
      return [];
    }
  }
  noteGame(id: string) {
    store.set('cards.recent', JSON.stringify([id, ...this.recentGames.filter((x) => x !== id)].slice(0, 4)));
  }

  get savedHost(): SavedHost | null {
    const raw = store.get('cards.host');
    if (!raw) return null;
    try {
      const saved = JSON.parse(raw) as SavedHost;
      // forget tables idle for more than 12 hours
      return Date.now() - saved.at < 12 * 3600_000 ? saved : null;
    } catch {
      return null;
    }
  }

  go(hash: string) {
    this.going = `#${hash}`;
    if (location.hash === this.going) this.going = null;
    location.hash = hash;
  }
  /** Where `go` is taking us (null: the address changed some other way, as the browser's Back does). */
  private going: string | null = null;

  /**
   * The browser's Back at a table (a swipe from the edge of the screen, easily done by accident).
   * It closes whatever sheet is open; and a host with people at the table is asked first, as
   * leaving closes it. True: we stay, with the address put back.
   */
  private staysPut(to: Route): boolean {
    const at = this.route;
    if (at.name !== 'room' || !this.view) return false;
    // (somewhere else asked for: another table's code or invite, a TV's screen. This table's own
    // invite isn't: it's where Back leads for everyone who came by it)
    if (to.name === 'tv' || to.name === 'display' || ('code' in to && to.code && to.code !== at.code && to.name !== 'event')) return false;
    if (!closeTopDialog()) {
      if (!this.hasGuests) return false;
      this.leaving = true;
    }
    history.pushState(null, '', `#/room/${at.code}`);
    return true;
  }

  /** Leave the table: at once, or, hosting others, asking first who carries it on. */
  leaveTable() {
    if (this.hasGuests) this.leaving = true;
    else this.quit();
  }

  /** The table this device was last at, to go back to from the home screen (null: none, or it's closed). */
  get wayBack(): string | null {
    const last = Object.entries(heldSeats())
      .filter(([, s]) => s.sat && !s.event && Date.now() - s.at < WAY_BACK_MS)
      .sort((a, b) => b[1].at - a[1].at)[0];
    // (hosted from here: that's "Resume your table")
    const saved = this.savedHost;
    return last && !(saved?.code === last[0] && saved.cid === last[1].cid) ? last[0] : null;
  }

  /** Bring connections in line with the current route. */
  async sync() {
    const r = this.route;
    // (a tournament: its screens and phones talk to its director, not to a table)
    const event = r.name === 'event' || r.name === 'direct' || r.name === 'standby' || (r.name === 'display' && isEventCode(r.code));
    // (a tournament's phone keeps its link to the director at its tables: see keepEventLink)
    if (r.name !== 'event' && r.name !== 'room') this.events?.closePhone();
    if (r.name !== 'standby') this.events?.closeStandby();
    if (!(r.name === 'display' && event)) this.events?.closeScreen();
    if (r.name === 'home' || r.name === 'tv' || event) {
      this.leave(false);
      opening.set(null);
    }
    if (r.name === 'event') return (await this.loadEvents()).openPhone(r.code);
    if (r.name === 'standby') return (await this.loadEvents()).openStandby(r.code, r.token);
    if (r.name === 'direct') {
      if (!(await (await this.loadEvents()).openDirector(r.code))) this.say('That tournament isn’t on this device');
      return;
    }
    if (event) return (await this.loadEvents()).openScreen(r.code);
    if (r.name === 'home' || r.name === 'tv') return;
    if (this.currentCode === r.code) return;
    this.leave(false);
    this.currentCode = r.code;
    const saved = this.savedHost;
    const resume = saved?.code === r.code ? saved.snap : undefined;
    // (a table this tab was opening when it was reloaded, before there was anything to save)
    if (r.name === 'room' && (this.pendingHostCode === r.code || (!resume && opening.get() === r.code))) {
      this.pendingHostCode = null;
      await this.startHost(r.code, resume, resume && saved?.takeover ? { takeover: true } : { resuming: !!resume });
    } else if (r.name === 'room' && resume && saved?.cid === this.cid)
      await this.startHost(r.code, resume, saved.takeover ? { takeover: true } : { resuming: true });
    else await this.startClient(r.code, r.name === 'display');
  }

  /** Code of a room this device just created (so sync() hosts it rather than joining). */
  private pendingHostCode: string | null = null;
  /** Hosting a table split off from another: tonight's tally so far, and where it came from. */
  private pendingSplit: { code: string; night?: Night; parent?: string; game?: { id: string; options: Record<string, number | boolean> } } | null = null;
  /** Heading back to the table we split off from (`to`), with the games we played meanwhile. */
  private returning: { to: string; from: string; night: Night } | null = null;

  /**
   * The host split the table (or our split-off table is heading back): go to the other table, as
   * its host if we were picked to host it.
   */
  private moveTable(m: {
    code: string;
    host?: boolean;
    night?: Night;
    parent?: string;
    back?: boolean;
    game?: { id: string; options: Record<string, number | boolean> };
    ev?: SignedMove;
  }) {
    // (a tournament's move, passed on by this table's host: checked with our secret before we go)
    if (m.ev) return void this.loadEvents().then((e) => e.follow(m.ev!));
    const from = this.currentCode;
    if (!from || m.code === from) return;
    if (m.back && m.night) this.returning = { to: m.code, from, night: m.night };
    if (m.host) {
      this.forgetSaved();
      this.pendingHostCode = m.code;
      this.pendingSplit = { code: m.code, night: m.night, parent: m.parent, game: m.game };
      this.say(`You're hosting a new table, ${m.code} — your group is on its way`);
    } else this.say(m.back ? `Back to table ${m.code}` : `Moving to table ${m.code}`);
    this.go(`/room/${m.code}`);
  }

  /** Our split-off table heads back to the table it came from (host only): everyone, us included. */
  goBack() {
    const parent = this.view?.lobby.parent;
    const from = this.currentCode;
    if (!this.host || !parent || !from) return;
    this.host.goBack();
    this.goingBack = true;
    this.returning = { to: parent, from, night: this.view?.lobby.night ?? { games: [] } };
    this.forgetSaved();
    // (a moment for the message to reach everyone before this table closes)
    setTimeout(() => this.go(`/room/${parent}`), 400);
  }

  private goingBack = false;

  /** The card back and cloth this device last chose as host: new tables start with them. */
  get savedLook(): { back: string; cloth: string } | null {
    try {
      const l = JSON.parse(store.get('cards.look') ?? 'null');
      return l && typeof l.back === 'string' && typeof l.cloth === 'string' ? l : null;
    } catch {
      return null;
    }
  }
  setLook(look: { back: string; cloth: string }) {
    store.set('cards.look', JSON.stringify(look));
    this.host?.setLook(look);
  }

  /** This device hosts as the table screen (a laptop or tablet in the middle) rather than as a player. */
  get hostScreen(): boolean {
    return this.isHost && !!this.view?.lobby.seats.find((s) => s.host)?.screen;
  }
  /** The host plays, or this device is the table screen (remembered for the next table it hosts). */
  setScreen(on: boolean) {
    store.set('cards.hostScreen', on ? '1' : null);
    this.host?.setScreen(on);
  }

  /**
   * A tournament's move: to a table, to host it (opened for the tournament, its seating on its way
   * from the director) or to sit at it, holding the seat's key (see Events.follow).
   */
  private sit(m: SignedMove, key: string) {
    if (m.host) {
      this.pendingEventTable = { room: m.room, info: { code: m.event, name: '', round: m.round, table: m.table } };
      this.pendingHostCode = m.room;
      this.forgetSaved();
    } else rememberSeat(m.room, this.cid, key);
    this.go(`/room/${m.room}`);
  }
  /** A table this device is about to host for a tournament (see sit). */
  private pendingEventTable: { room: string; info: LobbyEvent } | null = null;

  /** Split the table (host only): these people go to a new table that `newHost` hosts. */
  split(ids: string[], newHost: string) {
    const code = this.host?.split(ids, newHost);
    if (code) this.say(`${ids.length} ${ids.length === 1 ? 'player is' : 'players are'} off to table ${code}`);
  }

  /** A loaded debug snapshot is held still (see loadSnapshot). */
  private debugStill = false;

  /**
   * Development builds: the table as it stands here, for a bug report or to put back on screen
   * with loadSnapshot. The host's is the whole table (everyone's cards: never in a real build);
   * a player's phone has only what they see.
   */
  debugSnapshot(): string {
    const h = this.host;
    const snap: DebugSnapshot = {
      kind: 'lamplight-snapshot',
      at: new Date().toISOString(),
      screen: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio },
      sizes: (window as unknown as { __sizes?: unknown }).__sizes ?? null,
      ...(h ? { snap: structuredClone({ lobby: h.lobby, state: h.state, keys: {} }) } : { view: this.view }),
    };
    return JSON.stringify(snap);
  }

  /**
   * Development builds: host the table a debug snapshot holds, held still (no bots, nothing moves
   * by itself), at a fresh code, in the seat of whoever hosted it. Null when it worked, else why not.
   */
  loadSnapshot(text: string): string | null {
    let d: DebugSnapshot;
    try {
      d = JSON.parse(text) as DebugSnapshot;
    } catch {
      return 'That isn’t a snapshot';
    }
    if (d?.kind !== 'lamplight-snapshot') return 'That isn’t a snapshot';
    if (!d.snap?.lobby || !Array.isArray(d.snap.lobby.seats)) return 'That snapshot was taken on a player’s phone: only the host’s has the whole table';
    const code = makeRoomCode();
    this.debugStill = true;
    store.set('cards.host', JSON.stringify({ code, cid: this.cid, key: seatKey(), hostKey: hostKey(), snap: d.snap, at: Date.now() } satisfies SavedHost));
    this.resumeRoom(code);
    return null;
  }

  createRoom() {
    this.forgetSaved();
    const code = makeRoomCode();
    this.pendingHostCode = code;
    opening.set(code);
    this.go(`/room/${code}`);
  }

  /**
   * The relay says someone else is already hosting this code (rare: 3.2 million codes). Move our
   * table, as it stands, to a fresh code; anyone who joined with the old one will need the new one.
   */
  private codeTaken(code: string) {
    if (this.currentCode !== code || !this.isHost) return;
    // (the table as it stands now, written at once: it moves to the new code)
    this.saveNow();
    const saved = this.savedHost;
    const next = makeRoomCode();
    if (saved?.code === code) store.set('cards.host', JSON.stringify({ ...saved, code: next, at: Date.now() } satisfies SavedHost));
    else this.forgetSaved();
    this.say('That table code was already in use — here’s a new one');
    this.pendingHostCode = next;
    this.go(`/room/${next}`);
  }

  /** Re-open the table this device was hosting (e.g. after the browser was closed). */
  resumeRoom(code: string) {
    this.pendingHostCode = code;
    this.go(`/room/${code}`);
  }

  private async startHost(code: string, restore?: HostSnapshot, how: { resuming?: boolean; takeover?: boolean } = {}) {
    this.starting = true;
    this.openFailed = false;
    try {
      await this.openHost(code, restore, how);
    } catch (e) {
      console.warn('Couldn’t open the table', e);
    } finally {
      if (this.currentCode === code) {
        this.starting = false;
        this.openFailed = !this.host;
      }
    }
  }

  private async openHost(code: string, restore?: HostSnapshot, how: { resuming?: boolean; takeover?: boolean } = {}) {
    const saved = this.savedHost;
    // resuming in a new tab (the browser was closed): host as the tab that saved the table did, with
    // its seat and its claim on the code (a new claim would be told the code is taken)
    if (how.resuming && saved?.code === code && saved.cid !== this.cid && !(await inUse(saved.cid))) this.becomeId(saved.cid, saved.key, saved.hostKey);
    if (this.currentCode !== code) return;
    // a table we were hosting that someone else now hosts (they took over while we were gone): join
    // it. (A brand-new table whose code turns out to be in use moves to a new code instead.)
    const kept = saved?.code === code ? saved.escrow : undefined;
    this.escrow = kept ?? null;
    const seatId = saved?.cid;
    const seatKeyThen = saved?.key;
    const onTaken = () =>
      how.resuming || how.takeover || this.host?.state || (this.host?.lobby.seats.length ?? 1) > 1
        ? this.tableMoved(code, seatId ?? this.cid, seatKeyThen ?? seatKey())
        : this.codeTaken(code);
    // (the table opens without waiting for the connection to everyone else: it's attached below,
    // when it's ready, so a slow network never holds up the host's own screen)
    const joining = createTransport(this.net, code, 'host', { key: hostKey(), onTaken, onMoved: () => this.openElsewhere(code) }).catch((e) => {
      console.warn('Network unavailable, hosting offline', e);
      return null;
    });
    // a game in progress needs its rules before the table can reopen
    // (the route may change while we wait: leave the connection once it comes)
    const gone = () => void joining.then((j) => j?.transport.leave());
    if (restore?.state) {
      try {
        await loadRules(restore.state.game);
      } catch {
        return gone();
      }
      if (this.currentCode !== code) return gone();
    }
    // (the host's code loads when a table is first hosted: the home screen doesn't need it)
    const [{ Host }, rooms] = await Promise.all([import('./net/host'), eventRooms(this.net)]);
    if (this.currentCode !== code) return gone();
    const split = this.pendingSplit?.code === code ? this.pendingSplit : null;
    this.pendingSplit = null;
    const host = new Host(null, code, { cid: this.cid, name: this.name || 'Host', avatar: this.avatar, key: seatKey() }, restore, {
      brain: this.brain,
      takeover: how.takeover,
      night: split?.night,
      parent: split?.parent,
      game: split?.game,
      // (duplicate bridge in a room: the other table, playing the same boards, is hosted here too, in
      // a room of its own when people play there; its bots think in a worker of their own)
      twin: { open: (c) => rooms(c, hostKey()), brain: () => workerBrain() },
      // (compared with the solver: each board's par, worked out in a worker: DDS stays out of the page)
      par: workerSolver(),
      // (development builds: `?seed=7` deals the same cards every time, `&still` keeps the bots
      // and the table from moving, to put a moment on screen exactly)
      ...devTable(this.debugStill),
    });
    host.onPings = (p) => (this.pings = p);
    host.onReact = (id, e) => (this.reaction = { id, e, at: Date.now() });
    host.onLocalError = (m) => this.say(m);
    // clone so the UI gets fresh objects, exactly like a remote client would
    host.onLocalView = (v) => {
      this.view = structuredClone(v);
      this.noteRecord(v);
    };
    // (saved a moment after each change, not on every one: the whole game is a lot to write; and at
    // once when the page is hidden or closed)
    host.onPersist = (snap) =>
      this.saveSoon(host, () =>
        store.set(
          'cards.host',
          JSON.stringify({
            code,
            cid: this.cid,
            key: seatKey(),
            hostKey: hostKey(),
            snap,
            at: Date.now(),
            ...(this.escrow ? { escrow: this.escrow } : {}),
          } satisfies SavedHost),
        ),
      );
    this.host = host;
    // (development builds: browser tests drive this seat with a bot's moves)
    if (import.meta.env.DEV)
      Object.assign(window, {
        __botMove: () => {
          const a = this.host?.botMoveFor(this.cid) ?? null;
          if (a) this.act(a);
          return a;
        },
        __phase: () => this.host?.state?.phase ?? null,
        // (a tournament's table: which round it is)
        __round: () => this.host?.lobby.event?.round ?? null,
        // (`n` steps of the game at once, the same every time: see Host.step; how many were taken)
        __advance: (n: number) => {
          let i = 0;
          while (i < n && this.host?.step()) i++;
          return i;
        },
      });
    this.isHost = true;
    this.connected = true;
    // a tournament's table: opened for it (its seating on its way), or carrying on after a reload or a takeover
    const ev = this.pendingEventTable?.room === code ? this.pendingEventTable : null;
    this.pendingEventTable = null;
    if (ev) host.expectTable(ev.info);
    const info = ev?.info ?? restore?.event?.table.info;
    if (info) void this.loadEvents().then((e) => e.linkTable(host, info));
    if (restore) host.resume();
    else {
      const look = this.savedLook;
      if (look) host.lobby.look = look;
      // (a laptop that was the table screen last time is the table screen again)
      if (store.get('cards.hostScreen') && !split && !ev) host.setScreen(true);
      else host.broadcast();
    }
    // the connection to everyone else, whenever it's ready
    const joined = await joining;
    if (this.currentCode !== code || this.host !== host) return joined?.transport.leave();
    this.transport = joined?.transport ?? null;
    this.addAll = joined?.addAll ?? null;
    if (this.transport) {
      // host handoff: players (and a tournament's director) get sealed backups; the relay keeps the
      // key. (Testing in one browser, a tournament's table leaves it with the stand-in for the
      // relay, so its director can take it over: see LocalTransport.deposit)
      const relay = this.keeper;
      // (after a reload, the same key: the backups players hold already can still be opened)
      const mine = relay ? (kept && !how.takeover ? kept : { key: newBackupKey(), token: newBackupKey() }) : null;
      this.escrow = mine;
      let onFirst: (() => void) | undefined;
      if (relay && mine) {
        // just taken over: players hold the last host's backups until ours reach them, so its key
        // stays with the relay till then (were we to drop out too, one of them could still carry on)
        if (how.takeover && kept) {
          void relay.deposit(kept.key, kept.token);
          onFirst = () => void relay.deposit(mine.key, mine.token);
        } else void relay.deposit(mine.key, mine.token);
      }
      host.attach(this.transport, { backupKey: mine?.key, takeoverToken: mine?.token, onFirst });
      host.broadcast();
    }
    this.startWatching();
  }

  private async startClient(code: string, display: boolean) {
    this.isHost = false;
    this.connected = false;
    this.joinStarted = Date.now();
    this.lostSince = 0;
    // (the key that holds our seat: this tab's own, or a tournament's for this table: see sit)
    let key = seatKey();
    if (!display) {
      // back at a table after closing the tab: sit down in the seat this device held there
      const held = heldSeats()[code];
      if (held && held.cid !== this.cid && !(await inUse(held.cid))) this.becomeId(held.cid, held.key);
      if (this.currentCode !== code) return;
      if (held?.cid === this.cid) key = held.key;
      rememberSeat(code, this.cid, key);
    }
    let seen = false;
    const joined = await createTransport(this.net, code, 'guest');
    // the route may have changed while we were connecting
    if (this.currentCode !== code) return joined.transport.leave();
    this.transport = joined.transport;
    this.addNext = joined.addNext;
    const client = new Client(joined.transport, this.cid, this.name || 'Player', this.avatar, display, key);
    client.onView = (v) => {
      this.showView(v);
      this.noteRecord(v);
      if (seen) return;
      seen = true;
      this.typedCode = '';
      if (!display && v.lobby.seats.some((s) => s.id === this.cid)) rememberSeat(code, this.cid, key, { sat: true, ...(v.lobby.event ? { event: true } : {}) });
    };
    client.onError = (m) => this.say(m);
    client.onPings = (p) => (this.pings = p);
    client.onReact = (id, e) => (this.reaction = { id, e, at: Date.now() });
    // (an answer that comes after the replay was closed is ignored)
    client.onFrame = (f) => {
      if (this.replay !== null || this.replayAsked) this.replay = f;
      this.replayAsked = false;
    };
    client.onConnection = (c) => {
      this.connected = c;
      this.lostSince = c ? 0 : Date.now();
      if (c) {
        this.canTakeOver = this.hostGone = false;
        this.hostGoneSince = 0;
        this.takeoverKey = null;
      } else this.hostGoneSince ||= Date.now();
    };
    client.onBackup = (b) => {
      store.set('cards.backup', JSON.stringify({ code, ...b }));
      void this.readyToHost();
    };
    client.onSending = (s) => (this.sending = s);
    client.onRemoved = () => {
      if (this.client !== client) return;
      this.say('The host took you off the table');
      forgetSeat(code);
      this.go('/');
    };
    client.onLeaving = (to) => {
      if (this.client !== client) return;
      if (to === this.cid) {
        this.say('The host is leaving — your phone is taking over');
        void this.takeOver(true);
      } else if (to) this.say(`The host is leaving — ${this.view?.lobby.seats.find((s) => s.id === to)?.name ?? 'someone else'} is taking over`);
      else {
        this.say('The host closed the table');
        forgetSeat(code);
        this.go('/');
      }
    };
    client.onMove = (m) => this.moveTable(m);
    if (this.returning?.to === code) client.returning = this.returning;
    this.client = client;
    this.startWatching();
  }

  /**
   * Every couple of seconds: refresh the network status; if the host can't reach our relay, open
   * the backup networks; while a guest can't reach the host, try the backups one by one; and if a
   * host we had is gone for a while, rebuild the connection.
   */
  /**
   * At a tournament's table: the phone's quiet link to the director, where its next move comes
   * (opened again after a reload). At any other table: none.
   */
  private keepEventLink() {
    const ev = this.host?.lobby.event ?? this.view?.lobby.event;
    if (ev) void this.loadEvents().then((e) => e.openPhone(ev.code, true));
    else if (this.events?.phoneCode && (this.host || this.view)) this.events.closePhone();
  }

  private startWatching() {
    if (this.watch) clearInterval(this.watch);
    let lastFallback = Date.now();
    let relayDownSince = 0;
    this.watch = setInterval(() => {
      this.netStatus = this.transport?.status() ?? null;
      this.keepEventLink();
      if (this.host) {
        const relay = this.netStatus?.networks.find((n) => n.kind === 'relay');
        if (!relay || relay.up) relayDownSince = 0;
        else relayDownSince ||= Date.now();
        // (our own connection down, not everyone else's: they're all gone at once, and we can't reach the relay)
        const others = this.view?.lobby.seats.filter((s) => !s.bot && !s.host && !s.screen) ?? [];
        this.offline = !!relayDownSince && Date.now() - relayDownSince > OFFLINE_AFTER_MS && others.length > 0 && !others.some((s) => s.connected);
        if (this.addAll && relayDownSince && Date.now() - relayDownSince > RELAY_GRACE_MS) {
          void this.addAll();
          this.addAll = null; // once opened, the backups stay up for the rest of the session
        }
        return;
      }
      const client = this.client;
      const relay = this.netStatus?.networks.find((n) => n.kind === 'relay');
      this.offline = !!relay && !this.netStatus!.networks.some((n) => n.up);
      if (!client || client.connected) return;
      if (Date.now() - lastFallback > FALLBACK_AFTER_MS && this.addNext) {
        lastFallback = Date.now();
        void this.addNext();
      }
      if (this.view && !relay && this.lostSince && Date.now() - this.lostSince > REJOIN_AFTER_MS) void this.rejoin();
      // (our own connection down says nothing about the host: count from when it's back)
      if (this.offline) this.hostGoneSince = Date.now();
      this.hostGone = !!this.view && !!this.hostGoneSince && Date.now() - this.hostGoneSince > TAKEOVER_OFFER_MS;
      // (in the lobby too, and sitting out: whoever has a place at the table)
      this.canTakeOver = this.hostGone && !!this.view?.lobby.seats.some((s) => s.id === this.cid) && !!this.savedBackup(this.currentCode);
    }, 2000);
  }

  /** The latest sealed backup of the table `code` this device holds. */
  private savedBackup(code: string | null): { blob: string; v: number; token?: string } | null {
    try {
      const b = JSON.parse(store.get('cards.backup') ?? 'null');
      return b && b.code === code && typeof b.blob === 'string' ? b : null;
    } catch {
      return null;
    }
  }

  /**
   * We hold a backup, so we may have to host: fetch what hosting needs now, while there's a
   * connection (it's kept on the phone from then on). A takeover on a bad one can't wait for it.
   */
  private async readyToHost(): Promise<boolean> {
    const game = this.view?.state?.game ?? this.view?.lobby.gameId;
    if (!game || this.readyFor === game) return true;
    try {
      await Promise.all([import('./net/host'), loadRules(game)]);
      this.readyFor = game;
      return true;
    } catch {
      return false;
    }
  }
  private readyFor: string | null = null;

  /**
   * The host has gone: take over its table. The relay hands us the key to the backup we hold (and
   * the table's code) once the host has been away a while; we open it and host from there, with
   * everyone keeping their seats. Bots keep playing; the old host can rejoin as a player. Asks
   * until it's answered (or the host is back, or someone else is hosting): on a bad connection
   * the first answer may never arrive, and the relay gives the same one again. `handed`: the host
   * is handing the table to us, and may take a moment to go.
   */
  async takeOver(handed = false) {
    const code = this.currentCode;
    if (!code || this.isHost || this.takingOver) return;
    this.takingOver = true;
    try {
      // everything hosting needs first: once the table is ours there's no going back for it
      if (!(await this.readyToHost())) return this.say('Couldn’t load what hosting needs — check your connection and try again');
      if (this.takeoverKey?.code !== code) this.takeoverKey = { code, key: hostKey(true) };
      const { key: claim } = this.takeoverKey;
      const from = this.client;
      let res: { key?: string; error?: string } = {};
      let backup: ReturnType<App['savedBackup']> = null;
      for (const until = Date.now() + TAKEOVER_TRY_MS; ;) {
        backup = this.savedBackup(code);
        const relay = this.keeper;
        if (!backup || !relay) return this.say('This phone has no backup of the table to carry on from');
        res = await relay.takeover(claim, backup.token);
        if (this.currentCode !== code || this.client !== from) return;
        if (res.key) break;
        if (res.error === 'not-a-player' || res.error === 'bad-request' || Date.now() > until) {
          const why: Record<string, string> = {
            'host-here': 'The host is still there — hang on, reconnecting',
            'not-a-player': 'Only players at this table can take it over',
            offline: 'Couldn’t reach the Lamplight relay — check your connection',
          };
          return this.say(why[res.error ?? ''] ?? 'Couldn’t take over the table');
        }
        if (res.error === 'offline') relay.check?.();
        await new Promise((r) => setTimeout(r, TAKEOVER_AGAIN_MS));
        if (this.currentCode !== code || this.client !== from) return;
        // (the host is back, or someone else is hosting: nothing to take)
        if (this.connected && !handed) return;
      }
      const snap = await openBackup<HostSnapshot>(backup.blob, res.key);
      // (kept at once: should this phone reload now, it carries on taking over from here)
      const escrow = backup.token ? { escrow: { key: res.key, token: backup.token } } : {};
      const saved: SavedHost = { code, cid: this.cid, key: seatKey(), hostKey: claim, snap, at: Date.now(), ...escrow, takeover: true };
      store.set('cards.host', JSON.stringify(saved));
      this.client?.close();
      this.client = null;
      this.transport = null;
      this.canTakeOver = this.hostGone = this.sending = false;
      this.takeoverKey = null;
      store.set('cards.backup', null);
      await this.startHost(code, snap, { takeover: true });
      this.say('You’re hosting the table now');
    } catch (e) {
      console.warn('Takeover failed', e);
      this.say('Couldn’t open the backup of this table');
    } finally {
      this.takingOver = false;
    }
  }

  /**
   * Where a table's backup key is left, and got from to take the table over: our relay. (Testing in
   * one browser, a tournament's table has the stand-in for it: see LocalTransport.deposit.)
   */
  private get keeper(): KeyKeeper | undefined {
    const event = this.host?.lobby.event ?? this.view?.lobby.event;
    return this.transport?.network<RelayTransport>('relay') ?? (event ? this.transport?.network<LocalTransport>('local') : undefined);
  }

  /** Who'd host if we left now (null: nobody could, or we don't host). */
  get heir(): { id: string; name: string } | null {
    return this.host && this.transport?.network('relay') ? this.host.heir : null;
  }

  /** We host, and other people are here (leaving takes a decision: hand the table on, or close it). */
  get hasGuests(): boolean {
    return !!this.host && !this.view?.lobby.event && !!this.view?.lobby.seats.some((s) => !s.bot && !s.host && s.connected);
  }

  /** Host only: leave, and the table carries on at someone else's phone. */
  async handOver() {
    const host = this.host;
    const heir = this.heir;
    if (!host || !heir) return;
    if (!(await this.handTo(host, heir.id))) return this.say(`Couldn’t reach ${heir.name}’s phone — try again`);
    // (their seat's still theirs, at the table that carries on)
    if (this.currentCode) rememberSeat(this.currentCode, this.cid, seatKey(), { sat: true });
    // (a moment for it all to get away before this table closes)
    setTimeout(() => this.host === host && this.go('/'), 400);
  }

  /** The table we host carries on from its state now, at `cid`'s phone (null: a tournament's director's). False: it can't, and we host it still. */
  private async handTo(host: Host, cid: string | null): Promise<boolean> {
    const relay = this.keeper;
    // (the key to this backup, with the relay before they ask for it: see openHost, onFirst)
    if (relay && this.escrow) await relay.deposit(this.escrow.key, this.escrow.token);
    if (!(await host.handOver(cid))) return false;
    relay?.release();
    this.forgetSaved();
    return true;
  }

  /**
   * We're leaving a tournament's table we host (knocked out, say). If its game goes on, it does so
   * at the phone of someone still playing there; with nobody to host it, the director does.
   */
  private async passTableOn() {
    const host = this.host;
    if (!host?.goesOn) return;
    const heir = host.heir;
    try {
      const handed = !!heir && (await this.handTo(host, heir.id));
      if (!handed) await this.handTo(host, null);
      if (this.host !== host) return;
      this.events?.leavingTable(handed);
    } catch (e) {
      // (we go all the same: the director takes the table over once it's been quiet a while)
      console.warn('Couldn’t hand the table on', e);
    }
    // (a moment for it all to get away before this table closes)
    await new Promise((r) => setTimeout(r, 400));
  }

  /** Leave the table on purpose (the host: closing it for everyone, who are told). */
  async quit() {
    const host = this.host;
    // (a tournament's table carries on without this phone)
    if (!host || host.lobby.event) {
      if (host) await this.passTableOn();
      if (this.host !== host) return;
      this.leave();
      return this.go('/');
    }
    host.sayClosed();
    this.forgetSaved();
    setTimeout(() => {
      if (this.host !== host) return;
      this.leave();
      this.go('/');
    }, 200);
  }

  /** The table we host has been opened on another page of this device (a second tab): it's hosted there now, from the same save. */
  private openElsewhere(code: string) {
    if (this.currentCode !== code || !this.isHost) return;
    // (that page saves the table from here on)
    if (this.host) this.host.onPersist = () => {};
    this.pendingSave = null;
    this.leave(false);
    this.say('This table is open in another tab');
    this.go('/');
  }

  /** We came back to host a table that a player has taken over meanwhile: join it as a player. */
  private tableMoved(code: string, seatId?: string, key?: string) {
    if (this.currentCode !== code || !this.isHost) return;
    // our seat is under the id (and key) we hosted with (this may be a new tab, with new ones)
    if (seatId && seatId !== this.cid) this.becomeId(seatId, key);
    this.forgetSaved();
    // (a tournament's table: its link to the director goes with the hosting)
    this.events?.closeUplink();
    this.host?.close();
    this.host = null;
    this.transport = null;
    this.say('Someone took over hosting while you were away — you’re back in your seat');
    void this.startClient(code, false);
  }

  /** Finished games go into this device's own record (see ui/record.ts), each once. */
  private noteRecord(v: View) {
    const last = v.lobby.night?.games.at(-1);
    const seen = last ? `${v.lobby.night!.games.length}:${last.at}` : '';
    if (seen === this.recordSeen) return;
    this.recordSeen = seen;
    noteGames(v.lobby.night, this.cid);
  }
  private recordSeen = '';

  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingSave: { host: Host; write: () => void } | null = null;
  private saveSoon(host: Host, write: () => void) {
    this.pendingSave = { host, write };
    this.saveTimer ??= setTimeout(() => this.saveNow(), SAVE_AFTER_MS);
  }
  /** Forget the table this device was hosting (and any save of it still to come). */
  private forgetSaved() {
    this.pendingSave = null;
    opening.set(null);
    store.set('cards.host', null);
  }
  /** Write the table now (if it's still this device's table: leaving or handing it on drops the save). */
  saveNow() {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    const p = this.pendingSave;
    this.pendingSave = null;
    if (p && p.host === this.host) p.write();
  }

  /** This tab takes on another client id (and seat key): an earlier tab's, at a table it sat at. */
  private becomeId(cid: string, key?: string, host?: string) {
    this.cid = cid;
    useIdentity(cid, key, host);
    holdIdentity(cid);
  }

  /** Tear down and rebuild the connection to the current table, keeping what's on screen. */
  async rejoin() {
    const code = this.currentCode;
    if (!code || this.isHost) return;
    const display = this.route.name === 'display';
    this.client?.close();
    this.client = null;
    this.transport = null;
    await this.startClient(code, display);
  }

  // ---- replays: step through a finished hand, as you saw it ---------------------------------

  /** The moment of a finished hand on screen instead of the live table (null: playing live). */
  replay = $state.raw<Frame | null>(null);

  /** Show a moment of a finished hand (`hand` 0 is the latest); the host works it out. */
  showReplay(hand: number, step: number) {
    if (this.host) this.replay = this.host.frame(this.cid, hand, step);
    else {
      this.replayAsked = true;
      this.client?.replay(hand, step);
    }
  }
  private replayAsked = false;

  /** Save this game so far as a spreadsheet: every move, and your own cards each deal. */
  exportGame(format: ExportFormat = 'csv') {
    const game = this.view?.state?.game ?? 'game';
    const file = EXPORT_FILE[format];
    const name = `lamplight-${game}-${new Date().toISOString().slice(0, 10)}.${file.ext}`;
    const save = (text: string | null) => {
      if (!text) return this.say('Nothing to save yet');
      void import('./ui/saveFile').then((m) => m.saveFile(name, text, file.type));
    };
    if (this.host) save(this.host.exportFile(this.cid, format));
    else if (this.client) {
      this.client.onExport = (text) => {
        this.client!.onExport = () => {};
        save(text);
      };
      this.client.exportGame(format);
    }
  }

  closeReplay() {
    this.replay = null;
    this.replayAsked = false;
  }

  /**
   * The table's lobby buttons on this device: the host's own, or (while the host's device is the
   * table screen) those of the player holding the controls, sent to the host. Null for everyone else.
   */
  get controls(): TableControls | null {
    const host = this.host;
    // (a tournament's table: its director decides the game, the seats and what comes next)
    if (this.view?.lobby.event) return null;
    if (host)
      return {
        setGame: (id) => host.setGame(id),
        setOption: (id, value) => host.setOption(id, value),
        addBot: () => host.addBot(),
        setPlaying: (id, on) => host.setPlaying(id, on),
        moveSeat: (id, dir) => host.moveSeat(id, dir),
        removeSeat: (id) => host.removeSeat(id),
        start: () => host.start(),
        endGame: () => host.endGame(),
        setLook: (look) => this.setLook(look),
        setTakeBacks: (on) => host.setTakeBacks(on),
      };
    const client = this.client;
    if (!client || !this.view || this.view.lobby.captain !== this.cid) return null;
    return {
      setGame: (id) => client.lobbyOp({ op: 'game', id }),
      setOption: (id, value) => client.lobbyOp({ op: 'option', id, value }),
      addBot: () => client.lobbyOp({ op: 'bot' }),
      setPlaying: (id, on) => client.lobbyOp({ op: 'playing', id, on }),
      moveSeat: (id, dir) => client.lobbyOp({ op: 'move', id, dir }),
      removeSeat: (id) => client.lobbyOp({ op: 'remove', id }),
      start: () => client.lobbyOp({ op: 'deal' }),
      endGame: () => client.lobbyOp({ op: 'end' }),
      setLook: (look) => client.lobbyOp({ op: 'look', ...look }),
      setTakeBacks: (on) => client.lobbyOp({ op: 'takeBacks', on }),
    };
  }

  /** React at the table (see REACTIONS): it shows on your seat for everyone. */
  react(e: number) {
    if (this.host) this.host.react(this.cid, e);
    else this.client?.react(e);
  }

  act(a: Action) {
    if (this.host) {
      const err = this.host.act(this.cid, a);
      if (err) this.say(err);
      // (a real-time game's moves aren't sent again: a slap a few seconds late is no slap. Taking a seat, say, is)
    } else this.client?.act(a, !a.type.startsWith('__') && !!this.view?.state && getGame(this.view.state.game).realtime);
  }

  say(text: string) {
    this.toast = { text, id: Date.now() };
  }

  leave(clearSaved = true) {
    if (this.watch) clearInterval(this.watch);
    this.watch = null;
    this.events?.closeUplink();
    // (everyone's been sent back to the table this one split off from: it stays up a little, for any who didn't hear)
    if (this.goingBack && this.host) this.host.retire();
    else this.host?.close();
    this.goingBack = false;
    this.client?.leave();
    this.transport = null;
    this.escrow = null;
    this.takeoverKey = null;
    this.addNext = null;
    this.addAll = null;
    this.netStatus = null;
    this.pings = [];
    if (clearSaved && this.host) this.forgetSaved();
    else this.saveNow();
    this.host = null;
    this.client = null;
    // (a view waiting for its frame is the old table's: not shown after it)
    if (this.viewFrame) cancelAnimationFrame(this.viewFrame);
    this.viewFrame = 0;
    this.pendingView = null;
    this.view = null;
    this.closeReplay();
    this.isHost = false;
    this.currentCode = null;
    this.hostGoneSince = 0;
    this.canTakeOver = this.hostGone = this.offline = this.sending = false;
    this.starting = this.openFailed = this.leaving = false;
  }
}

export const app = new App();
// (development builds: the debug snapshot, for tests and by hand from the console; and a tournament
// directed here stepped on, its tables hosted here and on to its next round, the same every time,
// and its blind clock moved on)
if (import.meta.env.DEV)
  Object.assign(window, {
    __snapshot: () => app.debugSnapshot(),
    __loadSnapshot: (text: string) => app.loadSnapshot(text),
    __eventStep: (n: number) => app.events?.stepEvent(n) ?? 0,
    __eventAdvance: () => app.events?.advance(),
    __eventClock: (minutes: number) => app.events?.clockOn(minutes * 60_000),
  });
