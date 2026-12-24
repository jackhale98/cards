import { newBackupKey, open, seal } from '../backup';
import type { Director, DirectorSnapshot } from '../director';
import type { SealedTable } from '../eventProtocol';
import type { Transport } from '../transport';
import type { Desk, DeskSaved } from './desk';
import type { Member, Registry } from './registry';
import type { TableBackup } from './remote';

/**
 * A standby director: a second device (a laptop, say) that holds the latest copy of the
 * director's tournament, sealed, as a table's players hold its backups: it can't open it, since
 * the key is left with the relay (in each of the director's rooms). If the director's device
 * stops, the standby takes over: the relay hands it the key and the rooms, and the tournament
 * carries on there. The tables played on phones never stopped; they link up to the new director.
 *
 * A table's host may have gone too (the same Wi-Fi, say): the standby holds each table's latest
 * backup as well, and takes the table over from it as the director would have. Those come one at
 * a time, as each table has a new one (evTables): in every copy, they'd be most of it.
 */

/** What the director keeps on its device (to carry on after a reload), and what a standby's copy holds. */
export interface DirectorSave {
  v: 1;
  code: string;
  /** Its claim on its rooms at the relay. */
  hostKey: string;
  registry: Member[];
  director: DirectorSnapshot;
  desk: DeskSaved;
  /** A standby's copy is sealed with `key` (left with the relay) and taken over with `token` (the standby's link). */
  backup: { key: string; token: string };
  at: number;
}

/** The relay's part (see relay/src/index.ts): a key left in a room, handed to whoever takes the room over. */
export interface Escrow {
  /** The director leaves its key in one of its rooms (repeated as a heartbeat, so the relay can tell it's still there). */
  deposit(code: string, room: Transport, key: string, token: string): void;
  /** Take over room `code` as its new host (`newHostKey`): the key, or why not (`host-here`, `too-soon`, `no-backup`, `not-a-player`, `offline`). */
  takeover(code: string, newHostKey: string, token: string): Promise<{ key?: string; error?: string }>;
}

/** A room's connection that can leave a key with the relay, and take a room over (our relay's; and, testing in one browser, the local stand-in). */
interface EscrowRoom {
  deposit(key: string, token: string): unknown;
  takeover(newHostKey: string, token: string): Promise<{ key?: string; error?: string }>;
  opened(): Promise<boolean>;
}
const escrowOf = (t: Transport) => ('takeover' in t && 'deposit' in t && 'opened' in t ? (t as Transport & EscrowRoom) : null);

/**
 * The escrow in the director's rooms (see transport.ts eventRooms): the key goes with each room,
 * and a takeover asks each room in turn. Networks without one have nothing to take over.
 */
export function roomEscrow(open: (code: string) => Transport): Escrow {
  return {
    deposit: (_code, room, key, token) => void escrowOf(room)?.deposit(key, token),
    async takeover(code, newHostKey, token) {
      const t = open(code);
      const r = escrowOf(t);
      try {
        if (!r || !(await r.opened())) return { error: 'offline' };
        return await r.takeover(newHostKey, token);
      } finally {
        t.leave();
      }
    },
  };
}

/** The director sends its standby a fresh copy at most this often, and the tables' new backups. */
export const BACKUP_EVERY_MS = 5000;
/** …and says it's still here this often, while a standby is linked. */
export const ALIVE_EVERY_MS = 10_000;
/** Taking over, a table's room the relay won't give up yet is asked for again this often, this many times (longer than its idea of "gone"). */
const ROOM_AGAIN_MS = 4000;
const ROOM_TRIES = 10;
/** The standby offers to take over once it hasn't heard from the director for this long. */
export const DIRECTOR_QUIET_MS = 30_000;

export function directorSave(o: {
  code: string;
  hostKey: string;
  registry: Registry;
  director: Director;
  desk: Desk;
  backup: DirectorSave['backup'];
  /** For a standby's copy (see Desk.saved). */
  standby?: boolean;
}): DirectorSave {
  return {
    v: 1,
    code: o.code,
    hostKey: o.hostKey,
    registry: o.registry.snapshot(),
    director: o.director.snapshot(),
    desk: o.desk.saved(o.standby),
    backup: o.backup,
    at: Date.now(),
  };
}

/** The standby's copy of a save. */
export const sealSave = (save: DirectorSave) => seal(save, save.backup.key);

/** A table's backup, as a standby is sent it (sealed again, with the copy's key: it can't take the table over while the director's here). */
export interface TableCopy {
  table: number;
  round: number;
  room: string;
  backup: TableBackup;
}
export const sealTable = (t: TableCopy, key: string) => seal(t, key);

/**
 * The director has gone: take over its rooms (the event's own first, whose key opens the copy,
 * then the rest) and carry on from the copy, as their host now (`hostKey`). Its tables are as they
 * were when the copy was made; those on phones carry on and link up again (sending any result
 * since), or are taken over from their backups (`tables`), their hosts gone too. A fresh key for
 * the next standby's copies; the same link for it.
 */
export async function takeOver(o: {
  code: string;
  blob: string;
  tables?: Record<number, SealedTable>;
  token: string;
  escrow: Escrow;
  hostKey: string;
}): Promise<DirectorSave | { error: string }> {
  // (the answer can be lost on a bad connection: asked again under the same key, the relay gives it again)
  let front = await o.escrow.takeover(o.code, o.hostKey, o.token);
  for (let i = 0; i < 3 && front.error === 'offline'; i++) front = await o.escrow.takeover(o.code, o.hostKey, o.token);
  if (!front.key) return { error: front.error ?? 'offline' };
  let save: DirectorSave;
  try {
    save = await open<DirectorSave>(o.blob, front.key);
  } catch {
    return { error: 'bad-copy' };
  }
  for (const { blob } of Object.values(o.tables ?? {})) {
    const x = await open<TableCopy>(blob, front.key).catch(() => null);
    const t = x && save.desk.tables[x.table];
    // (not one from before the table's last move, the copy being newer. And a copy made just before
    // its host linked up says it hasn't: it has, having sent this)
    if (x && t && t.round === x.round && t.room === x.room) save.desk.tables[x.table] = { ...t, linkedUp: true, backup: x.backup };
  }
  // (and the rooms of tables the director hosted, which people play in)
  // (each room hears from the director on a beat of its own, so the relay can still think it's there
  // in one after another has given it up: asked until it doesn't)
  const rooms = [...new Set([...save.desk.rooms, ...Object.values(save.director.rooms ?? {})])].filter((r) => r !== o.code);
  await Promise.all(
    rooms.map(async (room) => {
      for (let i = 0; i < ROOM_TRIES; i++) {
        const { error } = await o.escrow.takeover(room, o.hostKey, o.token);
        if (!error || !['host-here', 'too-soon', 'offline'].includes(error)) return;
        await new Promise((r) => setTimeout(r, ROOM_AGAIN_MS));
      }
    }),
  );
  return { ...save, hostKey: o.hostKey, backup: { key: newBackupKey(), token: save.backup.token }, at: Date.now() };
}
