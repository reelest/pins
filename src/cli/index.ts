#!/usr/bin/env node
import { join, resolve } from 'node:path';
import type { Comment, Pin, Viewport } from '../core/types';
import type { Summary } from '../core/matcher';
import { ApiError, Client } from '../node/client';
import { loadConfig } from '../node/config';
import { LocalStore } from '../node/local-store';

class UsageError extends Error {}

const BOOLEAN_FLAGS = new Set(['sync']);
type Flags = Map<string, string | true>;

const USAGE = `usage:
  pins list [--status s] [--sync [--as <auth_id>]]
  pins show <pin_id>
  pins sync
  pins next <auth_id> [--cursor <c>]  # wait for the next eligible pin
  pins read <auth_id> <pin_id>
  pins check <pin_id>
  pins capture <route> <selector> [--viewport WxH]
  pins auth <token> "<name>"
  pins comment <auth_id> (--thread <cid> | --pin <data>) "<text>"
  pins update <auth_id> <pin_id> --status open|acknowledged|resolved|deleted ["<note>"]
  pins update <auth_id> --comment <cid> "<text>"
  pins screenshot <pin_id> page|component`;

function parse(argv: string[]): { pos: string[]; flags: Flags } {
  const pos: string[] = [];
  const flags: Flags = new Map();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      pos.push(arg);
      continue;
    }
    const name = arg.slice(2);
    if (BOOLEAN_FLAGS.has(name)) {
      flags.set(name, true);
      continue;
    }
    const value = argv[++i];
    if (value === undefined) throw new UsageError(`--${name} needs a value`);
    flags.set(name, value);
  }
  return { pos, flags };
}

const flag = (flags: Flags, name: string): string | undefined => {
  const v = flags.get(name);
  return typeof v === 'string' ? v : undefined;
};

const need = (value: string | undefined, what: string): string => {
  if (!value) throw new UsageError(`missing ${what}`);
  return value;
};

const must = <T>(value: T | undefined): T => {
  if (value === undefined) throw new Error('server returned no content');
  return value;
};

const print = (value: unknown): void => console.log(JSON.stringify(value, null, 2));
const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

interface SseCursor {
  reader: ReadableStreamDefaultReader<Uint8Array>;
  decoder: TextDecoder;
  buffer: string;
}

interface SseEvent { event: string }

async function readSseEvent(cursor: SseCursor): Promise<SseEvent | undefined> {
  for (;;) {
    const boundary = cursor.buffer.indexOf('\n\n');
    if (boundary >= 0) {
      const frame = cursor.buffer.slice(0, boundary);
      cursor.buffer = cursor.buffer.slice(boundary + 2);
      let event = 'message';
      let hasData = false;
      for (const line of frame.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) hasData = true;
      }
      if (hasData) return { event };
      continue;
    }
    const { done, value } = await cursor.reader.read();
    if (done) return undefined;
    cursor.buffer += cursor.decoder.decode(value, { stream: true });
  }
}

async function openEventStream(server: string, auth: string): Promise<SseCursor> {
  const response = await fetch(`${server.replace(/\/$/, '')}/api/events`, {
    headers: { authorization: `Bearer ${auth}` },
  });
  if (!response.ok) throw new Error(`event stream failed: ${response.statusText}`);
  if (!response.body) throw new Error('event stream has no body');
  const cursor: SseCursor = { reader: response.body.getReader(), decoder: new TextDecoder(), buffer: '' };
  for (;;) {
    const event = await readSseEvent(cursor);
    if (!event) throw new Error('event stream closed before ready');
    if (event.event === 'ready') return cursor;
  }
}

async function waitForChange(cursor: SseCursor): Promise<boolean> {
  for (;;) {
    const event = await readSseEvent(cursor);
    if (!event) return false;
    if (event.event === 'changed') return true;
  }
}

async function closeEventStream(cursor: SseCursor): Promise<void> {
  await cursor.reader.cancel().catch(() => undefined);
}

