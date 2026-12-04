import { randomBytes } from 'node:crypto';
import type { Pin } from '../core/types';

export interface Member { id: number; name: string }
export interface Room {
  id: string;
  token: string;
  members: Member[];
  nextUserId: number;
  pins: Record<string, Pin>;
}
export interface DB { rooms: Record<string, Room> }
export interface InitialRoom { id: string; token: string }

/** Parse deploy-time room seeds without including secret tokens in errors. */
export function parseInitialRooms(value: string | undefined): InitialRoom[] {
  if (!value) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error('PINS_INITIAL_ROOMS must be a JSON array of {"id", "token"} objects');
  }
  if (!Array.isArray(parsed)) throw new Error('PINS_INITIAL_ROOMS must be a JSON array of {"id", "token"} objects');

  const ids = new Set<string>();
  const tokens = new Set<string>();
  return parsed.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`PINS_INITIAL_ROOMS entry ${index + 1} must have an id and token`);
    }
    const { id, token } = item as Record<string, unknown>;
    if (typeof id !== 'string' || !/^[\w-]+$/.test(id) || ['__proto__', 'prototype', 'constructor'].includes(id)) {
      throw new Error(`PINS_INITIAL_ROOMS entry ${index + 1} has an invalid id`);
    }
    if (typeof token !== 'string' || !token.trim()) {
      throw new Error(`PINS_INITIAL_ROOMS entry ${index + 1} has an invalid token`);
    }
    if (ids.has(id)) throw new Error(`PINS_INITIAL_ROOMS contains duplicate room id "${id}"`);
    if (tokens.has(token)) throw new Error('PINS_INITIAL_ROOMS contains duplicate room tokens');
    ids.add(id);
    tokens.add(token);
    return { id, token };
  });
}

/** Where the database lives: a file on disk, or Durable Object storage on Cloudflare. */
export interface Persistence {
  load(): Promise<DB | undefined>;
  save(db: DB): Promise<void>;
}

export function newId(prefix: string, taken: (id: string) => boolean): string {
  for (;;) {
    const id = prefix + randomBytes(4).toString('hex');
    if (!taken(id)) return id;
  }
}

/**
 * Writes go through one queue. Each write runs on a copy, which is saved before it
 * replaces the live data. A write that throws changes nothing.
 */
export class Store {
  private db: DB;
  private queue: Promise<unknown> = Promise.resolve();

  private constructor(private readonly persistence: Persistence, db: DB) {
    this.db = db;
  }

  static async create(persistence: Persistence): Promise<Store> {
    return new Store(persistence, (await persistence.load()) ?? { rooms: {} });
  }

  get data(): DB {
    return this.db;
  }

  findRoomByToken(token: string): Room | undefined {
    return Object.values(this.db.rooms).find(r => r.token === token);
  }

  createRoom(): Promise<string> {
    return this.mutate(db => {
      const id = newId('room_', x => x in db.rooms);
      const token = randomBytes(24).toString('base64url');
      db.rooms[id] = { id, token, members: [], nextUserId: 1, pins: {} };
      return token;
    });
  }

  /** Add configured rooms without replacing stored data or rotating existing tokens. */
  ensureRooms(initialRooms: InitialRoom[]): Promise<void> {
    if (initialRooms.length === 0) return Promise.resolve();
    return this.mutate(db => {
      for (const seed of initialRooms) {
        const existing = Object.hasOwn(db.rooms, seed.id) ? db.rooms[seed.id] : undefined;
        const tokenOwner = Object.values(db.rooms).find(room => room.token === seed.token);
        if (tokenOwner && tokenOwner.id !== seed.id) {
          throw new Error('PINS_INITIAL_ROOMS token is already assigned to another room');
        }
        if (existing) {
          existing.token = seed.token;
          continue;
        }
        db.rooms[seed.id] = { id: seed.id, token: seed.token, members: [], nextUserId: 1, pins: {} };
      }
    });
  }

  mutate<T>(fn: (db: DB, now: string) => T): Promise<T> {
    const run = this.queue.then(async () => {
      const draft = structuredClone(this.db);
      const out = fn(draft, new Date().toISOString());
      await this.persistence.save(draft);
      this.db = draft;
      return out;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }
}
