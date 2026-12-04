import { STATE_PREFIX } from './dom';
import type { Segment } from './types';

export function cssEscape(s: string): string {
  return s
    .replace(/[^a-zA-Z0-9_\-\u00a0-\uffff]/g, '\\$&')
    .replace(/^(-?)(\d)/, '$1\\3$2 ');
}

export const quote = (v: string): string => v.replace(/["\\]/g, '\\$&');

/** Renders one path level. "*" (or an empty tag) means any element. */
export function renderSegment(seg: Segment): string {
  let out = seg.tag === '*' ? '' : seg.tag;
  if (seg.id) out += `#${cssEscape(seg.id)}`;
  if (seg.dataId) out += `[data-id="${quote(seg.dataId)}"]`;
  for (const [k, v] of Object.entries(seg.attrs ?? {})) out += `[${k}="${quote(v)}"]`;
  for (const [k, v] of Object.entries(seg.state ?? {})) out += `[${STATE_PREFIX}${k}="${quote(v)}"]`;
  for (const c of seg.classes ?? []) out += `.${cssEscape(c)}`;
  if (seg.pos) out += `:nth-child(${seg.pos})`;
  return out || '*';
}
