import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RelayTransport } from '../src/net/relayTransport';
import { EventLink } from '../src/net/eventLink';
import { newSecret } from '../src/net/eventCrypto';
import { newBackupKey } from '../src/net/backup';
import { roomEscrow, sealSave, takeOver, type DirectorSave } from '../src/net/director/standby';

/** An in-memory stand-in for the relay (same protocol as relay/src/index.ts). */
class FakeRelay {
  sockets = new Set<FakeSocket>();
  up = true;
  /** How long it takes to answer a ping. */
  lag = 0;
  /** Host handoff, per room: the host's claim and the key it left (as relay/src/index.ts). */
  claims = new Map<string, { key: string; seen: number; taking?: boolean }>();
  escrow = new Map<string, string>();
  /** Hash of the takeover token, per room. */
  gates = new Map<string, string>();
  /** Open sockets at the same table as `s` (not `s` itself). */
  mates(s: FakeSocket) {
    return [...this.sockets].filter((o) => o !== s && o.room === s.room && o.readyState === 1);
  }
  connect(s: FakeSocket) {
    if (!this.up) return queueMicrotask(() => s.drop());
    // a peer id belongs to whoever holds its secret
    if ([...this.sockets].some((o) => o.room === s.room && o.peer === s.peer && o.readyState === 1 && o.secret !== s.secret))
      return queueMicrotask(() => s.drop());
    if (s.host && [...this.sockets].some((o) => o.room === s.room && o.host && o.host !== s.host && o.readyState === 1)) {
      // another host has this code
      return queueMicrotask(() => {
        s.readyState = 1;
        s.deliver({ t: 'taken' });
        s.drop();
      });
    }
    const claim = s.host ? this.claims.get(s.room) : undefined;
    if (s.host && claim && claim.key !== s.host && Date.now() - claim.seen < 30 * 60_000) {
      return queueMicrotask(() => {
        s.readyState = 1;
        s.deliver({ t: 'taken' });
        s.drop();
      });
    }
    if (s.host) {
      this.claims.set(s.room, { key: s.host, seen: Date.now() });
      // (the same host on another page: its old one is closed)
      for (const o of this.mates(s))
        if (o.host === s.host && o.peer !== s.peer) {
          o.deliver({ t: 'moved' });
          o.drop();
        }
    }
    // (a device back under its own id: its old socket is closed, and nobody hears it left)
    const old = [...this.sockets].find((o) => o.room === s.room && o.peer === s.peer);
    if (old) {
      this.sockets.delete(old);
      old.drop(4000);
    }
    this.sockets.add(s);
    queueMicrotask(() => {
      s.readyState = 1;
      s.onopen?.();
      const host = this.mates(s).find((o) => o.host);
      s.deliver({ t: 'welcome', v: 2, peers: this.mates(s).map((o) => o.peer), ...(host ? { host: host.peer } : {}) });
      if (!old) for (const o of this.mates(s)) o.deliver({ t: 'join', peer: s.peer, ...(s.host ? { h: 1 } : {}) });
    });
  }
  receive(from: FakeSocket, text: string) {
    if (from.dead) return;
    if (text === 'ping') return this.lag ? void setTimeout(() => from.deliver('pong'), this.lag) : from.deliver('pong');
    const env = JSON.parse(text);
    if (env.k === 'deposit') {
      if (from.host && this.claims.get(from.room)?.key === from.host) {
        this.escrow.set(from.room, env.key);
        if (env.gate) this.gates.set(from.room, env.gate);
        else this.gates.delete(from.room);
      }
      from.alive = Date.now();
      return;
    }
    if (env.k === 'takeover') {
      const hostHere = this.mates(from).some((o) => o.host && Date.now() - (o.alive ?? 0) < 40_000);
      const key = this.escrow.get(from.room);
      const claim = this.claims.get(from.room);
      if (hostHere) return from.deliver({ t: 'takeover', error: 'host-here' });
      if (!key) return from.deliver({ t: 'takeover', error: 'no-backup' });
      const again = claim?.taking && claim.key === env.host;
      if (!again && claim && Date.now() - claim.seen < 20_000) return from.deliver({ t: 'takeover', error: claim.taking ? 'no-backup' : 'too-soon' });
      const gate = this.gates.get(from.room);
      if (gate && (!env.token || createHash('sha256').update(env.token).digest('hex') !== gate)) return from.deliver({ t: 'takeover', error: 'not-a-player' });
      this.claims.set(from.room, { key: env.host, seen: Date.now(), taking: true });
      from.deliver({ t: 'takeover', key });
      // (the old host, asleep: told its table has moved on)
      for (const o of this.mates(from))
        if (o.host && o.host !== env.host) {
          o.deliver({ t: 'taken' });
          o.drop(4009);
        }
      return;
    }
    if (env.k === 'release') {
      if (!from.host || this.claims.get(from.room)?.key !== from.host) return;
      this.claims.set(from.room, { key: 'released', seen: 0 });
      from.host = null;
      return;
    }
    const out = { t: 'msg', from: from.peer, ...(from.host ? { h: 1 } : {}), ...(env.s ? { s: env.s } : { d: env.d }) };
    for (const o of this.mates(from)) if (!env.to || o.peer === env.to) o.deliver(out);
  }
  close(s: FakeSocket) {
    if (!this.sockets.has(s)) return;
    if (s.host && this.claims.get(s.room)?.key === s.host) this.claims.set(s.room, { key: s.host, seen: Date.now() });
    for (const o of this.mates(s)) o.deliver({ t: 'leave', peer: s.peer });
    this.sockets.delete(s);
  }
  /** The relay restarts: everyone is disconnected. */
  crash() {
    this.up = false;
    for (const s of [...this.sockets]) s.drop();
    this.sockets.clear();
  }
}

