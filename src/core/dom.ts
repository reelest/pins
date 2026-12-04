import type { Segment } from './types';

/** Attributes plugins write to the DOM as UI state, e.g. data-pins-state-modal="open". */
export const STATE_PREFIX = 'data-pins-state-';

/** The slice of the DOM that matching and capture need. Browser Elements satisfy it. */
export interface DomLike {
  readonly tagName: string;
  readonly parentElement: DomLike | null;
  readonly children: ArrayLike<DomLike>;
  readonly attributes: ArrayLike<{ readonly name: string; readonly value: string }>;
  readonly textContent: string | null;
}

/** Anything with querySelectorAll: a Document, an Element, or a jsdom document. */
export interface QueryRoot {
  querySelectorAll(selector: string): ArrayLike<DomLike>;
}

export function normText(s: string | null | undefined): string {
  return (s ?? '').replace(/\s+/g, ' ').trim();
}

export function positionOf(el: DomLike): number {
  const parent = el.parentElement;
  if (!parent) return 1;
  for (let i = 0; i < parent.children.length; i++) {
    if (parent.children[i] === el) return i + 1;
  }
  return 1;
}

export function snapshot(el: DomLike): Segment {
  const seg: Segment = { tag: el.tagName.toLowerCase() };
  const attrs: Record<string, string> = {};
  const state: Record<string, string> = {};
  let classes: string[] = [];
  for (let i = 0; i < el.attributes.length; i++) {
    const { name, value } = el.attributes[i];
    if (name === 'id') seg.id = value;
    else if (name === 'data-id') seg.dataId = value;
    else if (name === 'class') classes = value.split(/\s+/).filter(Boolean);
    else if (name.startsWith(STATE_PREFIX)) state[name.slice(STATE_PREFIX.length)] = value;
    else if (name === 'role' || name === 'aria-label' || name.startsWith('data-')) attrs[name] = value;
  }
  if (Object.keys(attrs).length) seg.attrs = attrs;
  if (Object.keys(state).length) seg.state = state;
  if (classes.length) seg.classes = classes;
  seg.pos = positionOf(el);
  return seg;
}

/** Hashed or framework-generated class names are weak evidence. */
export function isGenerated(cls: string): boolean {
  return /^(css|sc|jss|svelte|emotion)[-_]/.test(cls) ||
    (/\d/.test(cls) && /[a-z]/i.test(cls) && cls.length >= 6 && !/[-_]/.test(cls));
}