const fail = (msg: string): number => {
  console.error(`pins: ${msg}`);
  return 1;
};

function parseViewport(spec: string | undefined): Viewport {
  if (spec === undefined) return { w: 1280, h: 800 };
  const m = /^(\d+)x(\d+)$/.exec(spec);
  if (!m) throw new UsageError('--viewport wants WxH, e.g. 390x844');
  return { w: Number(m[1]), h: Number(m[2]) };
}

/** Playwright is an optional peer. Its name is held in a variable so tsc does not resolve it. */
async function inBrowser<T>(site: string, route: string, viewport: Viewport, run: (page: any) => Promise<T>): Promise<T> {
  const name: string = 'playwright';
  let pw: any;
  try {
    pw = await import(name);
  } catch {
    throw new Error('check and capture need Playwright: npm i playwright && npx playwright install chromium');
  }
  const browser = await pw.chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: viewport.w, height: viewport.h } });
    await page.goto(new URL(route, site).toString(), { waitUntil: 'load' });
    await page.addScriptTag({ path: process.env.PINS_BUNDLE ?? join(__dirname, '..', 'pins.js') });
    return await run(page);
  } finally {
    await browser.close();
  }
}

/** Pulls pins and member names into .pins/. `deliver` marks their comments as read for this user. */
async function pull(api: Client, local: LocalStore, auth: string, deliver = false): Promise<number> {
  const res = await api.request<{ pins: Pin[]; members: { id: number; name: string }[] }>(
    'POST', '/api/sync', auth, { deliver },
  );
  const pins = res?.pins ?? [];
  await local.replaceAll(pins);
  await local.saveMembers(res?.members ?? []);
  return pins.length;
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  const { pos, flags } = parse(rest);
  const cwd = process.cwd();
  const cfg = await loadConfig(cwd);
  const api = new Client(cfg.server);
  const local = new LocalStore(resolve(process.env.PINS_DIR ?? join(cwd, '.pins')));
  const token = (): string => need(cfg.token, 'token (set it in .pinsrc or PINS_TOKEN)');
  const site = (): string => need(cfg.site, 'site (set it in .pinsrc or PINS_SITE)');

  switch (cmd) {
    case 'auth': {
      const res = must(await api.request<{ authId: string }>('POST', '/api/auth', undefined, {
        token: need(pos[0], 'token'),
        name: need(pos[1], 'name'),
      }));
      console.log(res.authId);
      return 0;
    }

    case 'list': {
      const asAuth = flag(flags, 'as');
      if (flags.has('sync')) await pull(api, local, asAuth ?? token(), asAuth !== undefined);
      const status = flag(flags, 'status');
      print((await local.list()).filter(p => status === undefined || p.status === status));
      return 0;
    }

    case 'show': {
      const pin = await local.load(need(pos[0], 'pin id'));
      if (!pin) return fail('no such pin in .pins/ (try pins sync)');
      print(pin);
      return 0;
    }

    case 'sync': {
      print({ pins: await pull(api, local, token()) });
      return 0;
    }

    case 'next': {
      const auth = need(pos[0], 'auth_id');
      let cursor = flag(flags, 'cursor');
      for (;;) {
        const events = await openEventStream(cfg.server, auth);
        let res: { cursor: string; pin: Pin } | undefined;
        try {
          // Subscribe first, then check, so a pin arriving between the check and wait is not missed.
          res = await api.request<{ cursor: string; pin: Pin }>('POST', '/api/next', auth, { cursor });
        } catch (err) {
          await closeEventStream(events);
          throw err;
        }
        if (!res) {
          const changed = await waitForChange(events);
          await closeEventStream(events);
          if (changed) cursor = undefined;
          if (!changed) await sleep(1000);
          continue;
        }
        await closeEventStream(events);
        await pull(api, local, auth);
        print(res);
        return 0;
      }
    }

    case 'read': {
      const auth = need(pos[0], 'auth_id');
      await api.request('POST', '/api/read', auth, { pinId: need(pos[1], 'pin id') });
      await pull(api, local, auth);
      return 0;
    }

    case 'check': {
      const id = need(pos[0], 'pin id');
      await pull(api, local, token());
      const pin = await local.load(id);
      if (!pin) return fail(`no pin ${id}`);
      const result = await inBrowser<Summary>(site(), pin.route, pin.viewport, page =>
        page.evaluate((p: Pin) => (window as any).Pins.check(document, p), pin));
      print(result);
      return result.stale ? 3 : 0;
    }

    case 'capture': {
      const route = need(pos[0], 'route');
      const selector = need(pos[1], 'selector');
      const viewport = parseViewport(flag(flags, 'viewport'));
      const data = await inBrowser(site(), route, viewport, page =>
        page.evaluate(
          ([sel, meta]: [string, { route: string; viewport: Viewport }]) =>
            (window as any).Pins.captureBySelector(document, sel, meta),
          [selector, { route, viewport }],
        ));
      print(data);
      return 0;
    }

    case 'comment': {
      const auth = need(pos[0], 'auth_id');
      const text = need(pos[1], 'text');
      const thread = flag(flags, 'thread');
      const pinData = flag(flags, 'pin');
      const body: Record<string, unknown> = { body: text };
      if (thread !== undefined) {
        body.parent = thread;
      } else if (pinData !== undefined) {
        const data = JSON.parse(pinData) as Partial<Pin>;
        if (data.id) body.pinId = data.id;
        else body.pin = data;
      } else {
        throw new UsageError('comment needs --thread <cid> or --pin <data>');
      }
      const res = must(await api.request<{ pinId: string; comment: Comment }>('POST', '/api/comments', auth, body));
      await pull(api, local, auth);
      print(res);
      return 0;
    }

    case 'update': {
      const auth = need(pos[0], 'auth_id');
      const commentId = flag(flags, 'comment');
      if (commentId !== undefined) {
        const res = must(await api.request<Comment>(
          'PATCH', `/api/comments/${encodeURIComponent(commentId)}`, auth, { body: need(pos[1], 'text') },
        ));
        await pull(api, local, auth);
        print(res);
        return 0;
      }
      const status = need(flag(flags, 'status'), '--status open|acknowledged|resolved|deleted');
      if (status !== 'open' && status !== 'acknowledged' && status !== 'resolved' && status !== 'deleted') {
        throw new UsageError('--status must be open, acknowledged, resolved or deleted');
      }
      const pinId = need(pos[1], 'pin id');
      const res = must(await api.request<Pin>(
        'PATCH', `/api/pins/${encodeURIComponent(pinId)}`, auth, { status, note: pos[2] },
      ));
      await pull(api, local, auth);
      print(res);
      return 0;
    }

    case 'screenshot': {
      const pinId = need(pos[0], 'pin id');
      const mode = need(pos[1], 'page|component');
      if (mode !== 'page' && mode !== 'component') throw new UsageError('mode is page or component');
      const req = must(await api.request<{ requestId: string }>('POST', '/api/screenshots', token(), { pinId, mode }));
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const r = await api.request<{ dataUrl?: string }>('GET', `/api/screenshots/${req.requestId}`, token());
        if (r?.dataUrl) {
          const base64 = r.dataUrl.slice(r.dataUrl.indexOf(',') + 1);
          print({ file: await local.saveImage(`${pinId}.${mode}.png`, Buffer.from(base64, 'base64')) });
          return 0;
        }
        await sleep(250);
      }
      return fail('no open tab on the pin\'s route answered within 10 seconds');
    }

    default:
      console.error(USAGE);
      return 1;
  }
}

main(process.argv.slice(2))
  .then(code => {
    process.exitCode = code;
  })
  .catch(err => {
    if (err instanceof ApiError || err instanceof UsageError || err instanceof Error) {
      console.error(`pins: ${err.message}`);
    } else {
      console.error(`pins: ${String(err)}`);
    }
    process.exitCode = 1;
  });