let relay: FakeRelay;
class FakeSocket {
  static OPEN = 1;
  readyState = 0;
  peer: string;
  room: string;
  host: string | null;
  secret: string | null;
  alive?: number;
  /** The network under it has gone, and neither end has been told: it looks open, and nothing gets through. */
  dead = false;
  onopen?: () => void;
  onmessage?: (e: { data: string }) => void;
  onclose?: (e: { code: number }) => void;
  constructor(url: string) {
    this.peer = new URL(url).searchParams.get('peer')!;
    this.room = new URL(url).pathname;
    this.host = new URL(url).searchParams.get('host');
    this.secret = new URL(url).searchParams.get('secret');
    relay.connect(this);
  }
  deliver(m: unknown) {
    if (this.readyState === 1 && !this.dead) this.onmessage?.({ data: typeof m === 'string' ? m : JSON.stringify(m) });
  }
  send(text: string) {
    if (this.readyState === 1) relay.receive(this, text);
  }
  drop(code = 1006) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    relay.sockets.delete(this);
    this.onclose?.({ code });
  }
  close() {
    // (over a dead network the relay never hears it)
    if (!this.dead) relay.close(this);
    this.drop();
  }
}

function device(code = 'ABCD') {
  const t = new RelayTransport(code, 'ws://relay.test');
  const got: { msg: unknown; from: string }[] = [];
  const joined: string[] = [];
  const left: string[] = [];
  t.onMessage = (msg, from) => got.push({ msg, from });
  t.onPeerJoin = (p) => joined.push(p);
  t.onPeerLeave = (p) => left.push(p);
  return { t, got, joined, left };
}
const flush = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
  relay = new FakeRelay();
  vi.stubGlobal('WebSocket', FakeSocket);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('relay transport', () => {
  it('meets other devices and passes messages to one or everyone', async () => {
    const a = device();
    await flush();
    const b = device();
    const c = device();
    await flush();
    expect(a.joined.sort()).toEqual([b.t.selfId, c.t.selfId].sort());
    expect(c.joined.sort()).toEqual([a.t.selfId, b.t.selfId].sort());
    a.t.send({ t: 'ping', ts: 1 }, b.t.selfId);
    a.t.send({ t: 'pong', ts: 2 });
    await flush();
    expect(b.got).toEqual([
      { msg: { t: 'ping', ts: 1 }, from: a.t.selfId },
      { msg: { t: 'pong', ts: 2 }, from: a.t.selfId },
    ]);
    expect(c.got).toEqual([{ msg: { t: 'pong', ts: 2 }, from: a.t.selfId }]);
    c.t.leave();
    await flush();
    expect(a.left).toEqual([c.t.selfId]);
  });

  it('holds messages until connected', async () => {
    const a = device();
    await flush();
    const b = device();
    // b isn't connected yet: queue rather than drop
    b.t.send({ t: 'sync' }, a.t.selfId);
    // (but not a ping or its answer: they'd only say something old)
    b.t.send({ t: 'pong', ts: 9 }, a.t.selfId);
    await flush();
    expect(a.got.map((g) => g.msg)).toEqual([{ t: 'sync' }]);
  });

  it('reconnects after the relay drops, with backoff, and finds everyone again', async () => {
    const a = device();
    const b = device();
    await flush();
    relay.crash();
    await flush();
    expect(a.left).toEqual([b.t.selfId]);
    expect(b.left).toEqual([a.t.selfId]);
    // still down: retries keep failing quietly
    await vi.advanceTimersByTimeAsync(3000);
    relay.up = true;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(a.joined).toEqual([b.t.selfId, b.t.selfId]);
    a.t.send({ t: 'ping', ts: 3 }, b.t.selfId);
    await flush();
    expect(b.got.at(-1)).toEqual({ msg: { t: 'ping', ts: 3 }, from: a.t.selfId });
  });

  it('keeps the connection alive and reports its status', async () => {
    const a = device();
    await flush();
    expect(a.t.relays()).toMatchObject({ up: 1, total: 1, direct: 0 });
    const sent = vi.spyOn(FakeSocket.prototype, 'send');
    await vi.advanceTimersByTimeAsync(26_000);
    expect(sent).toHaveBeenCalledWith('ping');
    a.t.leave();
    expect(a.t.relays().up).toBe(0);
  });

  it('tables are separate', async () => {
    const a = device('AAAA');
    const b = device('BBBB');
    await flush();
    expect([...relay.sockets].map((s) => s.room).sort()).toEqual(['/room/lamplight-v1-AAAA', '/room/lamplight-v1-BBBB']);
    expect(a.joined).toEqual([]);
    expect(b.joined).toEqual([]);
  });
});

