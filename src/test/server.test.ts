import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ApiError } from '../node/client';
import { filePersistence } from '../server/node';
import { Store } from '../server/store';
import type { Pin } from '../core/types';
import { harness, login, tick, withTimeout, type Harness } from './harness';

const pinBody = (text: string) => ({
  route: '/pricing',
  viewport: { w: 1280, h: 800 },
  path: [{ tag: '*', id: 'cta' }],
  full: { path: [{ tag: 'body', pos: 1 }, { tag: 'button', id: 'cta', pos: 2 }], text },
  text,
});

async function pinFrom(h: Harness, auth: string, text: string) {
  const res = await h.api.request<{ pinId: string; comment: { id: string } }>(
    'POST', '/api/comments', auth, { body: text, pin: pinBody(text) },
  );
  return res!;
}

const next = (h: Harness, auth: string, cursor?: string) =>
  h.api.request<{ cursor: string; pin: Pin }>('POST', '/api/next', auth, cursor ? { cursor } : {});

/** Reads SSE frames until one with the given event name arrives. */
async function readEvent(reader: ReadableStreamDefaultReader<Uint8Array>, name: string): Promise<any> {
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) throw new Error('stream ended');
    buf += dec.decode(value, { stream: true });
    let cut: number;
    while ((cut = buf.indexOf('\n\n')) >= 0) {
      const frame = buf.slice(0, cut);
      buf = buf.slice(cut + 2);
      const ev = /^event: (.+)$/m.exec(frame)?.[1];
      const data = /^data: (.+)$/m.exec(frame)?.[1];
      if (ev === name && data) return JSON.parse(data);
    }
  }
}

test('auth returns the same id for the same name, ignoring case and spaces', async () => {
  const h = await harness();
  try {
    const a = await h.api.request<{ authId: string; userId: number }>('POST', '/api/auth', undefined, { token: h.token, name: 'Sam' });
    const b = await h.api.request<{ authId: string; userId: number }>('POST', '/api/auth', undefined, { token: h.token, name: '  sam ' });
    assert.equal(a!.userId, b!.userId);
    assert.equal(a!.authId, b!.authId);
    assert.ok(a!.authId.startsWith(`${h.token}.`));
  } finally {
    await h.close();
  }
});

test('an unknown token is refused, and the room token cannot write', async () => {
  const h = await harness();
  try {
    await assert.rejects(
      h.api.request('POST', '/api/auth', undefined, { token: 'nope', name: 'x' }),
      (e: unknown) => e instanceof ApiError && e.status === 401,
    );
    await assert.rejects(
      h.api.request('POST', '/api/comments', h.token, { body: 'hi', pinId: 'pin_none' }),
      (e: unknown) => e instanceof ApiError && e.status === 401,
    );
  } finally {
    await h.close();
  }
});

test('sync requires a valid room credential and room tokens read only their room', async () => {
  const h = await harness();
  try {
    await assert.rejects(
      h.api.request('POST', '/api/sync', undefined, {}),
      (e: unknown) => e instanceof ApiError && e.status === 401,
    );
    await assert.rejects(
      h.api.request('POST', '/api/sync', 'not-a-room-token', {}),
      (e: unknown) => e instanceof ApiError && e.status === 401,
    );

    const secondToken = await h.store.createRoom();
    const firstAuth = await login(h, 'First room member');
    const secondAuth = (await h.api.request<{ authId: string }>(
      'POST', '/api/auth', undefined, { token: secondToken, name: 'Second room member' },
    ))!.authId;
    const firstPin = await pinFrom(h, firstAuth, 'first room only');
    const secondPin = await h.api.request<{ pinId: string }>(
      'POST', '/api/comments', secondAuth, { body: 'second room only', pin: pinBody('second room only') },
    );

    const firstRoom = await h.api.request<{ pins: Pin[] }>('POST', '/api/sync', h.token, {});
    const secondRoom = await h.api.request<{ pins: Pin[] }>('POST', '/api/sync', secondToken, {});
    assert.deepEqual(firstRoom!.pins.map(p => p.id), [firstPin.pinId]);
    assert.deepEqual(secondRoom!.pins.map(p => p.id), [secondPin!.pinId]);

    await assert.rejects(
      h.api.request('POST', '/api/read', firstAuth, { pinId: secondPin!.pinId }),
      (e: unknown) => e instanceof ApiError && e.status === 404,
    );
  } finally {
    await h.close();
  }
});

test('malformed and cross-room auth_ids are refused', async () => {
  const h = await harness();
  try {
    const secondToken = await h.store.createRoom();
    const firstAuth = await login(h, 'First room member');
    await assert.rejects(
      h.api.request('POST', '/api/next', `${h.token}.`, {}),
      (e: unknown) => e instanceof ApiError && e.status === 401,
    );
    await assert.rejects(
      h.api.request('POST', '/api/next', `${h.token}.1.2`, {}),
      (e: unknown) => e instanceof ApiError && e.status === 401,
    );
    await assert.rejects(
      h.api.request('POST', '/api/next', `${h.token}.999`, {}),
      (e: unknown) => e instanceof ApiError && e.status === 401,
    );
    await assert.rejects(
      h.api.request('POST', '/api/next', firstAuth.replace(h.token, secondToken), {}),
      (e: unknown) => e instanceof ApiError && e.status === 401,
    );
  } finally {
    await h.close();
  }
});

test('two agents each receive a pin once, independently', async () => {
  const h = await harness();
  try {
    const sam = await login(h, 'Sam');
    const agentA = await login(h, 'Agent A');
    const agentB = await login(h, 'Agent B');
    const made = await pinFrom(h, sam, 'make it red');

    assert.equal((await next(h, agentA))!.pin.id, made.pinId);
    assert.equal(await next(h, agentA), undefined, 'agent A is not sent it twice');
    assert.equal((await next(h, agentB))!.pin.id, made.pinId, 'agent B still gets its own copy');
  } finally {
    await h.close();
  }
});

