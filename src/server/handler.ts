import { markRead, qualifiesFor, reopen } from '../core/state';
import type { Capture, Comment, Edit, Pin, PinData, Rect, Segment } from '../core/types';
import { Hub, type HubEvent } from './hub';
import { newId, type DB, type Room, type Store } from './store';

export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export interface HandlerOptions {
  store: Store;
  hub: Hub;
  /** Static files served from the origin, e.g. { pins: <contents of pins.js> }. */
  assets?: Record<string, string>;
}

type Json = Record<string, any>;

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization, content-type',
  'access-control-allow-methods': 'GET, POST, PUT, PATCH, OPTIONS',
};
const SMALL_BODY = 1_000_000;
const IMAGE_BODY = 8_000_000;

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'content-type': 'application/json' } });

const empty = (status: number): Response => new Response(null, { status, headers: CORS });

function bearer(header: string | null): string {
  const m = /^Bearer (.+)$/.exec(header ?? '');
  if (!m) throw new HttpError(401, 'send Authorization: Bearer <token or auth_id>');
  return m[1];
}

async function readJson(req: Request, max: number): Promise<Json> {
  const text = await req.text();
  if (text.length > max) throw new HttpError(413, 'body too large');
  if (!text) return {};
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new HttpError(400, 'body must be JSON');
  }
  if (!value || typeof value !== 'object') throw new HttpError(400, 'body must be a JSON object');
  return value as Json;
}

function pickEdit(x: Json): Edit {
  if (typeof x?.property !== 'string' || !x.property) throw new HttpError(400, 'edit needs a property');
  return { property: x.property, from: String(x.from ?? ''), to: String(x.to ?? '') };
}

function pickCapture(x: Json): Capture {
  if (!x || typeof x.route !== 'string') throw new HttpError(400, 'pin data needs a route');
  return {
    route: x.route,
    ...(typeof x.browser === 'string' ? { browser: x.browser.slice(0, 80) } : {}),
    viewport: { w: Number(x.viewport?.w ?? 0), h: Number(x.viewport?.h ?? 0) },
    path: Array.isArray(x.path) ? (x.path as Segment[]) : [],
    full: {
      path: Array.isArray(x.full?.path) ? (x.full.path as Segment[]) : [],
      text: String(x.full?.text ?? ''),
    },
    text: String(x.text ?? x.full?.text ?? ''),
  };
}

function pickRect(x: Json): Rect {
  const r = { x: Number(x?.x), y: Number(x?.y), w: Number(x?.w), h: Number(x?.h) };
  if (![r.x, r.y, r.w, r.h].every(Number.isFinite)) throw new HttpError(400, 'bad rectangle');
  return r;
}

function pickPin(x: Json | undefined): PinData {
  if (!x) throw new HttpError(400, 'pin data is required');
  const kind = x.kind ?? 'element';
  if (kind !== 'element' && kind !== 'lasso' && kind !== 'screen') throw new HttpError(400, 'unknown pin kind');
  const cap = pickCapture(x);
  if (kind === 'element' && (cap.path.length === 0 || cap.full.path.length === 0)) {
    throw new HttpError(400, 'element pins need path and full.path');
  }
  let lasso: PinData['lasso'];
  if (kind === 'lasso') {
    const items: Json[] = Array.isArray(x.lasso?.items) ? x.lasso.items : [];
    if (items.length === 0) throw new HttpError(400, 'lasso pins need items');
    lasso = { outline: pickRect(x.lasso.outline), items: items.map(i => pickCapture(i)) };
  }
  const restore = x.restore && typeof x.restore.type === 'string'
    ? { type: x.restore.type as string, data: x.restore.data ?? null }
    : undefined;
  return { ...cap, kind, ...(lasso ? { lasso } : {}), ...(restore ? { restore } : {}) };
}

const sortedPins = (room: Room): Pin[] =>
  Object.values(room.pins).sort((a, b) => a.created.localeCompare(b.created) || a.id.localeCompare(b.id));

function findComment(room: Room, id: string): { pin: Pin; comment: Comment } | undefined {
  for (const pin of Object.values(room.pins)) {
    const comment = pin.comments.find(c => c.id === id);
    if (comment) return { pin, comment };
  }
  return undefined;
}