/** The open socket a device has with the relay. */
const socketOf = (t: RelayTransport) => [...relay.sockets].find((s) => s.peer === t.selfId && s.readyState === 1)!;

describe('a poor connection to the relay', () => {
  it('a socket that has died without a word is noticed and replaced, and nobody else sees a thing', async () => {
    const a = device();
    const b = device();
    await flush();
    // a's phone moves from Wi-Fi to cell: its socket still looks open, but nothing gets through
    const old = socketOf(a.t);
    old.dead = true;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(socketOf(a.t)).not.toBe(old);
    // the relay knew it by its id: no leave, no join
    expect(b.left).toEqual([]);
    expect(b.joined).toEqual([a.t.selfId]);
    // …and it hears messages again
    b.t.send({ t: 'sync' }, a.t.selfId);
    await flush();
    expect(a.got.at(-1)?.msg).toEqual({ t: 'sync' });
    a.t.leave();
    b.t.leave();
  });

  it('something to send on a socket gone quiet finds out sooner; a hint that the network changed, sooner still', async () => {
    const a = device();
    await flush();
    await vi.advanceTimersByTimeAsync(6000);
    socketOf(a.t).dead = true;
    a.t.send({ t: 'sync' }, 'anyone');
    await vi.advanceTimersByTimeAsync(7000);
    expect(socketOf(a.t)?.dead).toBe(false);
    socketOf(a.t).dead = true;
    a.t.check();
    await vi.advanceTimersByTimeAsync(5500);
    expect(socketOf(a.t)?.dead).toBe(false);
    a.t.leave();
  });

  it('while reconnecting, a hint that the network is back tries again at once', async () => {
    const a = device();
    await flush();
    relay.crash();
    await vi.advanceTimersByTimeAsync(30_000);
    relay.up = true;
    a.t.check();
    await flush();
    expect(a.t.relays().up).toBe(1);
    a.t.leave();
  });

  it('a connection that never opens is given up and tried again', async () => {
    const connect = vi.spyOn(relay, 'connect').mockImplementation(() => {});
    const a = device();
    await vi.advanceTimersByTimeAsync(5000);
    expect(connect).toHaveBeenCalledTimes(1);
    connect.mockRestore();
    await vi.advanceTimersByTimeAsync(5000);
    expect(a.t.relays().up).toBe(1);
    a.t.leave();
  });

  it('a slow connection isn’t cut off over and over: it’s given longer to answer', async () => {
    relay.lag = 7000;
    let connects = 0;
    const connect = relay.connect.bind(relay);
    relay.connect = (s) => {
      connects++;
      connect(s);
    };
    const a = device();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    // (one mistake, then it waits long enough)
    expect(connects).toBeLessThanOrEqual(3);
    expect(a.t.relays().up).toBe(1);
    a.t.leave();
  });
});