test('next pages back through pins with a cursor', async () => {
  const h = await harness();
  try {
    const sam = await login(h, 'Sam');
    const agent = await login(h, 'Agent');
    const a = await pinFrom(h, sam, 'first');
    await tick();
    const b = await pinFrom(h, sam, 'second');
    assert.equal((await next(h, agent))!.pin.id, b.pinId);
    assert.equal((await next(h, agent, b.pinId))!.pin.id, a.pinId);
    assert.equal(await next(h, agent, a.pinId), undefined);
  } finally {
    await h.close();
  }
});

test('deleting a pin keeps its thread, drops match data and hides it from next', async () => {
  const h = await harness();
  try {
    const sam = await login(h, 'Sam');
    const agent = await login(h, 'Agent');
    const made = await pinFrom(h, sam, 'delete me');
    assert.equal((await next(h, agent))!.pin.id, made.pinId);
    await h.api.request('PATCH', `/api/pins/${made.pinId}`, sam, { status: 'deleted' });

    const synced = await h.api.request<{ pins: Pin[] }>('POST', '/api/sync', sam, {});
    const pin = synced!.pins.find(p => p.id === made.pinId)!;
    assert.equal(pin.status, 'deleted');
    assert.deepEqual(pin.full, { path: [], text: '' });
    assert.equal(pin.lasso, undefined);
    assert.equal(pin.restore, undefined);
    assert.deepEqual(pin.path, pinBody('delete me').path);
    assert.equal(pin.text, 'delete me');
    assert.equal(pin.comments.length, 1);
    assert.equal(await next(h, agent), undefined, 'a deleted pin is never handed to an agent');

    await h.api.request('POST', '/api/comments', sam, { body: 'still deleted', pinId: made.pinId });
    const after = await h.api.request<{ pins: Pin[] }>('POST', '/api/sync', sam, {});
    assert.equal(after!.pins.find(p => p.id === made.pinId)!.status, 'deleted');
  } finally {
    await h.close();
  }
});

test('a reviewer edit brings a read pin back to the agent', async () => {
  const h = await harness();
  try {
    const sam = await login(h, 'Sam');
    const agent = await login(h, 'Agent');
    const made = await pinFrom(h, sam, 'make it red');
    await next(h, agent);
    assert.equal(await next(h, agent), undefined);
    await h.api.request('PATCH', `/api/comments/${made.comment.id}`, sam, { body: 'make it red, bigger' });
    assert.equal((await next(h, agent))!.pin.id, made.pinId);
  } finally {
    await h.close();
  }
});

test('sync with deliver marks the caller\'s pins as read, and nobody else\'s', async () => {
  const h = await harness();
  try {
    const sam = await login(h, 'Sam');
    const agentA = await login(h, 'Agent A');
    const agentB = await login(h, 'Agent B');
    const made = await pinFrom(h, sam, 'hi');
    await h.api.request('POST', '/api/sync', agentA, { deliver: true });
    assert.equal(await next(h, agentA), undefined);
    assert.equal((await next(h, agentB))!.pin.id, made.pinId);
  } finally {
    await h.close();
  }
});

test('a rejected request leaves the stored data unchanged', async () => {
  const h = await harness();
  try {
    const sam = await login(h, 'Sam');
    const agent = await login(h, 'Agent');
    await pinFrom(h, sam, 'one');
    const before = JSON.stringify(h.store.data);
    await assert.rejects(next(h, agent, 'pin_missing'), (e: unknown) => e instanceof ApiError && e.status === 400);
    assert.equal(JSON.stringify(h.store.data), before);
  } finally {
    await h.close();
  }
});

test('the store writes to disk and reloads the same data', async () => {
  const h = await harness();
  try {
    const sam = await login(h, 'Sam');
    await pinFrom(h, sam, 'hi');
    const reloaded = await Store.create(filePersistence(h.file));
    const room = Object.values(reloaded.data.rooms)[0];
    assert.equal(Object.keys(room.pins).length, 1);
    assert.equal(room.members[0].name, 'Sam');
  } finally {
    await h.close();
  }
});

test('CORS preflight is answered so a live site can call the server', async () => {
  const h = await harness();
  try {
    const res = await fetch(`${h.base}/api/comments`, { method: 'OPTIONS' });
    assert.equal(res.status, 204);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
  } finally {
    await h.close();
  }
});

test('a screenshot request reaches the open event stream and the answer comes back', async () => {
  const h = await harness();
  try {
    const sam = await login(h, 'Sam');
    const made = await pinFrom(h, sam, 'look here');
    const stream = await fetch(`${h.base}/api/events`, { headers: { authorization: `Bearer ${h.token}` } });
    const reader = stream.body!.getReader();

    const shot = await h.api.request<{ requestId: string; listeners: number }>(
      'POST', '/api/screenshots', h.token, { pinId: made.pinId, mode: 'page' },
    );
    assert.equal(shot!.listeners, 1);
    const ev = await withTimeout(readEvent(reader, 'screenshot'));
    assert.equal(ev.requestId, shot!.requestId);

    const dataUrl = 'data:image/png;base64,iVBORw0KGgo=';
    await h.api.request('POST', `/api/screenshots/${ev.requestId}`, h.token, { dataUrl });
    const got = await h.api.request<{ dataUrl: string }>('GET', `/api/screenshots/${ev.requestId}`, h.token);
    assert.equal(got!.dataUrl, dataUrl);
    await reader.cancel();
  } finally {
    await h.close();
  }
});
