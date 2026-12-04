// Cloudflare adapter. Each site's data lives in one Durable Object. Build with `npm run build`, then `npx wrangler deploy`.
import pinsJs from '../../dist/pins.js';
import { createHandler } from '../server/handler';
import { Hub } from '../server/hub';
import { parseInitialRooms, Store, type DB, type Persistence, type Room } from '../server/store';

interface Env {
  PINS_ROOM: DurableObjectNamespace;
  PINS_BUCKET: PinsBucket;
  PINS_INITIAL_ROOMS?: string;
}

interface PinsBucket {
  get(key: string): Promise<{ json<T = unknown>(): Promise<T> } | null>;
  list(options: { prefix: string; cursor?: string }): Promise<{
    objects: { key: string }[];
    truncated: boolean;
    cursor?: string;
  }>;
  put(key: string, value: string): Promise<unknown>;
}

type RoomRecord = Omit<Room, 'pins'>;

/** Durable Object room records coordinate writes; R2 holds each pin independently. */
class CloudflarePersistence implements Persistence {
  private current: DB | undefined;

  constructor(private readonly state: DurableObjectState, private readonly bucket: PinsBucket) {}

  async load(): Promise<DB | undefined> {
    const records = await this.state.storage.list<RoomRecord>({ prefix: 'room:' });
    if (records.size === 0) {
      const legacy = await this.state.storage.get<DB>('db');
      if (legacy) {
        // Seed the next write from an empty snapshot so every legacy pin is copied to R2.
        this.current = { rooms: {} };
        await this.save(legacy);
        return legacy;
      }
      this.current = { rooms: {} };
      return undefined;
    }
    const db: DB = { rooms: {} };
    for (const record of records.values()) {
      const pins: Room['pins'] = {};
      const prefix = `rooms/${record.id}/pins/`;
      let cursor: string | undefined;
      do {
        const page = await this.bucket.list({ prefix, ...(cursor ? { cursor } : {}) });
        for (const item of page.objects) {
          const object = await this.bucket.get(item.key);
          if (object) {
            const pin = await object.json<Room['pins'][string]>();
            pins[pin.id] = pin;
          }
        }
        if (page.truncated && !page.cursor) throw new Error(`R2 listing was truncated for ${prefix}`);
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor);
      const room: Room = { ...record, pins };
      db.rooms[room.id] = room;
    }
    this.current = structuredClone(db);
    return db;
  }

  async save(db: DB): Promise<void> {
    const previous = this.current ?? { rooms: {} };
    for (const room of Object.values(db.rooms)) {
      const oldRoom = previous.rooms[room.id];
      for (const pin of Object.values(room.pins)) {
        if (JSON.stringify(oldRoom?.pins[pin.id]) === JSON.stringify(pin)) continue;
        await this.bucket.put(`rooms/${room.id}/pins/${pin.id}.json`, JSON.stringify(pin));
      }
      const record: RoomRecord = {
        id: room.id,
        token: room.token,
        members: room.members,
        nextUserId: room.nextUserId,
      };
      const oldRecord: RoomRecord | undefined = oldRoom && {
        id: oldRoom.id,
        token: oldRoom.token,
        members: oldRoom.members,
        nextUserId: oldRoom.nextUserId,
      };
      if (JSON.stringify(oldRecord) !== JSON.stringify(record)) {
        await this.state.storage.put(`room:${room.id}`, record);
      }
    }
    this.current = structuredClone(db);
  }
}

export class PinsRoom {
  private handle: Promise<(req: Request) => Promise<Response>> | undefined;
  private allowedRoomTokens = new Set<string>();

  constructor(private readonly state: DurableObjectState, private readonly env: Env) {}

  private ready(): Promise<(req: Request) => Promise<Response>> {
    this.handle ??= (async () => {
      const initialRooms = parseInitialRooms(this.env.PINS_INITIAL_ROOMS);
      this.allowedRoomTokens = new Set(initialRooms.map(room => room.token));
      const persistence = new CloudflarePersistence(this.state, this.env.PINS_BUCKET);
      const store = await Store.create(persistence);
      await store.ensureRooms(initialRooms);
      return createHandler({ store, hub: new Hub(), assets: { pins: pinsJs } });
    })();
    return this.handle;
  }

  async fetch(req: Request): Promise<Response> {
    const handle = await this.ready();
    const path = new URL(req.url).pathname;
    if (req.method === 'OPTIONS' || (req.method === 'GET' && (path === '/api/health' || path === '/pins.js'))) {
      return handle(req);
    }
    if (!path.startsWith('/api/')) return handle(req);

    let credential: string | undefined;
    if (req.method === 'POST' && path === '/api/auth') {
      const body = await req.clone().json().catch(() => undefined) as { token?: unknown } | undefined;
      if (typeof body?.token === 'string') credential = body.token;
    } else {
      const match = /^Bearer (.+)$/.exec(req.headers.get('authorization') ?? '');
      credential = match?.[1];
    }
    const roomToken = credential && this.roomTokenFor(credential);
    if (!roomToken) {
      return new Response(JSON.stringify({ error: 'unknown or unconfigured room' }), {
        status: 401,
        headers: { 'access-control-allow-origin': '*', 'content-type': 'application/json' },
      });
    }
    return handle(req);
  }

  private roomTokenFor(credential: string): string | undefined {
    if (this.allowedRoomTokens.has(credential)) return credential;
    return [...this.allowedRoomTokens]
      .filter(token => credential.startsWith(`${token}.`))
      .sort((a, b) => b.length - a.length)[0];
  }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    return env.PINS_ROOM.get(env.PINS_ROOM.idFromName('site')).fetch(req);
  },
};
