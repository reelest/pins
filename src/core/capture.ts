import { normText, positionOf, snapshot, type DomLike, type QueryRoot } from './dom';
import { maxWeight } from './matcher';
import { renderSegment } from './selector';
import type { Capture, Lasso, PinData, Rect, Segment, Viewport } from './types';

interface Entry {
  seg: Segment;
  target: boolean;
  star: boolean;
  noClasses: boolean;
  noAttrs: boolean;
  dropped: boolean;
  nth?: number;
}

type Step = 'noClasses' | 'noAttrs' | 'star' | 'dropped';
const STEPS: Step[] = ['noClasses', 'noAttrs', 'star', 'dropped'];
const MIN_WEIGHT = 8;

function materialize(e: Entry): Segment {
  const seg: Segment = { tag: e.star ? '*' : e.seg.tag };
  if (e.seg.id) seg.id = e.seg.id;
  if (e.seg.dataId) seg.dataId = e.seg.dataId;
  if (!e.noAttrs && e.seg.attrs) seg.attrs = e.seg.attrs;
  if (e.seg.state) seg.state = e.seg.state; // state markers are never trimmed
  if (!e.noClasses && e.seg.classes) seg.classes = e.seg.classes;
  if (e.nth) seg.pos = e.nth;
  return seg;
}

function renderEntries(entries: Entry[]): string {
  let out = '';
  let gap = false;
  for (const e of entries) {
    if (e.dropped) { gap = true; continue; }
    const part = renderSegment(materialize(e));
    out += out === '' ? part : gap ? ` ${part}` : ` > ${part}`;
    gap = false;
  }
  return out;
}

function minimumOk(entries: Entry[]): boolean {
  let weight = 0;
  let keyed = false;
  for (const e of entries) {
    if (e.dropped) continue;
    const seg = materialize(e);
    keyed ||= Boolean(seg.id || seg.dataId);
    weight += maxWeight(seg);
  }
  return keyed || weight >= MIN_WEIGHT;
}

function applicable(e: Entry, step: Step): boolean {
  if (e.dropped || e[step]) return false;
  switch (step) {
    case 'noClasses': return (e.seg.classes?.length ?? 0) > 0;
    case 'noAttrs': return Object.keys(e.seg.attrs ?? {}).length > 0;
    case 'star': return true;
    case 'dropped': return e.star && !e.target && !e.seg.id && !e.seg.dataId;
  }
}

/**
 * Captures one element. The path is trimmed from the root toward the target. Each step is
 * kept only if the selector still returns exactly the target and the trimmed path keeps an
 * id or at least MIN_WEIGHT of markers.
 */
export function capture(target: DomLike, root: QueryRoot, meta: { route: string; viewport: Viewport }): Capture {
  const chain: DomLike[] = [];
  for (let el: DomLike | null = target; el; el = el.parentElement) {
    chain.push(el);
    if (el.tagName.toLowerCase() === 'body') break;
  }
  chain.reverse();

  const full = chain.map(el => snapshot(el));
  const text = normText(target.textContent);
  const entries: Entry[] = full.map((seg, i) => ({
    seg, target: i === full.length - 1, star: false, noClasses: false, noAttrs: false, dropped: false,
  }));

  const unique = (): boolean => {
    const hits = root.querySelectorAll(renderEntries(entries));
    return hits.length === 1 && hits[0] === target;
  };

  for (let i = entries.length - 1; i >= 0 && !unique(); i--) entries[i].nth = positionOf(chain[i]);
  if (!unique()) throw new Error('capture: the selector does not reach the target uniquely');

  if (minimumOk(entries)) {
    for (const e of entries) {
      for (const step of STEPS) {
        if (!applicable(e, step)) continue;
        const saved = { ...e };
        e[step] = true;
        if (!unique() || !minimumOk(entries)) Object.assign(e, saved);
      }
    }
  }

  const path = entries.filter(e => !e.dropped).map(materialize);
  return { route: meta.route, viewport: meta.viewport, path, full: { path: full, text }, text };
}

/** A capture with no element path. Used as the base for lasso and page-note pins. */
export function emptyCapture(meta: { route: string; viewport: Viewport }): Capture {
  return { route: meta.route, viewport: meta.viewport, path: [], full: { path: [], text: '' }, text: '' };
}

export function screenPin(meta: { route: string; viewport: Viewport }): PinData {
  return { ...emptyCapture(meta), kind: 'screen' };
}

function chainOf(el: DomLike): DomLike[] {
  const out: DomLike[] = [];
  for (let e: DomLike | null = el; e; e = e.parentElement) out.push(e);
  return out;
}

export function nearestCommonAncestor(els: DomLike[]): DomLike {
  const chains = els.map(chainOf);
  const common = chains[0].find(c => chains.every(ch => ch.includes(c)));
  if (!common) throw new Error('lasso: elements share no ancestor');
  return common;
}

/**
 * Captures the outermost of `elements` (those not inside another picked element). The
 * outline is stored relative to the nearest shared ancestor. `outline` and `rectOf` use
 * the same coordinate space (page coordinates in the browser).
 */
export function captureLasso(
  elements: DomLike[],
  root: QueryRoot,
  meta: { route: string; viewport: Viewport },
  outline: Rect,
  rectOf: (el: DomLike) => Rect,
): Lasso {
  const picked = new Set(elements);
  const outer = elements.filter(el => {
    for (let p = el.parentElement; p; p = p.parentElement) if (picked.has(p)) return false;
    return true;
  });
  if (outer.length === 0) throw new Error('lasso: nothing sits fully inside the outline');
  const base = rectOf(nearestCommonAncestor(outer));
  return {
    outline: { x: outline.x - base.x, y: outline.y - base.y, w: outline.w, h: outline.h },
    items: outer.map(el => capture(el, root, meta)),
  };
}
