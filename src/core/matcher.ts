import { isGenerated, normText, snapshot, type DomLike, type QueryRoot } from './dom';
import { cssEscape, quote, renderSegment } from './selector';
import type { Capture, Pin, Segment } from './types';

export const W = { dataId: 12, id: 10, attr: 8, text: 5, tag: 3, cls: 2, genCls: 0.5, pos: 1 } as const;

const classWeight = (c: string): number => (isGenerated(c) ? W.genCls : W.cls);

/** The most a segment can earn. State markers weigh like attributes. */
export function maxWeight(seg: Segment): number {
  let w = seg.tag === '*' ? 0 : W.tag;
  if (seg.id) w += W.id;
  if (seg.dataId) w += W.dataId;
  w += (Object.keys(seg.attrs ?? {}).length + Object.keys(seg.state ?? {}).length) * W.attr;
  for (const c of seg.classes ?? []) w += classWeight(c);
  if (seg.pos) w += W.pos;
  return w;
}

function earned(want: Segment, got: Segment): number {
  let w = 0;
  if (want.tag !== '*' && want.tag === got.tag) w += W.tag;
  if (want.id && want.id === got.id) w += W.id;
  if (want.dataId && want.dataId === got.dataId) w += W.dataId;
  for (const [k, v] of Object.entries(want.attrs ?? {})) if (got.attrs?.[k] === v) w += W.attr;
  for (const [k, v] of Object.entries(want.state ?? {})) if (got.state?.[k] === v) w += W.attr;
  const have = new Set(got.classes ?? []);
  for (const c of want.classes ?? []) if (have.has(c)) w += classWeight(c);
  if (want.pos && want.pos === got.pos) w += W.pos;
  return w;
}

interface Cell { w: number; skips: number; depth: number }
interface Link { el: DomLike; seg: Segment }

const better = (a: Cell, b: Cell): boolean => (a.w !== b.w ? a.w > b.w : a.skips < b.skips);

/**
 * Weighted alignment between the pin's segments (target first) and a candidate's ancestor
 * chain (candidate first). A chain element with no counterpart costs one skip.
 */
function align(full: Segment[], chain: Link[], textMatches: boolean): Cell {
  const want = [...full].reverse();
  const n = want.length;
  const m = chain.length;
  const dp: Cell[][] = Array.from({ length: n + 1 }, () => new Array<Cell>(m + 1));
  dp[0][0] = { w: 0, skips: 0, depth: -1 };
  for (let i = 0; i <= n; i++) {
    for (let j = 0; j <= m; j++) {
      if (i === 0 && j === 0) continue;
      const options: Cell[] = [];
      if (i > 0) options.push(dp[i - 1][j]);
      if (j > 0) options.push({ ...dp[i][j - 1], skips: dp[i][j - 1].skips + 1 });
      if (i > 0 && j > 0) {
        const prev = dp[i - 1][j - 1];
        let w = earned(want[i - 1], chain[j - 1].seg);
        if (i === 1 && j === 1 && textMatches) w += W.text;
        options.push({ w: prev.w + w, skips: prev.skips, depth: w > 0 ? Math.max(prev.depth, n - i) : prev.depth });
      }
      dp[i][j] = options.reduce((best, c) => (better(c, best) ? c : best));
    }
  }
  return dp[n][m];
}

export interface Candidate {
  element: DomLike;
  raw: number;
  depth: number;
  skips: number;
  textMatch: boolean;
  index: number;
}

export interface MatchResult {
  B: number;
  N: number;
  S: number;
  stale: boolean;
  candidates: Candidate[];
}

/** S = B (1 - (N/B)^(2 + 8B^2)). Zero when B is zero. */
export function uniqueness(B: number, N: number): number {
  if (B <= 0) return 0;
  return B * (1 - Math.pow(N / B, 2 + 8 * B * B));
}

