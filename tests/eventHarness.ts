import { vi } from 'vitest';
import { createEvent, type EventConfig } from '../src/engine/events';
import { Client } from '../src/net/client';
import { Director } from '../src/net/director';
import { Desk } from '../src/net/director/desk';
import { Registry } from '../src/net/director/registry';
import { directorSave, type DirectorSave, type Escrow } from '../src/net/director/standby';
import { LocalTable } from '../src/net/director/tables';
import { newSecret, seatKeyFor, type SignedMove } from '../src/net/eventCrypto';
import { EventLink, isOurMove, type EventIdentity } from '../src/net/eventLink';
import { Host, type HostSnapshot } from '../src/net/host';
import { Uplink } from '../src/net/host/uplink';
import { makeRoomCode, type Msg } from '../src/net/protocol';
import type { Transport } from '../src/net/transport';
import { newBackupKey, open } from '../src/net/backup';
import { Bus, MemTransport } from './netHarness';

/**
 * A tournament over an in-memory network, for the tests (one room per code): a director, and
 * phones doing what the app does (signing up, following each move to a table to host it or sit at
 * it, finding their table again).
 */

export const CODE = 'BCDFGH';
/** As the app's (src/event.svelte.ts). */
const HOST_LEAVES_AFTER_MS = 1500;

/**
 * Rooms by code. A connection joins its room a moment after it's made (as a real one would). As
 * our relay does, a room the director hosts vouches for it: everyone there can tell the director's
 * messages (and a phone says hello on finding it, before the director says it's here).
 */
export class Net {
  buses = new Map<string, Bus>();
  n = 0;
  /** Every message sent: who from, who to (none: everyone in the room), and what. */
  log: { from: string; to?: string; msg: Msg }[] = [];
  directors = new Set<string>();
  /** Each director's room's host (its peer). */
  hosts = new Map<string, string>();
  open = (code: string, director = false) => {
    const bus = this.buses.get(code) ?? new Bus();
    this.buses.set(code, bus);
    const t = new MemTransport(bus, `${director ? 'd' : 'p'}${++this.n}`);
    if (director) {
      this.directors.add(t.selfId);
      this.hosts.set(code, t.selfId);
    }
    // (rooms nobody directs, a table's, can't vouch, as on networks other than our relay)
    (t as Transport).vouch = (peer: string) => (this.hosts.has(code) ? this.hosts.get(code) === peer : undefined);
    // (each message arrives a moment after it's sent, in order, as over a real network: a phone
    // can say hello twice before the first answer comes back)
    const send = t.send.bind(t);
    t.send = (msg, to) => {
      this.log.push({ from: t.selfId, to, msg });
      setTimeout(() => send(msg, to), 0);
    };
    setTimeout(() => bus.join(t), 0);
    return t;
  };
}

/**
 * A phone, doing what the app does: sign up, then follow each move (checked) to host a table or sit
 * at one, keeping its link to the director all the while (quiet at a table). With `escrow`, a
 * table it hosts leaves its backup key with "the relay" (as the app's relay transport does), and
 * one handed to it by its host is hosted from the backup it holds.
 */
