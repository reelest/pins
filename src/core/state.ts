import type { Comment, Pin } from './types';

/** Read state is per user: a comment is unread for a user until that user has received its current rev. */
export function isUnread(c: Comment, userId: number): boolean {
  return (c.read[String(userId)] ?? 0) < c.rev;
}

export function unreadCount(pin: Pin, userId: number): number {
  return pin.comments.filter(c => isUnread(c, userId)).length;
}

/** Marks every comment on the pin as received by this user. */
export function markRead(pin: Pin, userId: number): void {
  for (const c of pin.comments) c.read[String(userId)] = c.rev;
}

function threadRoot(byId: Map<string, Comment>, c: Comment): string {
  let cur = c;
  let parent = cur.parent === null ? undefined : byId.get(cur.parent);
  while (parent) {
    cur = parent;
    parent = cur.parent === null ? undefined : byId.get(cur.parent);
  }
  return cur.id;
}

/**
 * A pin qualifies for `userId` when, in some thread, the latest write is unread for
 * that user and came after the last resolution. A pin with no comments qualifies unless
 * it is resolved.
 */
export function qualifiesFor(pin: Pin, userId: number): boolean {
  if (pin.status === 'deleted') return false;
  if (pin.comments.length === 0) return pin.status === 'open';
  const byId = new Map(pin.comments.map(c => [c.id, c] as const));
  const resolvedAt = pin.resolved ? Date.parse(pin.resolved.at) : -Infinity;
  const latest = new Map<string, Comment>();
  for (const c of pin.comments) {
    const root = threadRoot(byId, c);
    const cur = latest.get(root);
    if (!cur || Date.parse(c.updatedAt) >= Date.parse(cur.updatedAt)) latest.set(root, c);
  }
  return [...latest.values()].some(
    c => isUnread(c, userId) && Date.parse(c.updatedAt) > resolvedAt,
  );
}

/** New activity returns acknowledged or resolved pins to the open queue. */
export function reopen(pin: Pin): void {
  if (pin.status !== 'open' && pin.status !== 'deleted') {
    pin.status = 'open';
    delete pin.resolved;
  }
}