function makeComment(room: Room, parent: string | null, body: string, userId: number, at: string, edit?: Edit): Comment {
  const taken = new Set<string>();
  for (const p of Object.values(room.pins)) for (const c of p.comments) taken.add(c.id);
  const comment: Comment = {
    id: newId('c_', id => taken.has(id)),
    parent,
    author: userId,
    body,
    created: at,
    updatedAt: at,
    updatedBy: userId,
    rev: 1,
    read: { [String(userId)]: 1 },
  };
  if (edit) comment.edit = edit;
  return comment;
}

function newPin(db: DB, room: Room, data: PinData, now: string): Pin {
  const id = newId('pin_', x => Object.values(db.rooms).some(r => x in r.pins));
  const pin: Pin = { ...data, id, status: 'open', comments: [], created: now, updatedAt: now };
  room.pins[id] = pin;
  return pin;
}

/** Builds the request handler. It uses only web-standard APIs, so it runs in Node and in a Worker. */
export function createHandler(opts: HandlerOptions): (req: Request) => Promise<Response> {
  const { store, hub, assets = {} } = opts;

  function resolve(header: string | null): { roomId: string; userId: number | null } {
    const cred = bearer(header);
    const dot = cred.lastIndexOf('.');
    const room = store.findRoomByToken(dot === -1 ? cred : cred.slice(0, dot));
    if (!room) throw new HttpError(401, 'unknown token');
    if (dot === -1) return { roomId: room.id, userId: null };
    const memberId = cred.slice(dot + 1);
    if (!/^[1-9]\d*$/.test(memberId)) throw new HttpError(401, 'malformed auth_id');
    const userId = Number(memberId);
    if (!Number.isSafeInteger(userId)) throw new HttpError(401, 'malformed auth_id');
    if (!room.members.some(m => m.id === userId)) throw new HttpError(401, 'unknown auth_id');
    return { roomId: room.id, userId };
  }

  function member(header: string | null): { roomId: string; userId: number } {
    const s = resolve(header);
    if (s.userId === null) throw new HttpError(401, 'this route needs an auth_id, not the room token');
    return { roomId: s.roomId, userId: s.userId };
  }

  async function authUser(body: Json): Promise<Response> {
    const token = String(body.token ?? '');
    const room = store.findRoomByToken(token);
    if (!room) throw new HttpError(401, 'unknown token');
    const name = String(body.name ?? '').trim();
    if (!name || name.length > 64) throw new HttpError(400, 'name must be 1 to 64 characters');
    const key = name.toLowerCase();
    const who = await store.mutate(db => {
      const r = db.rooms[room.id];
      const existing = r.members.find(m => m.name.toLowerCase() === key);
      if (existing) return existing;
      const added = { id: r.nextUserId++, name };
      r.members.push(added);
      return added;
    });
    return json(200, { authId: `${token}.${who.id}`, userId: who.id, name: who.name });
  }

  function events(header: string | null): Response {
    const { roomId } = resolve(header);
    const enc = new TextEncoder();
    let off: () => void = () => {};
    let timer: ReturnType<typeof setInterval> | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (ev: HubEvent): void => {
          controller.enqueue(enc.encode(`event: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`));
        };
        off = hub.subscribe(roomId, send);
        timer = setInterval(() => controller.enqueue(enc.encode(': ping\n\n')), 20_000);
        (timer as unknown as { unref?: () => void }).unref?.();
        send({ event: 'ready', data: {} });
      },
      cancel() {
        off();
        if (timer) clearInterval(timer);
      },
    });
    return new Response(stream, {
      headers: { ...CORS, 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
    });
  }

  async function sync(header: string | null, body: Json): Promise<Response> {
    if (body.deliver) {
      const { roomId, userId } = member(header);
      await store.mutate(db => {
        for (const p of Object.values(db.rooms[roomId].pins)) markRead(p, userId);
      });
    }
    const { roomId } = resolve(header);
    const room = store.data.rooms[roomId];
    return json(200, { pins: sortedPins(room), members: room.members });
  }

  async function next(header: string | null, body: Json): Promise<Response> {
    const { roomId, userId } = member(header);
    const cursor = body.cursor === undefined ? undefined : String(body.cursor);
    const found = await store.mutate((db): Pin | null => {
      const desc = sortedPins(db.rooms[roomId]).reverse();
      let start = 0;
      if (cursor !== undefined) {
        const i = desc.findIndex(p => p.id === cursor);
        if (i < 0) throw new HttpError(400, 'unknown cursor');
        start = i + 1;
      }
      const pin = desc.slice(start).find(p => qualifiesFor(p, userId));
      if (!pin) return null;
      markRead(pin, userId);
      return pin;
    });
    if (!found) return empty(204);
    return json(200, { cursor: found.id, pin: found });
  }

  async function readPin(header: string | null, body: Json): Promise<Response> {
    const { roomId, userId } = member(header);
    const pinId = String(body.pinId ?? '');
    await store.mutate(db => {
      const pin = db.rooms[roomId].pins[pinId];
      if (!pin) throw new HttpError(404, 'no such pin');
      markRead(pin, userId);
    });
    return empty(204);
  }

  async function postComment(header: string | null, body: Json): Promise<Response> {
    const { roomId, userId } = member(header);
    const text = String(body.body ?? '').trim();
    if (!text) throw new HttpError(400, 'body is required');
    const edit = body.edit ? pickEdit(body.edit) : undefined;
    const data = body.pin ? pickPin(body.pin) : undefined;
    const pinId = body.pinId ? String(body.pinId) : undefined;
    const parentId = body.parent ? String(body.parent) : undefined;
    if (!parentId && !pinId && !data) throw new HttpError(400, 'need parent, pinId or pin');

    const out = await store.mutate((db, now) => {
      const room = db.rooms[roomId];
      let pin: Pin;
      let parent: string | null = null;
      if (parentId) {
        const hit = findComment(room, parentId);
        if (!hit) throw new HttpError(404, 'no such comment');
        pin = hit.pin;
        parent = hit.comment.id;
      } else if (pinId) {
        const found = room.pins[pinId];
        if (!found) throw new HttpError(404, 'no such pin');
        pin = found;
      } else {
        pin = newPin(db, room, data as PinData, now);
      }
      const comment = makeComment(room, parent, text, userId, now, edit);
      pin.comments.push(comment);
      pin.updatedAt = now;
      reopen(pin);
      return { pinId: pin.id, comment };
    });
    hub.publish(roomId, { event: 'changed', data: { pinId: out.pinId } });
    return json(201, out);
  }

  async function patchPin(header: string | null, pinId: string, body: Json): Promise<Response> {
    const { roomId, userId } = member(header);
    const status = body.status;
    if (status !== 'open' && status !== 'acknowledged' && status !== 'resolved' && status !== 'deleted') {
      throw new HttpError(400, 'status must be open, acknowledged, resolved or deleted');
    }
    const note = typeof body.note === 'string' ? body.note.trim() : '';
    const pin = await store.mutate((db, now) => {
      const room = db.rooms[roomId];
      const p = room.pins[pinId];
      if (!p) throw new HttpError(404, 'no such pin');
      if (note) {
        // The note lands 1ms before the resolution time, so it does not count as a later write.
        p.comments.push(makeComment(room, null, note, userId, new Date(Date.parse(now) - 1).toISOString()));
      }
      p.updatedAt = now;
      if (status === 'resolved') {
        p.status = 'resolved';
        p.resolved = { by: userId, at: now };
      } else {
        p.status = status;
        delete p.resolved;
      }
      if (status === 'deleted') {
        // Keep the tombstone (route, pruned path, text, thread) but drop matching and bulky data.
        p.full = { path: [], text: '' };
        delete p.lasso;
        delete p.restore;
      }
      return p;
    });
    hub.publish(roomId, { event: 'changed', data: { pinId } });
    return json(200, pin);
  }

  async function recapturePin(header: string | null, pinId: string, body: Json): Promise<Response> {
    const { roomId } = resolve(header);
    const data = pickPin(body);
    if (data.kind !== 'element') throw new HttpError(400, 'recapture needs an element pin');
    const pin = await store.mutate((db, now) => {
      const current = db.rooms[roomId].pins[pinId];
      if (!current) throw new HttpError(404, 'no such pin');
      if (current.kind !== 'element') throw new HttpError(400, 'only element pins can be recaptured');
      current.route = data.route;
      current.browser = data.browser;
      current.viewport = data.viewport;
      current.path = data.path;
      current.full = data.full;
      current.text = data.text;
      current.restore = data.restore;
      current.updatedAt = now;
      return current;
    });
    return json(200, pin);
  }

  async function patchComment(header: string | null, cid: string, body: Json): Promise<Response> {
    const { roomId, userId } = member(header);
    const text = String(body.body ?? '').trim();
    if (!text) throw new HttpError(400, 'body is required');
    const out = await store.mutate((db, now) => {
      const hit = findComment(db.rooms[roomId], cid);
      if (!hit) throw new HttpError(404, 'no such comment');
      const c = hit.comment;
      c.body = text;
      c.updatedAt = now;
      c.updatedBy = userId;
      c.rev += 1;
      c.read[String(userId)] = c.rev; // the editor has seen their own edit
      hit.pin.updatedAt = now;
      reopen(hit.pin);
      return { comment: c, pinId: hit.pin.id };
    });
    hub.publish(roomId, { event: 'changed', data: { pinId: out.pinId } });
    return json(200, out.comment);
  }

  async function requestShot(header: string | null, body: Json): Promise<Response> {
    const { roomId } = resolve(header);
    const pinId = String(body.pinId ?? '');
    const mode = body.mode;
    if (mode !== 'page' && mode !== 'component') throw new HttpError(400, 'mode is page or component');
    const pin = store.data.rooms[roomId].pins[pinId];
    if (!pin) throw new HttpError(404, 'no such pin');
    const requestId = hub.openShot(roomId);
    const listeners = hub.publish(roomId, { event: 'screenshot', data: { requestId, pinId, mode, pin } });
    return json(202, { requestId, listeners });
  }

  function getShot(header: string | null, id: string): Response {
    const { roomId } = resolve(header);
    const s = hub.shot(id, roomId);
    if (!s) throw new HttpError(404, 'no such screenshot request, or it expired');
    if (s.status === 'pending') return json(202, { status: 'pending' });
    return json(200, { dataUrl: s.dataUrl });
  }

  function putShot(header: string | null, id: string, body: Json): Response {
    const { roomId } = resolve(header);
    const dataUrl = String(body.dataUrl ?? '');
    if (!/^data:image\/(png|jpeg);base64,/.test(dataUrl)) throw new HttpError(400, 'dataUrl must be a PNG or JPEG data URL');
    if (!hub.fulfil(id, roomId, dataUrl)) throw new HttpError(404, 'no such screenshot request, or it expired');
    return empty(204);
  }

  async function dispatch(req: Request, path: string): Promise<Response> {
    const m = req.method;
    const auth = req.headers.get('authorization');
    if (m === 'GET' && path === '/api/health') return json(200, { ok: true });
    if (m === 'GET' && path === '/pins.js' && assets.pins) {
      return new Response(assets.pins, { headers: { ...CORS, 'content-type': 'text/javascript', 'cache-control': 'no-cache' } });
    }
    if (m === 'POST' && path === '/api/auth') return authUser(await readJson(req, SMALL_BODY));
    if (m === 'GET' && path === '/api/events') return events(auth);
    if (m === 'POST' && path === '/api/sync') return sync(auth, await readJson(req, SMALL_BODY));
    if (m === 'POST' && path === '/api/next') return next(auth, await readJson(req, SMALL_BODY));
    if (m === 'POST' && path === '/api/read') return readPin(auth, await readJson(req, SMALL_BODY));
    if (m === 'POST' && path === '/api/comments') return postComment(auth, await readJson(req, SMALL_BODY));
    if (m === 'POST' && path === '/api/screenshots') return requestShot(auth, await readJson(req, SMALL_BODY));
    let hit = /^\/api\/pins\/([\w-]+)$/.exec(path);
    if (m === 'PATCH' && hit) return patchPin(auth, hit[1], await readJson(req, SMALL_BODY));
    hit = /^\/api\/pins\/([\w-]+)\/capture$/.exec(path);
    if (m === 'PUT' && hit) return recapturePin(auth, hit[1], await readJson(req, SMALL_BODY));
    hit = /^\/api\/comments\/([\w-]+)$/.exec(path);
    if (m === 'PATCH' && hit) return patchComment(auth, hit[1], await readJson(req, SMALL_BODY));
    hit = /^\/api\/screenshots\/([\w-]+)$/.exec(path);
    if (hit && m === 'GET') return getShot(auth, hit[1]);
    if (hit && m === 'POST') return putShot(auth, hit[1], await readJson(req, IMAGE_BODY));
    throw new HttpError(404, 'no such route');
  }

  return async (req: Request): Promise<Response> => {
    try {
      if (req.method === 'OPTIONS') return empty(204);
      return await dispatch(req, new URL(req.url).pathname);
    } catch (err) {
      if (err instanceof HttpError) return json(err.status, { error: err.message });
      console.error(err);
      return json(500, { error: 'internal error' });
    }
  };
}