export class Phone {
  id: EventIdentity;
  link: EventLink | null;
  client: Client | null = null;
  host: Host | null = null;
  uplink: Uplink | null = null;
  at: SignedMove | null = null;
  moves: SignedMove[] = [];
  /** Hosting: the move it's about to follow (see go). */
  private next: SignedMove | null = null;
  /** The latest backup of its table it holds, as a player there. */
  private backup: { blob: string; token?: string } | null = null;
  constructor(
    private net: Net,
    name: string,
    private escrow?: Escrow & { release?(code: string): void },
  ) {
    this.id = { code: CODE, cid: name.toLowerCase(), name, secret: newSecret() };
    this.link = new EventLink(net.open, this.id);
    this.link.onMove = (m) => this.go(m, true);
  }
  /** (`direct`: from the director itself, whose round is the round, even an earlier one: see event.svelte.ts follow) */
  go(m: SignedMove, direct = false) {
    const last = this.next ?? this.at;
    if (!isOurMove(this.id, m) || (last && m.round < last.round && !direct) || (last && m.room === last.room)) return;
    this.moves.push(m);
    if (!this.uplink) return this.follow(m);
    // (hosting: a moment for the moves it's passing on; and, out of a game that goes on, the table handed on first)
    this.next = m;
    setTimeout(async () => {
      if (this.next === m && m.table === 0) await this.passTableOn();
      if (this.next !== m) return;
      this.next = null;
      this.follow(m);
    }, HOST_LEAVES_AFTER_MS);
  }
  /** As App.passTableOn. */
  private async passTableOn() {
    const { host, uplink, escrow } = this;
    if (!host?.goesOn) return;
    const heir = host.heir;
    const handed = !!heir && (await host.handOver(heir.id));
    if (!handed) await host.handOver(null);
    escrow?.release?.(this.at!.room);
    uplink?.leaving(handed);
    await new Promise((r) => setTimeout(r, 400));
  }
  /** As App.takeOver: the host has handed us the table. */
  private async takeOver() {
    const { at, client, backup, escrow } = this;
    if (!at || !client || !backup?.token || !escrow) return;
    for (let i = 0; i < 24 && this.client === client; i++) {
      const { key } = await escrow.takeover(at.room, 'new-host', backup.token);
      if (key) {
        const snap = await open<HostSnapshot>(backup.blob, key);
        client.close();
        this.client = null;
        return this.sit({ ...at, host: true }, snap);
      }
      await new Promise((r) => setTimeout(r, 2500));
    }
  }
  private follow(m: SignedMove) {
    this.leaveTable();
    this.at = m;
    // (no table this round: wait at the event, with the director)
    if (m.table === 0) return this.findTable();
    // (at a table, a phone is a player there; its link to the director stays, quietly)
    this.link?.setQuiet(true);
    this.sit(m);
  }
  private sit(m: SignedMove, restore?: HostSnapshot) {
    const { cid, name, secret } = this.id;
    if (m.host) {
      const t = this.net.open(m.room);
      const backup = this.escrow ? { backupKey: newBackupKey(), takeoverToken: newBackupKey() } : {};
      // (a seat key of its own, as the app's tabs have)
      this.host = new Host(t, m.room, { cid, name, key: `tab-${cid}` }, restore, { ...backup, takeover: !!restore });
      if (this.escrow) this.escrow.deposit(m.room, t, backup.backupKey!, backup.takeoverToken!);
      if (restore) this.host.resume();
      else this.host.expectTable({ code: CODE, name: 'Swiss', round: m.round, table: m.table });
      // (as the app does: through the room its link to the director is in)
      this.uplink = new Uplink(this.net.open, this.link?.room ?? CODE, this.host, { cid, secret, round: m.round, table: m.table });
      this.uplink.onMove = (mv) => this.go(mv);
    } else {
      this.client = new Client(this.net.open(m.room), cid, name, undefined, false, seatKeyFor(secret, CODE, m.round, m.table));
      this.client.onMove = (mm) => mm.ev && this.go(mm.ev);
      this.client.onBackup = (b) => (this.backup = b);
      this.client.onLeaving = (to) => void (to === cid && this.takeOver());
    }
  }
  /** "Find my table": back to the director, which says where (and shows the event). */
  findTable() {
    if (!this.link) {
      this.link = new EventLink(this.net.open, this.id);
      this.link.onMove = (m) => this.go(m, true);
    }
    this.link.setQuiet(false);
  }
  /** The phone goes to sleep: everything it had open goes quiet (as a relay sees a phone that's gone). */
  sleep() {
    this.next = null;
    this.leaveTable();
    this.link?.close();
    this.link = null;
  }
  /** …and wakes: back at its table as a player (whoever hosts it now), and linked to the director again. */
  wake() {
    const m = this.at!;
    this.link = new EventLink(this.net.open, this.id);
    this.link.onMove = (mv) => this.go(mv, true);
    this.link.setQuiet(m.table !== 0);
    if (m.table) this.sit({ ...m, host: false });
  }
  leaveTable() {
    this.client?.close();
    this.uplink?.close();
    this.host?.close();
    this.client = null;
    this.uplink = null;
    this.host = null;
  }
}

/**
 * A director and its desk, as the app makes them (see src/event.svelte.ts): a new tournament, or
 * one carried on from a save (`restore`: a standby taking over). `backup`: it keeps a standby's
 * copy (`save()` is what goes in it).
 */
