import { execFile } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { harness, tick } from './harness';

const execFileP = promisify(execFile);
const CLI = join(__dirname, '..', 'cli', 'index.js');

test('the pins CLI runs a full review round trip, with two agents', async () => {
  const h = await harness();
  const dir = await mkdtemp(join(tmpdir(), 'pins-cli-'));
  const env = {
    ...process.env,
    PINS_SERVER: h.base,
    PINS_TOKEN: h.token,
    PINS_DIR: join(dir, '.pins'),
  };
  const run = async (...args: string[]): Promise<{ code: number; out: string; err: string }> => {
    try {
      const { stdout, stderr } = await execFileP(process.execPath, [CLI, ...args], { cwd: dir, env });
      return { code: 0, out: stdout, err: stderr };
    } catch (err) {
      const e = err as { code?: number; stdout?: string; stderr?: string };
      return { code: typeof e.code === 'number' ? e.code : 1, out: e.stdout ?? '', err: e.stderr ?? '' };
    }
  };

  try {
    const sam = (await run('auth', h.token, 'Sam')).out.trim();
    const agentA = (await run('auth', h.token, 'Agent A')).out.trim();
    const agentB = (await run('auth', h.token, 'Agent B')).out.trim();
    assert.ok(sam.startsWith(h.token) && agentA !== agentB);

    const pinData = JSON.stringify({
      route: '/pricing',
      viewport: { w: 1280, h: 800 },
      path: [{ tag: '*', id: 'cta' }],
      full: { path: [{ tag: 'body', pos: 1 }, { tag: 'button', id: 'cta', pos: 2 }], text: 'Start free trial' },
      text: 'Start free trial',
    });

    const made = await run('comment', sam, '--pin', pinData, 'change this button to red');
    assert.equal(made.code, 0);
    const { pinId, comment } = JSON.parse(made.out) as { pinId: string; comment: { id: string } };

    const first = await run('next', agentA);
    assert.equal(first.code, 0);
    assert.equal((JSON.parse(first.out) as { pin: { id: string } }).pin.id, pinId);

    const other = await run('next', agentB);
    assert.equal(other.code, 0, 'agent B has its own read state');

    let waitingSettled = false;
    const waiting = run('next', agentA).finally(() => { waitingSettled = true; });
    await tick(100);
    assert.equal(waitingSettled, false, 'pins next waits when no new pin is eligible');
    const resolved = await run('update', agentA, pinId, '--status', 'resolved', 'made it red');
    assert.equal(resolved.code, 0, resolved.err);

    await tick(10);
    assert.equal((await run('comment', sam, '--thread', comment.id, 'still looks orange')).code, 0);
    const back = await waiting;
    assert.equal(back.code, 0, back.err);
    assert.equal((JSON.parse(back.out) as { pin: { status: string } }).pin.status, 'open');

    const listed = await run('list', '--sync');
    assert.equal(listed.code, 0);
    assert.equal((JSON.parse(listed.out) as unknown[]).length, 1);
  } finally {
    await h.close();
    await rm(dir, { recursive: true, force: true });
  }
});
