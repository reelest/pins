import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isUnread, markRead, qualifiesFor, reopen, unreadCount } from '../core/state';
import type { Comment, Pin } from '../core/types';

const AGENT_A = 1;
const AGENT_B = 2;
const SAM = 3;
const T = (s: number): string => new Date(Date.UTC(2026, 11, 4, 10, 0, s)).toISOString();

function comment(p: Partial<Comment> & { id: string; author: number }): Comment {
  return {
    parent: null,
    body: 'x',
    created: T(0),
    updatedAt: T(0),
    updatedBy: p.author,
    rev: 1,
    read: { [String(p.author)]: 1 },
    ...p,
  } as Comment;
}

function pin(comments: Comment[], extra: Partial<Pin> = {}): Pin {
  return {
    id: 'pin_1', kind: 'element', route: '/', viewport: { w: 1, h: 1 }, path: [], full: { path: [], text: '' },
    text: '', status: 'open', comments, created: T(0), updatedAt: T(0), ...extra,
  } as Pin;
}

test('a reviewer comment is unread for the agent, and read by its author', () => {
  const c = comment({ id: 'c1', author: SAM, updatedAt: T(1) });
  assert.equal(isUnread(c, AGENT_A), true);
  assert.equal(isUnread(c, SAM), false);
});

test('read state is per user: one agent reading does not hide the pin from another', () => {
  const p = pin([comment({ id: 'c1', author: SAM, updatedAt: T(1) })]);
  assert.equal(qualifiesFor(p, AGENT_A), true);
  assert.equal(qualifiesFor(p, AGENT_B), true);
  markRead(p, AGENT_A);
  assert.equal(qualifiesFor(p, AGENT_A), false);
  assert.equal(qualifiesFor(p, AGENT_B), true);
  assert.equal(unreadCount(p, AGENT_B), 1);
  assert.equal(unreadCount(p, AGENT_A), 0);
});

test('an agent reply takes the pin off that agent\'s list, and puts it on the reviewer\'s', () => {
  const p = pin([
    comment({ id: 'c1', author: SAM, updatedAt: T(1) }),
    comment({ id: 'c2', parent: 'c1', author: AGENT_A, updatedAt: T(2) }),
  ]);
  assert.equal(qualifiesFor(p, AGENT_A), false);
  assert.equal(qualifiesFor(p, SAM), true);
});

test('an edit by the reviewer brings a read comment back to the agent', () => {
  const p = pin([comment({ id: 'c1', author: SAM, updatedAt: T(1) })]);
  markRead(p, AGENT_A);
  assert.equal(qualifiesFor(p, AGENT_A), false);
  const c = p.comments[0];
  c.rev += 1;
  c.updatedAt = T(3);
  c.updatedBy = SAM;
  c.read[String(SAM)] = c.rev;
  assert.equal(isUnread(c, AGENT_A), true);
  assert.equal(qualifiesFor(p, AGENT_A), true);
});

test('a resolved pin ignores writes made before the resolution', () => {
  const p = pin([comment({ id: 'c1', author: SAM, updatedAt: T(1) })], {
    status: 'resolved',
    resolved: { by: AGENT_A, at: T(2) },
  });
  assert.equal(qualifiesFor(p, AGENT_A), false);
  p.comments.push(comment({ id: 'c2', author: SAM, updatedAt: T(3) }));
  assert.equal(qualifiesFor(p, AGENT_A), true);
});

test('a pin with no comments qualifies unless it is resolved', () => {
  assert.equal(qualifiesFor(pin([]), AGENT_A), true);
  assert.equal(qualifiesFor(pin([], { status: 'resolved', resolved: { by: AGENT_A, at: T(1) } }), AGENT_A), false);
});

test('reopen clears the resolution', () => {
  const p = pin([], { status: 'resolved', resolved: { by: AGENT_A, at: T(1) } });
  reopen(p);
  assert.equal(p.status, 'open');
  assert.equal(p.resolved, undefined);
});
