import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '../node/client';
import { createHandler } from '../server/handler';
import { Hub } from '../server/hub';
import { filePersistence, toNodeListener } from '../server/node';
import { Store } from '../server/store';

export interface Harness {
  token: string;
  base: string;
  api: Client;
  file: string;
  store: Store;
  close: () => Promise<void>;
}

/** A real server on an ephemeral port, backed by a temp file. */
export async function harness(): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), 'pins-test-'));
  const file = join(dir, 'db.json');
  const store = await Store.create(filePersistence(file));
  const token = await store.createRoom();
  const handle = createHandler({ store, hub: new Hub(), assets: { pins: 'window.__pins = true;' } });
  const server: Server = createServer(toNodeListener(handle));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;
  return {
    token,
    base,
    file,
    store,
    api: new Client(base),
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    },
  };
}

export async function login(h: Harness, name: string): Promise<string> {
  const res = await h.api.request<{ authId: string }>('POST', '/api/auth', undefined, { token: h.token, name });
  return res!.authId;
}

export const tick = (ms = 10): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/** Fails a test instead of hanging when a promise never settles. */
export function withTimeout<T>(p: Promise<T>, ms = 3000): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error('timed out')), ms)),
  ]);
}