describe('one host per table code', () => {
  it('the same host on another page: the old page is told, stops, and doesn’t fight for the table', async () => {
    const tab = new RelayTransport('BCDFG', 'ws://relay.test', { hostKey: 'same-host-key' });
    let moved = 0;
    tab.onMoved = () => moved++;
    const guest = device('BCDFG');
    await flush();
    const other = new RelayTransport('BCDFG', 'ws://relay.test', { hostKey: 'same-host-key' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(moved).toBe(1);
    expect(tab.relays().up).toBe(0);
    expect(other.relays().up).toBe(1);
    // guests know which one is the host, before it says a word
    expect(guest.t.vouch(other.selfId)).toBe(true);
    expect(guest.t.vouch(tab.selfId)).toBe(false);
    for (const t of [other, guest.t]) t.leave();
  });

  it('a second host on a code in use is told so, and stops trying', async () => {
    const first = new RelayTransport('BCDFG', 'ws://relay.test', { hostKey: 'first-host-key' });
    await flush();
    const second = new RelayTransport('BCDFG', 'ws://relay.test', { hostKey: 'other-host-key' });
    let taken = 0;
    second.onTaken = () => taken++;
    await flush();
    expect(taken).toBe(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(taken).toBe(1); // no reconnect attempts
    // guests and the first host are unaffected
    const guest = new RelayTransport('BCDFG', 'ws://relay.test');
    const seen: string[] = [];
    guest.onPeerJoin = (p) => seen.push(p);
    await flush();
    expect(seen).toEqual([first.selfId]);
    first.leave();
    guest.leave();
  });
});

describe('host handoff through the relay', () => {
  it('releases the backup key only once the host has been gone a while, to one device', async () => {
    const host = new RelayTransport('HNDFF', 'ws://relay.test', { hostKey: 'old-host-key' });
    await host.deposit('k'.repeat(43));
    const a = new RelayTransport('HNDFF', 'ws://relay.test');
    const b = new RelayTransport('HNDFF', 'ws://relay.test');
    await flush();
    // the host is here: no takeover
    expect(await a.takeover('new-host-key-a')).toEqual({ t: 'takeover', error: 'host-here' });
    host.leave();
    await flush();
    // it only just left
    expect(await a.takeover('new-host-key-a')).toEqual({ t: 'takeover', error: 'too-soon' });
    await vi.advanceTimersByTimeAsync(21_000);
    expect(await a.takeover('new-host-key-a')).toEqual({ t: 'takeover', key: 'k'.repeat(43) });
    // someone else asking second gets nothing
    expect(await b.takeover('new-host-key-b')).toEqual({ t: 'takeover', error: 'no-backup' });
    // the code now belongs to the new host; the old one coming back is turned away
    const back = new RelayTransport('HNDFF', 'ws://relay.test', { hostKey: 'old-host-key' });
    let taken = 0;
    back.onTaken = () => taken++;
    await flush();
    expect(taken).toBe(1);
    const fresh = new RelayTransport('HNDFF', 'ws://relay.test', { hostKey: 'new-host-key-a' });
    let refused = 0;
    fresh.onTaken = () => refused++;
    await flush();
    expect(refused).toBe(0);
    for (const t of [a, b, fresh]) t.leave();
  });

  it('the answer to a takeover can be lost: the same phone asks again and gets it, and if it never comes to host, another can', async () => {
    const host = new RelayTransport('HNDFF', 'ws://relay.test', { hostKey: 'old-host-key' });
    await host.deposit('k'.repeat(43), 'the-token');
    const a = new RelayTransport('HNDFF', 'ws://relay.test');
    const b = new RelayTransport('HNDFF', 'ws://relay.test');
    await flush();
    host.leave();
    await vi.advanceTimersByTimeAsync(21_000);
    // the relay hears a, but its answer is lost
    const deliver = vi.spyOn(socketOf(a), 'deliver').mockImplementation(() => {});
    const first = a.takeover('new-host-key-a', 'the-token');
    await vi.advanceTimersByTimeAsync(5000);
    expect(await first).toEqual({ error: 'offline' });
    deliver.mockRestore();
    expect((await a.takeover('new-host-key-a', 'the-token')).key).toBe('k'.repeat(43));
    // a's phone dies before it hosts: b is refused while a may be on its way, then takes over
    a.leave();
    expect((await b.takeover('new-host-key-b', 'the-token')).error).toBe('no-backup');
    await vi.advanceTimersByTimeAsync(21_000);
    expect((await b.takeover('new-host-key-b', 'the-token')).key).toBe('k'.repeat(43));
    const next = new RelayTransport('HNDFF', 'ws://relay.test', { hostKey: 'new-host-key-b' });
    await flush();
    // (hosting now: nobody else can)
    expect((await b.takeover('new-host-key-c', 'the-token')).key).toBeUndefined();
    await next.deposit('n'.repeat(43), 'next-token');
    expect((await b.takeover('new-host-key-c', 'the-token')).error).toBe('host-here');
    for (const t of [b, next]) t.leave();
  });

  it('a host handing its table over on purpose: the next one needn’t wait, nor can just anyone take it', async () => {
    const host = new RelayTransport('HNDFF', 'ws://relay.test', { hostKey: 'old-host-key' });
    await host.deposit('k'.repeat(43), 'the-token');
    const a = new RelayTransport('HNDFF', 'ws://relay.test');
    await flush();
    host.release();
    expect((await a.takeover('new-host-key-a', 'a-guess')).error).toBe('not-a-player');
    expect((await a.takeover('new-host-key-a', 'the-token')).key).toBe('k'.repeat(43));
    host.leave();
    const next = new RelayTransport('HNDFF', 'ws://relay.test', { hostKey: 'new-host-key-a' });
    let taken = 0;
    next.onTaken = () => taken++;
    await flush();
    expect(taken).toBe(0);
    for (const t of [a, next]) t.leave();
  });

  it('a host whose phone fell asleep (socket open, no heartbeat) counts as gone', async () => {
    const host = new RelayTransport('SLEEP', 'ws://relay.test', { hostKey: 'sleepy-host-key' });
    await host.deposit('z'.repeat(43));
    const a = new RelayTransport('SLEEP', 'ws://relay.test');
    await flush();
    // heartbeats keep it present
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await a.takeover('taker-host-key')).toEqual({ t: 'takeover', error: 'host-here' });
    host.leave();
    // the phone sleeps: its socket stays open but its timers stop
    const asleep = new FakeSocket('ws://relay.test/room/lamplight-v1-SLEEP?peer=asleep&secret=s&host=sleepy-host-key');
    await flush();
    asleep.send(JSON.stringify({ k: 'deposit', key: 'z'.repeat(43) }));
    let told = '';
    asleep.onmessage = (e) => (told = e.data);
    await vi.advanceTimersByTimeAsync(45_000);
    expect((await a.takeover('taker-host-key')).key).toBe('z'.repeat(43));
    // (when it wakes, it finds its table has moved on)
    expect(JSON.parse(told)).toEqual({ t: 'taken' });
    a.leave();
  });

  it('only a player holding the token from their backups may take over', async () => {
    const host = new RelayTransport('GATED', 'ws://relay.test', { hostKey: 'gated-host-key' });
    await host.deposit('g'.repeat(43), 'the-token');
    const stranger = new RelayTransport('GATED', 'ws://relay.test');
    await flush();
    host.leave();
    await vi.advanceTimersByTimeAsync(21_000);
    expect(await stranger.takeover('stranger-host-key')).toEqual({ t: 'takeover', error: 'not-a-player' });
    expect(await stranger.takeover('stranger-host-key', 'a-guess')).toEqual({ t: 'takeover', error: 'not-a-player' });
    expect((await stranger.takeover('player-host-key', 'the-token')).key).toBe('g'.repeat(43));
    stranger.leave();
  });
});

describe('who is who on the relay', () => {
  it('vouches for the host, and for nobody else', async () => {
    const host = new RelayTransport('VOUCH', 'ws://relay.test', { hostKey: 'vouch-host-key' });
    const guest = new RelayTransport('VOUCH', 'ws://relay.test');
    const other = new RelayTransport('VOUCH', 'ws://relay.test');
    await flush();
    // (the welcome named the host)
    expect(guest.vouch(host.selfId)).toBe(true);
    expect(guest.vouch(other.selfId)).toBe(false);
    for (const t of [host, guest, other]) t.leave();
  });

  it("can't be fooled by a device using someone else's peer id", async () => {
    const host = new RelayTransport('SPOOF', 'ws://relay.test', { hostKey: 'spoof-host-key' });
    await flush();
    const before = relay.sockets.size;
    // a copycat with the host's id (but not its secret) is refused; the host keeps its socket
    new FakeSocket(`ws://relay.test/room/lamplight-v1-SPOOF?peer=${host.selfId}&secret=nope`);
    await flush();
    expect(relay.sockets.size).toBe(before);
    expect([...relay.sockets].some((s) => s.peer === host.selfId && s.readyState === 1)).toBe(true);
    host.leave();
  });

  it('an older relay that marks nothing leaves it to the client', async () => {
    const guest = new RelayTransport('OLDER', 'ws://relay.test');
    await flush();
    (guest as unknown as { marks: boolean }).marks = false;
    expect(guest.vouch('anyone')).toBeUndefined();
    guest.leave();
  });
});

describe('a tournament’s rooms on the relay', () => {
  it('a phone heeds only the director (the room’s host), not another phone pretending', async () => {
    const director = new RelayTransport('EVBCDF', 'ws://relay.test', { hostKey: 'director-host-key' });
    const said: unknown[] = [];
    director.onMessage = (m) => said.push(m);
    const stranger = new RelayTransport('EVBCDF', 'ws://relay.test');
    await flush();
    const link = new EventLink((code) => new RelayTransport(code, 'ws://relay.test'), { code: 'EVBCDF', cid: 'ann', name: 'Ann', secret: newSecret() });
    await flush();
    // (its hello went to the director, not to the other phone)
    expect(said.some((m) => (m as { t: string }).t === 'evJoin')).toBe(true);
    const phone = [...relay.sockets].find((s) => s.peer !== director.selfId && s.peer !== stranger.selfId)!.peer;
    const board = {
      name: 'Fake',
      format: 'swiss',
      game: { id: 'hearts', options: {} },
      phase: 'done',
      round: 9,
      entrants: [],
      standings: [],
      tables: [],
      byes: [],
    };
    stranger.send({ t: 'evBoard', board, people: [] } as never, phone);
    stranger.send({ t: 'evRefused', why: 'go away' } as never, phone);
    stranger.send({ t: 'evRoom', code: 'QRSTV' } as never, phone);
    await flush();
    expect(link.board).toBeNull();
    expect(link.refused).toBeNull();
    director.send({ t: 'evBoard', board, people: [] } as never, phone);
    await flush();
    expect(link.board?.board.round).toBe(9);
    link.close();
    director.leave();
    stranger.leave();
  });

  it('a standby director takes over every room the director left its key in (a table it hosted too), and hosts them under its own key', async () => {
    const rooms = ['EVBCDF', 'QRSTVW'];
    // (a table the director hosted, people playing there)
    const table = 'MNPQR';
    const all = [...rooms, table];
    const backup = { key: newBackupKey(), token: newBackupKey() };
    const escrow = roomEscrow((code) => new RelayTransport(code, 'ws://relay.test'));
    const hosts = all.map((code) => new RelayTransport(code, 'ws://relay.test', { hostKey: 'director-host-key' }));
    await flush();
    all.forEach((code, i) => escrow.deposit(code, hosts[i], backup.key, backup.token));
    await flush();
    const copy = await sealSave({
      v: 1,
      code: rooms[0],
      hostKey: 'director-host-key',
      desk: { rooms, tables: {} },
      director: { rooms: { 3: table } },
      backup,
      at: 0,
    } as unknown as DirectorSave);
    const take = (token = backup.token) => takeOver({ code: rooms[0], blob: copy, token, escrow, hostKey: 'standby-host-key' });
    // the director's here: nothing to take
    expect(await take()).toEqual({ error: 'host-here' });
    hosts.forEach((h) => h.leave());
    await vi.advanceTimersByTimeAsync(21_000);
    // only with the standby's link
    expect(await take('a-guess')).toEqual({ error: 'not-a-player' });
    const save = (await take()) as DirectorSave;
    expect(save.hostKey).toBe('standby-host-key');
    expect(save.desk.rooms).toEqual(rooms);
    // (a fresh key for the next copies; the same link)
    expect(save.backup.token).toBe(backup.token);
    expect(save.backup.key).not.toBe(backup.key);
    // every room is the standby's: it hosts them, and the old director, back, is turned away
    const taken: string[] = [];
    const mine = all.map((code) => {
      const t = new RelayTransport(code, 'ws://relay.test', { hostKey: 'standby-host-key' });
      t.onTaken = () => taken.push(`standby ${code}`);
      return t;
    });
    await flush();
    const back = [rooms[1], table].map((code) => {
      const t = new RelayTransport(code, 'ws://relay.test', { hostKey: 'director-host-key' });
      t.onTaken = () => taken.push(`director ${code}`);
      return t;
    });
    await flush();
    expect(taken).toEqual([`director ${rooms[1]}`, `director ${table}`]);
    mine.forEach((t) => t.leave());
    back.forEach((t) => t.leave());
  });
});