export function candidateSelectors(full: Segment[], path: Segment[]): string[] {
  const t = full[full.length - 1];
  const target = t.dataId
    ? `[data-id="${quote(t.dataId)}"]`
    : t.id
      ? `#${cssEscape(t.id)}`
      : t.tag + (t.classes ?? []).map(c => `.${cssEscape(c)}`).join('');
  const sels = [target];
  if (path.length) sels.push(path.map(seg => renderSegment(seg)).join(' '));
  return sels;
}

/** Pure matcher. Works on any DOM-like root: the browser, or a jsdom document. */
export function findByPin(root: QueryRoot, pin: Pick<Capture, 'path' | 'full'>): MatchResult {
  const full = pin.full.path;
  if (full.length === 0) return { B: 0, N: 0, S: 0, stale: true, candidates: [] };
  const text = pin.full.text;
  const max = full.reduce((sum, seg) => sum + maxWeight(seg), 0) + (text ? W.text : 0);

  const seen = new Set<DomLike>();
  const pool: DomLike[] = [];
  for (const sel of candidateSelectors(full, pin.path)) {
    for (const el of Array.from(root.querySelectorAll(sel))) {
      if (!seen.has(el)) { seen.add(el); pool.push(el); }
    }
  }

  const snaps = new Map<DomLike, Segment>();
  const snapOf = (el: DomLike): Segment => {
    let s = snaps.get(el);
    if (!s) { s = snapshot(el); snaps.set(el, s); }
    return s;
  };

  const candidates: Candidate[] = pool.map((element, index) => {
    const chain: Link[] = [];
    for (let el: DomLike | null = element; el; el = el.parentElement) chain.push({ el, seg: snapOf(el) });
    const textMatch = text !== '' && normText(element.textContent) === text;
    const r = align(full, chain, textMatch);
    return { element, raw: max > 0 ? r.w / max : 0, depth: r.depth, skips: r.skips, textMatch, index };
  });

  candidates.sort((a, b) =>
    b.raw - a.raw || a.skips - b.skips || Number(b.textMatch) - Number(a.textMatch) || a.index - b.index);
  const B = candidates[0]?.raw ?? 0;
  const N = candidates[1]?.raw ?? 0;
  const S = uniqueness(B, N);
  return { B, N, S, stale: B < 0.8 || S < 0.5, candidates };
}

export interface CheckResult extends MatchResult {
  /** Lasso pins: one result per outlined element. */
  parts?: MatchResult[];
}

/**
 * Checks any pin kind. Screen pins only need their route to load, which the caller
 * handles. Lasso pins are stale if any one of their elements is stale.
 */
export function checkPin(root: QueryRoot, pin: Pin): CheckResult {
  if (pin.kind === 'screen') return { B: 1, N: 0, S: 1, stale: false, candidates: [] };
  if (pin.kind === 'lasso' && pin.lasso && pin.lasso.items.length > 0) {
    const parts = pin.lasso.items.map(item => findByPin(root, item));
    return {
      B: Math.min(...parts.map(p => p.B)),
      N: Math.max(...parts.map(p => p.N)),
      S: Math.min(...parts.map(p => p.S)),
      stale: parts.some(p => p.stale),
      candidates: [],
      parts,
    };
  }
  return findByPin(root, pin);
}

/** Plain data for crossing into Node. Drops element references. */
export interface Summary {
  B: number;
  N: number;
  S: number;
  stale: boolean;
  candidates: { tag: string; text: string; raw: number; depth: number; skips: number; textMatch: boolean; index: number }[];
  parts?: Summary[];
}

export function summarize(m: CheckResult): Summary {
  return {
    B: m.B,
    N: m.N,
    S: m.S,
    stale: m.stale,
    candidates: m.candidates.map(c => ({
      tag: c.element.tagName.toLowerCase(),
      text: normText(c.element.textContent).slice(0, 80),
      raw: c.raw,
      depth: c.depth,
      skips: c.skips,
      textMatch: c.textMatch,
      index: c.index,
    })),
    parts: m.parts?.map(p => summarize(p)),
  };
}
