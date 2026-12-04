import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Pin } from '../core/types';
import type { DB as ServerDB, Persistence, Room } from './store';

async function writeAtomic(file: string, contents: string): Promise<void> {
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, contents);
    await rename(tmp, file);
  } finally {
    await unlink(tmp).catch(() => undefined);
  }
}

/** Persists the database as one JSON file, written through a temp file. */
export function filePersistence(file: string): Persistence {
  return {
    async load(): Promise<ServerDB | undefined> {
      try {
        return JSON.parse(await readFile(file, 'utf8')) as ServerDB;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw err;
      }
    },
    async save(db: ServerDB): Promise<void> {
      await writeAtomic(file, JSON.stringify(db));
    },
  };
}

interface RoomFile extends Omit<Room, 'pins'> { pinIds: string[] }

/** Persists room metadata and one JSON file per pin in a directory such as `.pins/`. */
export function directoryPersistence(dir: string, legacyFile?: string): Persistence {
  const pinPath = (id: string): string => {
    if (!/^[\w-]+$/.test(id)) throw new Error(`bad pin id: ${id}`);
    return join(dir, `${id}.json`);
  };
  const writeJson = async (file: string, value: unknown): Promise<void> => {
    const json = JSON.stringify(value, null, 2);
    try {
      if (await readFile(file, 'utf8') === json) return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    await writeAtomic(file, json);
  };
  const save = async (db: ServerDB): Promise<void> => {
    await mkdir(dir, { recursive: true });
    const roomFiles: RoomFile[] = [];
    const writtenIds = new Set<string>();
    for (const room of Object.values(db.rooms)) {
      const pinIds = Object.keys(room.pins);
      roomFiles.push({ id: room.id, token: room.token, members: room.members, nextUserId: room.nextUserId, pinIds });
      for (const pin of Object.values(room.pins)) {
        if (writtenIds.has(pin.id)) throw new Error(`duplicate pin id across rooms: ${pin.id}`);
        writtenIds.add(pin.id);
        await writeJson(pinPath(pin.id), pin);
      }
    }
    await writeJson(join(dir, '_rooms.json'), roomFiles);
  };
  return {
    async load(): Promise<ServerDB | undefined> {
      let rooms: RoomFile[];
      try {
        rooms = JSON.parse(await readFile(join(dir, '_rooms.json'), 'utf8')) as RoomFile[];
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        if (legacyFile) {
          try {
            const legacy = JSON.parse(await readFile(legacyFile, 'utf8')) as ServerDB;
            await save(legacy);
            return legacy;
          }
          catch (legacyErr) {
            if ((legacyErr as NodeJS.ErrnoException).code !== 'ENOENT') throw legacyErr;
          }
        }
        return undefined;
      }
      const db: ServerDB = { rooms: {} };
      for (const { pinIds, ...room } of rooms) {
        const pins: Record<string, Pin> = {};
        for (const id of pinIds) {
          try { pins[id] = JSON.parse(await readFile(pinPath(id), 'utf8')) as Pin; }
          catch (err) {
            if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
              throw new Error(`room ${room.id} refers to missing pin file ${id}.json`);
            }
            throw err;
          }
        }
        db.rooms[room.id] = { ...room, pins };
      }
      return db;
    },
    save,
  };
}

/** Adapts a web-standard handler to node:http. Streams responses, so SSE works. */
export function toNodeListener(handle: (req: Request) => Promise<Response>) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (Array.isArray(v)) for (const x of v) headers.append(k, x);
        else if (v !== undefined) headers.set(k, v);
      }
      const method = req.method ?? 'GET';
      const init: RequestInit = { method, headers };
      if (chunks.length && method !== 'GET' && method !== 'HEAD') {
        init.body = new Uint8Array(Buffer.concat(chunks));
      }
      const response = await handle(new Request(`http://${req.headers.host ?? 'localhost'}${req.url ?? '/'}`, init));
      const out: Record<string, string> = {};
      response.headers.forEach((v, k) => { out[k] = v; });
      res.writeHead(response.status, out);
      if (!response.body) {
        res.end();
        return;
      }
      const reader = response.body.getReader();
      res.on('close', () => { void reader.cancel().catch(() => undefined); });
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(value);
      }
      res.end();
    } catch (err) {
      console.error(err);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  };
}

export { createServer };