export function director(
  net: Net,
  cfg: Partial<EventConfig> = {},
  o: { still?: boolean; backup?: { key: string; token: string; escrow: Escrow }; restore?: DirectorSave } = {},
) {
  const registry = new Registry(o.restore?.registry);
  const event =
    o.restore?.director.event ??
    createEvent(
      { name: 'Swiss', format: 'swiss', game: { id: 'gin-rummy', options: { target: 25 } }, seats: 2, sides: [[0], [1]], host: 'player', rounds: 2, ...cfg },
      11,
    );
  const backup = o.backup ?? o.restore?.backup ?? { key: '', token: '' };
  // (the director's tables are the desk's, and the desk works for the director: each made knowing the other)
  const ref: { desk?: Desk } = {};
  const d = new Director({
    event,
    code: CODE,
    pause: null,
    onRound: (r) => ref.desk!.round(r),
    onOut: (m) => ref.desk!.out(m),
    onBack: (m) => ref.desk!.back(m),
    keyFor: (m, round, table) => seatKeyFor(registry.secretOf(m)!, CODE, round, table),
    makeTable: (round, t, { restore, room } = {}) => {
      // (on one of its players' phones, unless the director hosts the tables, or this one now)
      const people = t.seats.some((s) => s.member);
      if (people && !room && d.event.config.host !== 'director') return ref.desk!.remote(round, t);
      const at = room ?? (people ? makeRoomCode() : null);
      const local = new LocalTable(round, t.table, {
        code: at ?? `B${round}${t.table}`,
        transport: at ? ref.desk!.tableRoom(at) : null,
        still: o.still,
        restore,
      });
      local.onView = () => ref.desk?.viewed(t.table);
      return local;
    },
    restore: o.restore?.director,
  });
  const desk = (ref.desk = new Desk({
    code: CODE,
    registry,
    director: () => d,
    open: (code) => net.open(code, true),
    saved: o.restore?.desk,
    ...(o.backup ? { backup: o.backup, takeover: { escrow: o.backup.escrow, hostKey: o.restore?.hostKey ?? 'host-key' } } : {}),
  }));
  d.onChange = () => desk.changed();
  d.resume();
  const save = (standby = false) =>
    directorSave({
      code: CODE,
      hostKey: o.restore?.hostKey ?? 'host-key',
      registry,
      director: d,
      desk,
      backup: { key: backup.key, token: backup.token },
      standby,
    });
  return { d, desk, registry, save };
}

/** The relay's escrow, for any room (see relay/src/index.ts): a key left by its host, handed once to a takeover that brings the token, once the host has gone. */
export class FakeEscrow implements Escrow {
  rooms = new Map<string, { key: string; token: string; host: string }>();
  constructor(private net: Net) {}
  deposit(code: string, room: Transport, key: string, token: string) {
    this.rooms.set(code, { key, token, host: room.selfId });
  }
  /** Handing the room over on purpose: a takeover needn't wait for its host to be gone. */
  release(code: string) {
    const r = this.rooms.get(code);
    if (r) r.host = '';
  }
  async takeover(code: string, _newHostKey: string, token: string) {
    const r = this.rooms.get(code);
    if (!r) return { error: 'no-backup' };
    if (this.net.buses.get(code)?.members.has(r.host)) return { error: 'host-here' };
    if (r.token !== token) return { error: 'not-a-player' };
    this.rooms.delete(code);
    return { key: r.key };
  }
}

/** A real moment (the timer as it was before the tests fake them). */
const realTimeout = globalThis.setTimeout;

/**
 * Let the network settle: connections join, hellos are answered (paced), moves followed. Each step
 * waits a real moment too: sealing and opening backups (crypto, compression) finish in real time,
 * not on the fake clock.
 */
export const settle = async (ms = 3000) => {
  for (let i = 0; i < ms / 100; i++) {
    await vi.advanceTimersByTimeAsync(100);
    await new Promise((r) => realTimeout(r, 1));
  }
};

/** Play every table's game to its end, a step at a time (Host.step plays every seat, people's too), and the director's own tables (bots only). */
export async function playOut(phones: Phone[], d?: Director) {
  for (let i = 0; i < 5000; i++) {
    const hosts = phones.map((p) => p.host).filter((h): h is Host => !!h && !!h.state);
    const local = (d?.event.rounds.at(-1)?.tables ?? []).map((t) => d!.link(t.table)).filter((l): l is LocalTable => l instanceof LocalTable);
    if (!hosts.some((h) => h.step()) && !local.some((l) => l.step())) break;
  }
  await settle(500);
}
