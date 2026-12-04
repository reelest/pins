import { capture, captureLasso, emptyCapture, screenPin } from '../core/capture';
import { normText, type DomLike, type QueryRoot } from '../core/dom';
import { checkPin } from '../core/matcher';
import { runCaptureHooks, runRestoreHooks, stateMarkers, type CaptureContext } from '../core/plugins';
import { normalizeRoute, routeScore } from '../core/route';
import { isUnread, markRead } from '../core/state';
import type { Comment as PinComment, Edit, Pin, PinData, PinStatus, Rect } from '../core/types';

export type NavigationType = 'server-side' | 'client-side' | 'none';
export type NavigationMode = 'auto' | 'screen' | 'manual';

export interface OverlayOptions {
  server: string;
  navigateType?: NavigationType;
  navigateMode?: NavigationMode;
  doc?: Document;
  win?: Window;
  /** Per-tab token storage. Default sessionStorage. */
  storage?: Storage;
  /** Reviewer name and auth_id storage. Default sessionStorage. */
  local?: Storage;
  /** Whether the toolbar opens automatically. Default localStorage. */
  toolbarStorage?: Storage;
  fetch?: typeof fetch;
  /** false: no event stream and no DOM observer (used by tests). Default true. */
  live?: boolean;
  /** Internal activation after a shortcut or token prompt. */
  activate?: boolean;
}

interface Me { authId: string; userId: number; name: string }
interface Member { id: number; name: string }
type Mode = 'off' | 'click' | 'lasso';
type Target =
  | { kind: 'element'; el: Element; pinId?: string }
  | { kind: 'lasso'; els: Element[]; outline: Rect; pinId?: string }
  | { kind: 'screen'; pinId?: string };
interface Placed { pin: Pin; els: Element[] }
type Child = Node | string | null | undefined | false;
type H2C = (el: Element, opts?: Record<string, number>) => Promise<HTMLCanvasElement>;
interface ShortcutState { handler: (event: KeyboardEvent) => void; root?: HTMLElement }
const shortcutStates = new WeakMap<Document, ShortcutState>();

/** Reads the token from `#toolbar=<token>`. Returns undefined if the fragment has none. */
export function readToken(hash: string): string | undefined {
  const m = /(?:^|[&?])toolbar=([^&]+)/.exec(hash.replace(/^#/, ''));
  return m ? decodeURIComponent(m[1]) : undefined;
}

/** The fragment with only the toolbar part removed. Other routing parts stay. */
export function stripToken(hash: string): string {
  const cleaned = hash.replace(/^#/, '').replace(/(?:^|[&?])toolbar=[^&]*/, '').replace(/^[&?]/, '');
  return cleaned ? `#${cleaned}` : '';
}

/** Keep the first source value and the latest destination for each edited property. */
export function latestEdits(pin: Pin): Map<string, Edit> {
  const out = new Map<string, Edit>();
  const edited = pin.comments
    .filter(c => c.edit)
    .sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt));
  for (const c of edited) {
    if (!c.edit) continue;
    const previous = out.get(c.edit.property);
    out.set(c.edit.property, previous ? { ...c.edit, from: previous.from } : c.edit);
  }
  return out;
}

/** Parses one SSE frame. */
export function parseFrame(frame: string): { event: string; data: any } | undefined {
  let event = 'message';
  let data = '';
  for (const line of frame.split('\n')) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) data += line.slice(5).trim();
  }
  if (!data) return undefined;
  try {
    return { event, data: JSON.parse(data) };
  } catch {
    return undefined;
  }
}

export function toHex(color: string): string {
  const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(color);
  if (!m) return /^#[0-9a-f]{6}$/i.test(color) ? color : '#000000';
  return '#' + [m[1], m[2], m[3]].map(n => Number(n).toString(16).padStart(2, '0')).join('');
}

function browserName(userAgent: string): string {
  if (/Edg\//.test(userAgent)) return 'Microsoft Edge';
  if (/OPR\//.test(userAgent)) return 'Opera';
  if (/Firefox\//.test(userAgent)) return 'Firefox';
  if (/Chrome\//.test(userAgent)) return 'Chrome';
  if (/Safari\//.test(userAgent)) return 'Safari';
  return 'Unknown browser';
}

function parseMe(raw: string | null): Me | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Me;
    return v.authId && typeof v.userId === 'number' ? v : null;
  } catch {
    return null;
  }
}

function h<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  props: Record<string, unknown> = {},
  ...kids: Child[]
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v as EventListener);
    else if (k === 'value') (node as unknown as { value: string }).value = String(v);
    else node.setAttribute(k, v === true ? '' : String(v));
  }
  for (const kid of kids) {
    if (kid !== undefined && kid !== null && kid !== false && kid !== '') node.append(kid as Node | string);
  }
  return node;
}

function toolbarIcon(doc: Document, name: 'select' | 'lasso' | 'comment' | 'list' | 'refresh' | 'share' | 'edit' | 'drag' | 'hide' | 'search' | 'filter' | 'theme-dark' | 'theme-light' | 'switch-room' | 'chevron-left' | 'chevron-right'): SVGSVGElement {
  const shapes: Record<typeof name, string> = {
    select: 'M5 3l14 11-7 .7-3.5 6.3L5 3z',
    lasso: 'M4 5.5h16v13H4z M8 9h8v6H8z',
    comment: 'M20 11.5a7.5 7.5 0 0 1-7.5 7.5H6l-3 2v-5.5a7.5 7.5 0 1 1 17-4z',
    list: 'M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01',
    refresh: 'M21 2v6h-6M3 12a9 9 0 0 1 15.6-6.4L21 8M3 22v-6h6m12-4a9 9 0 0 1-15.6 6.4L3 16',
    share: 'M12 15V3m0 0L7 8m5-5 5 5M5 13v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6',
    edit: 'M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4Z',
    drag: 'M8 5h.01M16 5h.01M8 12h.01M16 12h.01M8 19h.01M16 19h.01',
    hide: 'M18 6 6 18M6 6l12 12',
    search: 'M10.5 18a7.5 7.5 0 1 0 0-15 7.5 7.5 0 0 0 0 15Z M16 16l5 5',
    filter: 'M3 5h18l-7 8v6l-4 2v-8L3 5Z',
    'theme-dark': 'M20.9 13A9 9 0 0 1 11 3.1 9 9 0 1 0 20.9 13Z',
    'theme-light': 'M12 3v2m0 14v2M5.64 5.64l1.42 1.42m9.88 9.88 1.42 1.42M3 12h2m14 0h2M5.64 18.36l1.42-1.42m9.88-9.88 1.42-1.42M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z',
    'switch-room': 'M10 17l5-5-5-5m5 5H3M21 19V5a2 2 0 0 0-2-2h-6v18h6a2 2 0 0 0 2-2Z',
    'chevron-left': 'm15 18-6-6 6-6',
    'chevron-right': 'm9 18 6-6-6-6',
  };
  const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '18');
  svg.setAttribute('height', '18');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const path = doc.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', shapes[name]);
  if (name === 'lasso') path.setAttribute('stroke-dasharray', '2 2');
  svg.append(path);
  return svg;
}

const CSS = `
#pins-root, #pins-root * { box-sizing: border-box; font-family: Inter, "DM Sans", ui-sans-serif, system-ui, sans-serif; font-size: 14px; line-height: 1.45; }
#pins-root { color: #09090b; }
#pins-root .pins-bar { position: fixed; right: 20px; bottom: 20px; z-index: 2147483001; display: flex; gap: 6px; align-items: center; background: #fff; color: #09090b; padding: 6px; border: 1px solid #e4e4e7; border-radius: 10px; box-shadow: 0 4px 12px rgba(0,0,0,.12); }
#pins-root .pins-status { padding: 0 8px; color: #71717a; font-size: 12px; white-space: nowrap; }
#pins-root .pins-btn { min-height: 36px; background: #fff; color: #18181b; border: 1px solid #e4e4e7; border-radius: 7px; padding: 7px 12px; font-weight: 500; cursor: pointer; box-shadow: 0 1px 2px rgba(0,0,0,.04); transition: background-color .15s, border-color .15s, box-shadow .15s; }
#pins-root .pins-btn:hover { background: #f4f4f5; }
#pins-root .pins-btn.primary, #pins-root .pins-btn[aria-pressed="true"] { background: #18181b; color: #fafafa; border-color: #18181b; }
#pins-root .pins-btn.primary:hover, #pins-root .pins-btn[aria-pressed="true"]:hover { background: #27272a; }
#pins-root button:focus-visible, #pins-root input:focus-visible, #pins-root textarea:focus-visible { outline: none; border-color: #a1a1aa; box-shadow: 0 0 0 3px rgba(24,24,27,.14); }
#pins-root .pins-layer { position: absolute; left: 0; top: 0; width: 0; height: 0; z-index: 2147482999; }
#pins-root .pins-marker { position: absolute; transform: translate(-50%, -50%); display: grid; place-items: center; width: 28px; height: 28px; border-radius: 999px; border: 2px solid #fff; background: #e11d48; color: #fff; cursor: pointer; font-size: 12px; font-weight: 700; box-shadow: 0 0 0 1px #be123c, 0 2px 6px rgba(0,0,0,.24); transition: transform .14s, background-color .14s; }
#pins-root .pins-marker:hover { transform: translate(-50%, -50%) scale(1.12); background: #be123c; }
#pins-root .pins-marker.unread { background: #dc2626; }
#pins-root .pins-target-highlight { position: fixed; z-index: 2147483002; pointer-events: none; border: 2px solid #fff; border-radius: 4px; box-shadow: 0 0 0 3px #e11d48, 0 0 0 7px rgba(225,29,72,.2); animation: pins-highlight-pulse .8s ease-in-out 2 alternate; }
#pins-root .pins-scrim { position: fixed; inset: 0; z-index: 2147482999; padding: 0; border: 0; background: rgba(9,9,11,.38); backdrop-filter: blur(1px); cursor: default; }
#pins-root .pins-scrim[hidden] { display: none; }
#pins-root .pins-panel { position: fixed; right: 0; top: 0; width: min(460px, calc(100vw - 24px)); height: 100vh; height: 100dvh; overflow: auto; overscroll-behavior: contain; background: #fff; color: #09090b; border-left: 1px solid #e4e4e7; border-radius: 12px 0 0 12px; padding: 28px; box-shadow: -12px 0 32px rgba(0,0,0,.12); z-index: 2147483000; animation: pins-drawer-in .18s ease-out; }
#pins-root .pins-panel.pins-list-panel { top: 72px; right: 20px; left: auto; bottom: auto; width: min(460px, calc(100vw - 24px)); height: min(760px, calc(100dvh - 88px)); min-width: 300px; min-height: 260px; max-width: calc(100vw - 16px); max-height: calc(100dvh - 16px); resize: both; border: 1px solid #e4e4e7; border-radius: 12px; }
#pins-root .pins-list-drag-handle { cursor: grab; touch-action: none; }
#pins-root .pins-list-drag-handle:active { cursor: grabbing; }
#pins-root .pins-panel.pins-panel-dialog { top: 50%; right: auto; left: 50%; width: min(540px, calc(100vw - 32px)); height: auto; max-height: min(86vh, 780px); max-height: min(86dvh, 780px); transform: translate(-50%, -50%); overflow: auto; border: 1px solid #e4e4e7; border-radius: 14px; padding: 28px; box-shadow: 0 24px 64px rgba(0,0,0,.22); animation: pins-dialog-in .16s ease-out; }
#pins-root .pins-panel[hidden] { display: none; }
#pins-root .pins-panel input, #pins-root .pins-panel textarea { display: block; width: 100%; min-height: 40px; margin: 8px 0 12px; padding: 9px 12px; color: #18181b; background: #fff; border: 1px solid #e4e4e7; border-radius: 7px; font-size: 14px; box-shadow: 0 1px 2px rgba(0,0,0,.03); }
#pins-root .pins-panel textarea { min-height: 88px; resize: vertical; }
#pins-root .pins-panel input[type="color"] { padding: 4px; }
#pins-root .pins-head { position: sticky; top: -28px; z-index: 1; display: flex; justify-content: space-between; align-items: center; margin: -28px -28px 24px; padding: 22px 28px 18px; background: rgba(255,255,255,.96); border-bottom: 1px solid #e4e4e7; backdrop-filter: blur(8px); }
#pins-root .pins-panel-dialog .pins-head { top: -28px; margin: -28px -28px 22px; }
#pins-root .pins-head strong { font-size: 16px; line-height: 24px; font-weight: 600; letter-spacing: -.01em; }
#pins-root .pins-link { min-height: 32px; background: transparent; border: 0; border-radius: 6px; color: #3f3f46; cursor: pointer; padding: 5px 8px; font-size: 13px; font-weight: 500; }
#pins-root .pins-link:hover { background: #f4f4f5; color: #18181b; }
#pins-root .pins-icon-btn { display: grid; place-items: center; width: 34px; height: 34px; padding: 0; border: 0; border-radius: 7px; background: transparent; color: #71717a; cursor: pointer; font-size: 22px; }
#pins-root .pins-icon-btn:hover { background: #f4f4f5; color: #18181b; }
#pins-root .pins-c { position: relative; border-bottom: 1px solid #e4e4e7; padding: 18px 0; }
#pins-root .pins-c.reply { margin-left: 18px; padding-left: 16px; border-left: 2px solid #e4e4e7; }
#pins-root .pins-meta { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; color: #71717a; font-size: 12px; }
#pins-root .pins-meta strong { color: #27272a; font-size: 13px; font-weight: 600; }
#pins-root .pins-comment-body { color: #27272a; font-size: 14px; line-height: 1.65; white-space: pre-wrap; overflow-wrap: anywhere; }
#pins-root .pins-edit { margin-top: 10px; padding: 10px 12px; background: #f4f4f5; border: 1px solid #e4e4e7; border-radius: 7px; color: #52525b; font: 12px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; }
#pins-root .pins-unread { display: inline-flex; align-items: center; border-radius: 999px; padding: 2px 7px; color: #9f1239; background: #ffe4e6; font-size: 11px; font-weight: 600; }
#pins-root .pins-dot { display: none; }
#pins-root .pins-box { position: absolute; border: 2px solid #e11d48; background: rgba(225,29,72,.1); box-shadow: 0 0 0 1px #fff; pointer-events: none; z-index: 2147482998; }
#pins-root .pins-box[hidden] { display: none; }
#pins-root .pins-row { display: block; width: 100%; margin: 0; text-align: left; background: #fff; border: 1px solid #e4e4e7; border-radius: 9px; padding: 16px; cursor: pointer; font-size: 14px; font-weight: 500; transition: border-color .15s, background-color .15s, box-shadow .15s; }
#pins-root .pins-row + .pins-row { margin-top: 10px; }
#pins-root .pins-row:hover { background: #fafafa; border-color: #a1a1aa; box-shadow: 0 2px 6px rgba(0,0,0,.05); }
#pins-root .pins-row:first-of-type { border-top: 1px solid #e4e4e7; }
#pins-root .pins-small { margin-top: 5px; color: #71717a; font-size: 13px; font-weight: 400; line-height: 1.5; }
#pins-root .pins-row-top { display: flex; align-items: center; gap: 9px; }
#pins-root .pins-row-index { display: grid; flex: 0 0 27px; place-items: center; width: 27px; height: 27px; border-radius: 7px; background: #f4f4f5; color: #52525b; font-size: 12px; font-weight: 600; }
#pins-root .pins-row-title { flex: 1; color: #18181b; font-size: 14px; font-weight: 600; }
#pins-root .pins-pill { border-radius: 999px; padding: 3px 8px; background: #f4f4f5; color: #52525b; font-size: 11px; font-weight: 600; }
#pins-root .pins-pill.open { background: #fff7ed; color: #9a3412; }
#pins-root .pins-pill.acknowledged { background: #dbeafe; color: #1d4ed8; }
#pins-root .pins-pill.resolved { background: #f4f4f5; color: #52525b; }
#pins-root .pins-pill.deleted { background: #f4f4f5; color: #71717a; text-decoration: line-through; }
#pins-root .pins-pill.stale { background: #ffe4e6; color: #9f1239; }
#pins-root .pins-row-preview { margin: 11px 0 0 36px; color: #52525b; font-size: 13px; line-height: 1.5; }
#pins-root .pins-row-route { margin: 7px 0 0 36px; color: #a1a1aa; font: 11px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace; }
#pins-root .pins-row-actions { display: flex; gap: 10px; margin: 10px 0 0 36px; }
#pins-root .pins-row-share { margin-left: auto; }
#pins-root .pins-share-link { display: inline-flex; align-items: center; gap: 6px; }
#pins-root .pins-share-link svg { width: 16px; height: 16px; }
#pins-root .pins-row-main { display: block; width: 100%; padding: 0; text-align: left; background: transparent; border: 0; cursor: pointer; }
#pins-root .pins-row-main:focus-visible { border-radius: 6px; }
#pins-root .pins-list-comments { margin: 10px 0 0 36px; padding-top: 8px; border-top: 1px solid #f4f4f5; }
#pins-root .pins-list-controls { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; margin: -8px 0 14px; }
#pins-root .pins-list-control { display: grid; min-width: 0; gap: 4px; color: #71717a; font-size: 11px; font-weight: 600; }
#pins-root .pins-list-control select,
#pins-root .pins-list-control input { width: 100%; min-width: 0; height: 34px; padding: 5px 7px; color: #27272a; background: #fff; border: 1px solid #e4e4e7; border-radius: 7px; font-size: 12px; }
#pins-root .pins-list-tools { display: flex; align-items: center; gap: 8px; margin: -8px 0 14px; }
#pins-root .pins-search { display: flex; flex: 1; align-items: center; gap: 7px; min-width: 0; padding: 0 9px; border: 1px solid #e4e4e7; border-radius: 7px; color: #71717a; }
#pins-root .pins-search input { flex: 1; min-width: 0; height: 34px; border: 0; outline: none; background: transparent; color: #27272a; font: inherit; font-size: 13px; }
#pins-root .pins-filter-btn { position: relative; }
#pins-root .pins-filter-count { position: absolute; top: -5px; right: -6px; min-width: 15px; height: 15px; padding: 0 3px; border-radius: 999px; background: #e11d48; color: #fff; font-size: 10px; font-weight: 700; line-height: 15px; text-align: center; }
#pins-root .pins-filter-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px 16px; margin: 6px 0 20px; }
#pins-root .pins-filter-grid > div { min-width: 0; }
#pins-root .pins-filter-authors { display: grid; gap: 6px; max-height: 140px; overflow: auto; }
#pins-root .pins-filter-author { display: flex; align-items: center; gap: 7px; color: #3f3f46; font-size: 12px; }
#pins-root .pins-filter-check { display: flex; align-items: center; gap: 7px; color: #3f3f46; font-size: 12px; }
#pins-root .pins-list-comment { margin-top: 8px; padding-left: 10px; border-left: 2px solid #e4e4e7; }
#pins-root .pins-list-comment.reply { margin-left: 12px; }
#pins-root .pins-list-meta { display: flex; align-items: center; gap: 7px; color: #71717a; font-size: 11px; }
#pins-root .pins-list-meta strong { color: #52525b; font-size: 11px; font-weight: 600; }
#pins-root .pins-list-body { display: -webkit-box; margin-top: 3px; color: #3f3f46; font-size: 12px; line-height: 1.5; overflow-wrap: anywhere; overflow: hidden; -webkit-box-orient: vertical; -webkit-line-clamp: 4; }
#pins-root .pins-view-more { margin-top: 8px; padding-left: 0; font-size: 12px; }
#pins-root .pins-panel-actions { display: flex; justify-content: space-between; align-items: center; margin: -10px 0 18px; }
#pins-root .pins-details { margin: 0 0 24px; padding: 16px; background: #fafafa; border: 1px solid #e4e4e7; border-radius: 10px; }
#pins-root .pins-detail-actions { display: flex; flex-wrap: wrap; gap: 8px; margin: 0 0 16px; }
#pins-root .pins-detail-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 14px 12px; margin: 14px 0 18px; }
#pins-root .pins-detail-grid > div { min-width: 0; }
#pins-root .pins-detail-grid dt { margin-bottom: 3px; color: #71717a; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: .04em; }
#pins-root .pins-detail-grid dd { margin: 0; color: #27272a; font-size: 13px; overflow-wrap: anywhere; }
#pins-root .pins-anchor-control { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin: 0 0 16px; padding: 12px; border: 1px solid #fbbf24; border-radius: 8px; background: #fffbeb; color: #713f12; font-size: 12px; }
#pins-root .pins-anchor-control strong { display: block; margin-bottom: 3px; color: #713f12; font-size: 12px; }
#pins-root.pins-theme-dark .pins-anchor-control { border-color: #854d0e; background: #422006; color: #fde68a; }
#pins-root.pins-theme-dark .pins-anchor-control strong { color: #fde68a; }
#pins-root .pins-empty { margin-top: 16px; padding: 28px 18px; border: 1px dashed #d4d4d8; border-radius: 10px; color: #71717a; font-size: 14px; line-height: 1.6; text-align: center; }
#pins-root .pins-section-title { margin: 0 0 12px; color: #18181b; font-size: 14px; font-weight: 650; }
#pins-root .pins-thread-title { margin-top: 6px; }
#pins-root .pins-shot-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 7px; margin-top: 12px; }
#pins-root .pins-shot-head strong { color: #27272a; font-size: 12px; }
#pins-root .pins-shot-actions { align-items: center; gap: 8px; margin-top: 8px; }
#pins-root .pins-shot-gallery { display: grid; gap: 10px; margin-top: 12px; }
#pins-root .pins-shot { margin: 0; overflow: hidden; border: 1px solid #e4e4e7; border-radius: 8px; background: #fff; }
#pins-root .pins-shot img { display: block; width: 100%; max-height: 220px; object-fit: contain; background: #f4f4f5; }
#pins-root .pins-shot figcaption { padding: 7px 9px; color: #71717a; font-size: 11px; }
#pins-root .pins-comment-group { margin-left: 0; }
#pins-root .pins-comment-group > .pins-comment-group { margin-left: 18px; }
#pins-root .pins-c.reply { margin-left: 0; padding-left: 14px; border-left: 2px solid #e4e4e7; }
#pins-root .pins-reply-link { margin-top: 8px; padding-left: 0; color: #71717a; }
#pins-root .pins-reply-hint { display: flex; align-items: center; gap: 5px; padding: 8px 10px; background: #f4f4f5; border: 1px solid #e4e4e7; border-radius: 7px; color: #71717a; font-size: 12px; }
#pins-root .pins-reply-hint[hidden] { display: none; }
#pins-root .pins-format-actions { display: flex; align-items: center; justify-content: space-between; margin-top: 12px; }
#pins-root .pins-dialog-intro { margin: -8px 0 16px; color: #71717a; font-size: 13px; line-height: 1.55; }
#pins-root .pins-section-label { display: block; margin: 16px 0 6px; color: #3f3f46; font-size: 13px; font-weight: 600; }
#pins-root .pins-format-toolbar { position: fixed; z-index: 2147483002; width: 238px; padding: 14px; background: #fff; border: 1px solid #e4e4e7; border-radius: 11px; box-shadow: 0 8px 28px rgba(0,0,0,.2); }
#pins-root .pins-selection-toolbar { position: fixed; z-index: 2147483002; display: flex; align-items: center; gap: 4px; padding: 4px; background: #fff; border: 1px solid #e4e4e7; border-radius: 11px; box-shadow: 0 8px 28px rgba(0,0,0,.2); }
#pins-root .pins-selection-label { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0,0,0,0); white-space: nowrap; border: 0; }
#pins-root .pins-format-title { margin-bottom: 10px; color: #52525b; font-size: 11px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; }
#pins-root .pins-format-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-top: 12px; }
#pins-root .pins-format-toolbar label { color: #3f3f46; font-size: 12px; font-weight: 500; }
#pins-root .pins-format-toolbar input[type="color"] { width: 40px; height: 34px; min-height: 34px; margin: 0; padding: 3px; }
#pins-root .pins-format-toolbar input[type="range"] { width: 100%; height: 20px; margin: 8px 0 0; padding: 0; accent-color: #e11d48; box-shadow: none; }
#pins-root .pins-swatches { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; }
#pins-root .pins-swatch { width: 23px; height: 23px; border: 2px solid #fff; border-radius: 6px; padding: 0; box-shadow: 0 0 0 1px #d4d4d8; cursor: pointer; }
#pins-root .pins-swatch:hover { transform: scale(1.12); box-shadow: 0 0 0 2px #e11d48; }
#pins-root .pins-format-value { color: #71717a; font: 12px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace; }
#pins-root .pins-format-caption { margin-top: 6px; color: #71717a; font-size: 11px; line-height: 1.4; }
#pins-root .pins-format-save { width: 100%; margin-top: 12px; }
#pins-root .pins-field { display: block; margin: 12px 0; color: #3f3f46; font-size: 13px; font-weight: 500; text-transform: capitalize; }
#pins-root .pins-field input { margin-top: 6px; }
#pins-root .pins-actions { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 18px; }
#pins-root .pins-actions .primary { margin-left: auto; min-width: 100px; }
#pins-root .pins-bar { gap: 3px; padding: 3.5px; max-width: calc(100vw - 16px); flex-wrap: wrap; }
#pins-root .pins-tool-btn { display: inline-flex; align-items: center; justify-content: center; gap: 0; width: 38px; min-width: 38px; height: 38px; min-height: 38px; padding: 7px; border: 1px solid transparent; border-radius: 7px; background: transparent; color: #27272a; cursor: pointer; font-size: 13px; font-weight: 550; white-space: nowrap; }
#pins-root .pins-tool-btn > span { display: none; }
#pins-root .pins-tool-btn:hover { background: #f4f4f5; }
#pins-root .pins-tool-btn[aria-pressed="true"] { background: #18181b; color: #fff; }
#pins-root .pins-tool-btn svg { display: block; flex: 0 0 auto; }
#pins-root .pins-tool-btn.primary { background: #18181b; color: #fff; }
#pins-root .pins-tool-btn.primary:hover { background: #27272a; }
#pins-root .pins-tool-btn.share { width: 38px; padding: 7px; }
#pins-root .pins-tool-btn.share span { display: none; }
#pins-root .pins-drag-handle { cursor: grab; touch-action: none; }
#pins-root .pins-bar-dragging, #pins-root .pins-drag-handle:active { cursor: grabbing; }
#pins-root .pins-selection-toolbar .pins-btn { display: grid; place-items: center; width: 40px; min-width: 40px; height: 40px; padding: 4px; }
#pins-root .pins-pin-nav { display: inline-flex; align-items: center; gap: 1px; margin: 0 2px; }
#pins-root .pins-pin-nav .pins-tool-btn { width: 30px; min-width: 30px; height: 30px; min-height: 30px; padding: 3px; }
#pins-root .pins-pin-count { min-width: 38px; color: #52525b; text-align: center; font-size: 12px; font-variant-numeric: tabular-nums; white-space: nowrap; }
#pins-root.pins-theme-dark .pins-pin-count { color: #d4d4d8; }
#pins-root .pins-head-actions { display: flex; align-items: center; gap: 3px; }
#pins-root .pins-list-bottom-space { height: 72px; flex: 0 0 72px; }
#pins-root.pins-theme-dark { color-scheme: dark; color: #f4f4f5; }
#pins-root.pins-theme-dark .pins-bar,
#pins-root.pins-theme-dark .pins-panel,
#pins-root.pins-theme-dark .pins-selection-toolbar,
#pins-root.pins-theme-dark .pins-format-toolbar { background: #18181b; color: #f4f4f5; border-color: #3f3f46; }
#pins-root.pins-theme-dark .pins-head { background: rgba(24,24,27,.96); border-color: #3f3f46; }
#pins-root.pins-theme-dark .pins-head strong,
#pins-root.pins-theme-dark .pins-meta strong,
#pins-root.pins-theme-dark .pins-comment-body,
#pins-root.pins-theme-dark .pins-row-title,
#pins-root.pins-theme-dark .pins-detail-grid dd { color: #f4f4f5; }
#pins-root.pins-theme-dark .pins-status,
#pins-root.pins-theme-dark .pins-selection-label,
#pins-root.pins-theme-dark .pins-meta,
#pins-root.pins-theme-dark .pins-small,
#pins-root.pins-theme-dark .pins-list-meta,
#pins-root.pins-theme-dark .pins-list-body,
#pins-root.pins-theme-dark .pins-row-route,
#pins-root.pins-theme-dark .pins-dialog-intro,
#pins-root.pins-theme-dark .pins-section-label,
#pins-root.pins-theme-dark .pins-detail-grid dt,
#pins-root.pins-theme-dark .pins-shot figcaption,
#pins-root.pins-theme-dark .pins-format-title,
#pins-root.pins-theme-dark .pins-format-caption,
#pins-root.pins-theme-dark .pins-format-value,
#pins-root.pins-theme-dark .pins-reply-hint,
#pins-root.pins-theme-dark .pins-edit { color: #a1a1aa; }
#pins-root.pins-theme-dark .pins-btn,
#pins-root.pins-theme-dark .pins-panel input,
#pins-root.pins-theme-dark .pins-panel textarea { background: #09090b; color: #f4f4f5; border-color: #52525b; }
#pins-root.pins-theme-dark .pins-btn.primary,
#pins-root.pins-theme-dark .pins-btn[aria-pressed="true"] { background: #f4f4f5; color: #18181b; border-color: #f4f4f5; }
#pins-root.pins-theme-dark .pins-tool-btn { color: #e4e4e7; }
#pins-root.pins-theme-dark .pins-tool-btn:hover,
#pins-root.pins-theme-dark .pins-icon-btn:hover,
#pins-root.pins-theme-dark .pins-link:hover { background: #27272a; color: #fff; }
#pins-root.pins-theme-dark .pins-tool-btn[aria-pressed="true"] { background: #f4f4f5; color: #18181b; }
#pins-root.pins-theme-dark .pins-icon-btn,
#pins-root.pins-theme-dark .pins-link { color: #d4d4d8; }
#pins-root.pins-theme-dark .pins-row,
#pins-root.pins-theme-dark .pins-details,
#pins-root.pins-theme-dark .pins-shot,
#pins-root.pins-theme-dark .pins-reply-hint,
#pins-root.pins-theme-dark .pins-edit { background: #202024; border-color: #3f3f46; color: #e4e4e7; }
#pins-root.pins-theme-dark .pins-row:hover { background: #27272a; border-color: #71717a; }
#pins-root.pins-theme-dark .pins-detail-actions .pins-btn { background: #27272a; color: #e4e4e7; border-color: #3f3f46; }
#pins-root.pins-theme-dark .pins-c,
#pins-root.pins-theme-dark .pins-list-comments { border-color: #3f3f46; }
#pins-root.pins-theme-dark .pins-list-control { color: #a1a1aa; }
#pins-root.pins-theme-dark .pins-list-control select,
#pins-root.pins-theme-dark .pins-list-control input { color: #e4e4e7; background: #18181b; border-color: #3f3f46; }
#pins-root.pins-theme-dark .pins-search { color: #a1a1aa; background: #18181b; border-color: #3f3f46; }
#pins-root.pins-theme-dark .pins-search input { color: #e4e4e7; }
#pins-root.pins-theme-dark .pins-filter-author,
#pins-root.pins-theme-dark .pins-filter-check { color: #d4d4d8; }
#pins-root.pins-theme-dark .pins-list-comment,
#pins-root.pins-theme-dark .pins-c.reply { border-left-color: #52525b; }
#pins-root.pins-theme-dark .pins-row-index,
#pins-root.pins-theme-dark .pins-pill,
#pins-root.pins-theme-dark .pins-pill.resolved { background: #3f3f46; color: #e4e4e7; }
#pins-root.pins-theme-dark .pins-pill.deleted { background: #27272a; color: #a1a1aa; }
#pins-root.pins-theme-dark .pins-pill.open { background: #431407; color: #fdba74; }
#pins-root.pins-theme-dark .pins-pill.acknowledged { background: #172554; color: #93c5fd; }
#pins-root.pins-theme-dark .pins-pill.stale { background: #4c0519; color: #fda4af; }
#pins-root.pins-theme-dark .pins-empty { border-color: #52525b; color: #a1a1aa; }
#pins-root.pins-theme-dark .pins-shot img { background: #09090b; }
#pins-root.pins-theme-dark .pins-unread { background: #4c0519; color: #fda4af; }
#pins-token-gate.pins-theme-dark { background: rgba(9,9,11,.72); color: #f4f4f5; }
#pins-token-gate.pins-theme-dark .pins-token-card { background: #18181b; border-color: #3f3f46; }
#pins-token-gate.pins-theme-dark h2 { color: #f4f4f5; }
#pins-token-gate.pins-theme-dark p { color: #a1a1aa; }
#pins-token-gate.pins-theme-dark label { color: #e4e4e7; }
#pins-token-gate.pins-theme-dark input { background: #09090b; color: #f4f4f5; border-color: #52525b; }
.pins-hover { outline: 3px solid #e11d48 !important; outline-offset: 3px; }
html.pins-lasso-mode body *:not(#pins-root):not(#pins-root *) { cursor: crosshair !important; }
html.pins-lasso-drag body *:not(#pins-root):not(#pins-root *) { cursor: grabbing !important; }
@keyframes pins-drawer-in { from { transform: translateX(12px); opacity: .75; } to { transform: translateX(0); opacity: 1; } }
@keyframes pins-dialog-in { from { opacity: 0; transform: translate(-50%, -48%) scale(.985); } to { opacity: 1; transform: translate(-50%, -50%) scale(1); } }
@keyframes pins-highlight-pulse { from { opacity: .55; } to { opacity: 1; } }
@media (max-width: 600px) {
  #pins-root .pins-bar { left: 8px; right: 8px; bottom: 8px; justify-content: center; gap: 2px; padding: 2.5px; }
  #pins-root .pins-tool-btn { min-height: 36px; gap: 4px; padding: 5px 7px; font-size: 11px; }
  #pins-root .pins-tool-btn svg { width: 16px; height: 16px; }
  #pins-root .pins-tool-btn.share { width: 34px; }
  #pins-root .pins-status { display: none; }
  #pins-root .pins-tool-btn span { display: none; }
  #pins-root .pins-tool-btn { width: 38px; padding: 5px; }
  #pins-root .pins-panel { width: 100vw; border-radius: 0; padding: 20px; }
  #pins-root .pins-panel.pins-list-panel { top: 8px; right: auto; left: 8px; bottom: auto; width: calc(100vw - 16px); height: min(76dvh, calc(100dvh - 16px)); min-width: 0; min-height: 220px; border-radius: 12px; }
  #pins-root .pins-panel.pins-panel-dialog { top: 50%; right: auto; left: 50%; width: calc(100vw - 24px); max-height: calc(100dvh - 32px); border-radius: 14px; padding: 20px; }
  #pins-root .pins-list-controls { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  #pins-root .pins-list-control:last-child { grid-column: 1 / -1; }
  #pins-root .pins-head { top: -20px; margin: -20px -20px 16px; padding: 16px 20px 14px; }
  #pins-root .pins-panel-dialog .pins-head { top: -20px; margin: -20px -20px 16px; }
  #pins-root .pins-format-toolbar { width: min(238px, calc(100vw - 24px)); }
}
@media (prefers-reduced-motion: reduce) { #pins-root .pins-panel { animation: none; } }
`;

/** Mounts the reviewer toolbar when a token is present in the URL or stored for this tab. */
export async function mountOverlay(opts: OverlayOptions): Promise<void> {
  const doc = opts.doc ?? document;
  const win = opts.win ?? window;
  const server = opts.server.replace(/\/$/, '');
  const navigateType: NavigationType = ['server-side', 'client-side', 'none'].includes(opts.navigateType ?? '')
    ? opts.navigateType as NavigationType
    : 'none';
  const navigateMode: NavigationMode = ['auto', 'screen', 'manual'].includes(opts.navigateMode ?? '')
    ? opts.navigateMode as NavigationMode
    : 'auto';
  const doFetch = opts.fetch ?? fetch;
  const tabStore = opts.storage ?? win.sessionStorage;
  const localStore = opts.local ?? win.sessionStorage;
  let toolbarStore: Storage;
  try { toolbarStore = opts.toolbarStorage ?? win.localStorage; }
  catch { toolbarStore = tabStore; }
  const live = opts.live !== false;

  const tabKey = `pins:token:${server}`;
  const toolbarKey = `pins:toolbar:${server}`;
  const themeKey = `pins:theme:${server}`;
  const toolbarPositionKey = `pins:position:${server}`;
  const listGeometryKey = `pins:list-geometry:${server}`;
  const storedTheme = toolbarStore.getItem(themeKey);
  let themeChoice: 'dark' | 'light' | undefined = storedTheme === 'dark' || storedTheme === 'light' ? storedTheme : undefined;
  const hostTheme = (): 'dark' | 'light' | undefined => {
    const value = doc.documentElement.dataset.theme ?? doc.body?.dataset.theme;
    return value === 'dark' || value === 'light' ? value : undefined;
  };
  const systemDark = (): boolean => win.matchMedia?.('(prefers-color-scheme: dark)').matches === true;
  let darkMode = themeChoice
    ? themeChoice === 'dark'
    : (hostTheme() === 'dark' || (hostTheme() === undefined && systemDark()));
  const hashToolbar = readToken(win.location.hash);
  const params = new URLSearchParams(win.location.search);
  const queryToolbar = params.get('toolbar');
  const autofocusPinId = params.get('pin');
  const autofocusView = params.get('view') === 'true';
  const freshToken = hashToolbar && hashToolbar !== 'true' && hashToolbar !== 'false' ? hashToolbar : undefined;
  const explicitlyOff = hashToolbar === 'false' || queryToolbar === 'false';
  const explicitlyOn = !!freshToken || hashToolbar === 'true' || queryToolbar === 'true';
  const storedToolbarState = toolbarStore.getItem(toolbarKey);
  if (freshToken && !explicitlyOff) tabStore.setItem(tabKey, freshToken);
  const token = freshToken && !explicitlyOff ? freshToken : tabStore.getItem(tabKey);
  // Ignore persisted toolbar:true from another tab unless this tab has a token or URL/hash asks to open it.
  const effectiveStoredState = storedToolbarState === 'true' && !token && !explicitlyOn ? null : storedToolbarState;
  let shouldOpen = !explicitlyOff && (freshToken !== undefined || (effectiveStoredState !== null ? effectiveStoredState === 'true' : explicitlyOn));

  const updateToolbarUrl = (enabled: boolean): void => {
    const url = new URL(win.location.href);
    url.searchParams.delete('toolbar');
    if (enabled) url.searchParams.set('toolbar', 'true');
    url.hash = stripToken(url.hash).replace(/^#/, '');
    win.history.replaceState(null, '', url.pathname + url.search + url.hash);
  };
  if (hashToolbar !== undefined) {
    win.history.replaceState(null, '', win.location.pathname + win.location.search + stripToken(win.location.hash));
  }
  if (explicitlyOff) {
    toolbarStore.setItem(toolbarKey, 'false');
    shouldOpen = false;
    updateToolbarUrl(false);
  } else if (shouldOpen) {
    if (storedToolbarState !== 'false' || freshToken !== undefined) toolbarStore.setItem(toolbarKey, 'true');
    updateToolbarUrl(true);
  }

  let shortcut = shortcutStates.get(doc);
  if (!shortcut) {
    const state: ShortcutState = { handler: () => undefined };
    state.handler = (event: KeyboardEvent): void => {
      if (!event.altKey || !event.shiftKey || (event.code !== 'KeyP' && event.key.toLowerCase() !== 'p')) return;
      event.preventDefault();
      const opening = !state.root || state.root.hidden;
      if (state.root) state.root.hidden = !opening;
      toolbarStore.setItem(toolbarKey, opening ? 'true' : 'false');
      updateToolbarUrl(opening);
      if (opening && state.root?.id === 'pins-token-gate') {
        state.root.querySelector<HTMLInputElement>('input')?.focus();
      }
      if (opening && !state.root) void mountOverlay({ ...opts, activate: true }).catch(err => console.error('pins: overlay failed', err));
    };
    shortcut = state;
    shortcutStates.set(doc, state);
    doc.addEventListener('keydown', state.handler);
  }
  if (shortcut.root && shortcut.root.id === 'pins-token-gate' && token) {
    shortcut.root.remove();
    doc.getElementById('pins-token-style')?.remove();
    shortcut.root = undefined;
  }
  if (shortcut.root && shouldOpen) {
    shortcut.root.hidden = false;
    if (shortcut.root.id === 'pins-token-gate') shortcut.root.querySelector<HTMLInputElement>('input')?.focus();
    return;
  }
  if (shortcut.root && explicitlyOff) {
    shortcut.root.hidden = true;
    return;
  }
  if (!shouldOpen) return;

  if (!doc.body && doc.readyState === 'loading') {
    await new Promise<void>(resolve => {
      if (doc.body) resolve();
      else doc.addEventListener('DOMContentLoaded', () => resolve(), { once: true });
    });
  }
  if (!doc.body) return;

  if (!token) {
    const gateStyle = h(doc, 'style', { id: 'pins-token-style' }, `
      #pins-token-gate { position:fixed; inset:0; z-index:2147483646; display:grid; place-items:center; padding:20px; background:rgba(9,9,11,.45); backdrop-filter:blur(2px); font:14px/1.5 Inter,"DM Sans",system-ui,sans-serif; color:#18181b; }
      #pins-token-gate[hidden] { display:none; }
      #pins-token-gate * { box-sizing:border-box; font:inherit; }
      #pins-token-gate .pins-token-card { width:min(440px,100%); padding:26px; background:#fff; border:1px solid #e4e4e7; border-radius:14px; box-shadow:0 24px 64px rgba(0,0,0,.22); }
      #pins-token-gate .pins-token-head { display:flex; align-items:center; justify-content:space-between; gap:12px; margin:0 0 8px; }
      #pins-token-gate h2 { margin:0; font-size:18px; line-height:1.35; }
      #pins-token-gate p { margin:0 0 18px; color:#71717a; }
      #pins-token-gate label { display:block; margin-bottom:6px; font-weight:600; }
      #pins-token-gate input { width:100%; height:42px; padding:9px 12px; border:1px solid #e4e4e7; border-radius:7px; }
      #pins-token-gate .pins-token-actions { display:flex; align-items:center; gap:10px; margin-top:14px; }
      #pins-token-gate button { min-height:38px; padding:8px 14px; border:0; border-radius:7px; background:#18181b; color:#fff; font-weight:600; cursor:pointer; }
      #pins-token-gate .pins-token-cancel { background:#fff; color:#18181b; border:1px solid #e4e4e7; }
      #pins-token-gate .pins-token-close { display:grid; place-items:center; width:34px; height:34px; min-height:34px; padding:0; border:0; border-radius:7px; background:transparent; color:#71717a; font-size:22px; font-weight:400; }
      #pins-token-gate .pins-token-close:hover, #pins-token-gate .pins-token-cancel:hover { background:#f4f4f5; color:#18181b; }
      #pins-token-gate .pins-token-error { min-height:20px; margin-top:8px; color:#be123c; font-size:12px; }
      #pins-token-gate.pins-theme-dark { background:rgba(9,9,11,.72); color:#f4f4f5; }
      #pins-token-gate.pins-theme-dark .pins-token-card { background:#18181b; border-color:#3f3f46; }
      #pins-token-gate.pins-theme-dark h2 { color:#f4f4f5; }
      #pins-token-gate.pins-theme-dark p { color:#a1a1aa; }
      #pins-token-gate.pins-theme-dark label { color:#e4e4e7; }
      #pins-token-gate.pins-theme-dark input { background:#09090b; color:#f4f4f5; border-color:#52525b; }
      #pins-token-gate.pins-theme-dark button[type="submit"] { background:#f4f4f5; color:#18181b; }
      #pins-token-gate.pins-theme-dark .pins-token-cancel { background:#09090b; color:#f4f4f5; border-color:#52525b; }
      #pins-token-gate.pins-theme-dark .pins-token-close { color:#a1a1aa; }
      #pins-token-gate.pins-theme-dark .pins-token-close:hover, #pins-token-gate.pins-theme-dark .pins-token-cancel:hover { background:#27272a; color:#fff; }
    `);
    const tokenInput = h(doc, 'input', { type: 'password', autocomplete: 'off', placeholder: 'Paste the room token', required: '' });
    const error = h(doc, 'div', { class: 'pins-token-error', role: 'status' });
    const submitToken = h(doc, 'button', { type: 'submit' }, 'Connect');
    let gate!: HTMLElement;
    const onGateEscape = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || gate.hidden) return;
      event.preventDefault();
      dismissGate();
    };
    const dismissGate = (): void => {
      doc.removeEventListener('keydown', onGateEscape);
      toolbarStore.setItem(toolbarKey, 'false');
      updateToolbarUrl(false);
      gate.remove();
      gateStyle.remove();
      if (shortcut && shortcut.root === gate) shortcut.root = undefined;
    };
    const cancelGate = h(doc, 'button', { type: 'button', class: 'pins-token-cancel', onclick: dismissGate }, 'Cancel');
    const closeGate = h(doc, 'button', { type: 'button', class: 'pins-token-close', 'aria-label': 'Close', title: 'Close', onclick: dismissGate }, '×');
    const form = h(doc, 'form', { onsubmit: async (event: Event) => {
      event.preventDefault();
      const value = tokenInput.value.trim();
      if (!value) { error.textContent = 'Enter a room token to continue.'; return; }
      submitToken.disabled = true;
      error.textContent = 'Checking token…';
      try {
        const res = await doFetch(`${server}/api/sync`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${value}` }, body: '{}' });
        const data = await res.json().catch(() => null);
        if (!res.ok) throw new Error(data?.error ?? 'Token could not be verified.');
        tabStore.setItem(tabKey, value);
        toolbarStore.setItem(toolbarKey, 'true');
        updateToolbarUrl(true);
        doc.removeEventListener('keydown', onGateEscape);
        gate.remove();
        gateStyle.remove();
        if (shortcut) shortcut.root = undefined;
        await mountOverlay({ ...opts, activate: true });
      } catch (err) {
        error.textContent = (err as Error).message;
        submitToken.disabled = false;
      }
    } }, h(doc, 'label', {}, 'Room token'), tokenInput,
      h(doc, 'div', { class: 'pins-token-actions' }, submitToken, cancelGate), error);
    gate = h(doc, 'div', {
      id: 'pins-token-gate',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': 'Connect review pins',
      onclick: (event: Event) => { if (event.target === gate) dismissGate(); },
    }, h(doc, 'div', { class: 'pins-token-card' },
      h(doc, 'div', { class: 'pins-token-head' }, h(doc, 'h2', {}, 'Connect review pins'), closeGate),
      h(doc, 'p', {}, 'Enter the room token for this site. It will be saved for this browser tab.'),
      form));
    gate.classList.toggle('pins-theme-dark', darkMode);
    doc.addEventListener('keydown', onGateEscape);
    doc.head.append(gateStyle);
    doc.body.append(gate);
    shortcut.root = gate;
    tokenInput.focus();
    return;
  }

  if (freshToken) localStore.removeItem(`pins:me:${server}:${freshToken}`);

  const meKey = `pins:me:${server}:${token}`;
  let me: Me | null = parseMe(localStore.getItem(meKey));
  let pins: Pin[] = [];
  let members: Member[] = [];
  let placed: Placed[] = [];
  let stale: Pin[] = [];
  let listStatusFilter: 'all' | PinStatus = 'all';
  let listAttentionFilter: 'all' | 'unread' | 'stale' = 'all';
  let listSort: 'newest' | 'oldest' | 'updated' = 'newest';
  let listSearch = '';
  let listAuthors: number[] = [];
  let listCurrentPageOnly = false;
  let listUpdatedFrom = '';
  let listUpdatedTo = '';
  let filterOpen = false;
  let listScrollPosition = 0;
  let mode: Mode = 'off';
  let composing = false;
  let busy = false;
  let hover: Element | null = null;
  let drag: { x0: number; y0: number } | null = null;
  let formatToolbar: HTMLElement | null = null;
  let formatAnchor: Element | null = null;
  let highlightEl: HTMLElement | null = null;
  let highlightTimer: number | undefined;
  let highlightCleanup: (() => void) | undefined;
  let formatOnScroll: (() => void) | undefined;
  let cancelActive: (() => void) | undefined;
  let activeThreadPinId: string | null = null;
  let activeToolbarPinId: string | null = null;
  const screenshotCache = new Map<string, { mode: 'page' | 'component'; dataUrl: string; created: string }[]>();
  let timer: number | undefined;
  let observer: MutationObserver | undefined;
  let observedRoute = normalizeRoute(win.location.href);
  let h2cLoading: Promise<H2C> | undefined;

  const call = async (method: string, path: string, body?: unknown): Promise<any> => {
    const res = await doFetch(server + path, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${me?.authId ?? token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (res.status === 204) return undefined;
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error(data?.error ?? res.statusText);
    return data;
  };

  // ---- DOM scaffolding ----
  const style = h(doc, 'style', { id: 'pins-style' }, CSS);
  const bar = h(doc, 'div', { class: 'pins-bar' });
  const status = h(doc, 'span', { class: 'pins-status', role: 'status', 'aria-label': 'Current pin and pin count', 'aria-live': 'polite' });
  const layer = h(doc, 'div', { class: 'pins-layer' });
  const scrim = h(doc, 'button', { class: 'pins-scrim', type: 'button', 'aria-label': 'Close dialog', hidden: '', onclick: () => {
    if (!panel.classList.contains('pins-panel-dialog')) return;
    if (filterOpen) { filterOpen = false; showList(true); }
    else closePanel();
  } });
  const panel = h(doc, 'div', { class: 'pins-panel', role: 'dialog', 'aria-modal': 'false', hidden: '' });
  panel.addEventListener('scroll', () => {
    if (panel.classList.contains('pins-list-panel')) listScrollPosition = panel.scrollTop;
  });
  const box = h(doc, 'div', { class: 'pins-box', hidden: '' });
  const root = h(doc, 'div', { id: 'pins-root' }, bar, layer, scrim, panel, box);
  root.classList.toggle('pins-theme-dark', darkMode);
  shortcut.root = root;

  const setStatus = (text: string): void => { status.textContent = text; };
  const summary = (): string => {
    const index = placed.findIndex(item => item.pin.id === activeToolbarPinId);
    return `${index < 0 ? 0 : index + 1} / ${placed.length}`;
  };
  const inRoot = (t: EventTarget | null): boolean => t !== null && root.contains(t as Node);
  const pageRect = (el: Element): Rect => {
    const r = el.getBoundingClientRect();
    return { x: r.left + win.scrollX, y: r.top + win.scrollY, w: r.width, h: r.height };
  };
  const nameOf = (id: number): string => members.find(m => m.id === id)?.name ?? `#${id}`;
  const switchRoom = (): void => {
    tabStore.removeItem(tabKey);
    localStore.removeItem(meKey);
    toolbarStore.setItem(toolbarKey, 'true');
    updateToolbarUrl(true);
    win.location.reload();
  };
  const roomAction = (): HTMLElement => h(doc, 'button', {
    class: 'pins-icon-btn', type: 'button', title: 'Switch room / sign out', 'aria-label': 'Switch room / sign out', onclick: switchRoom,
  }, toolbarIcon(doc, 'switch-room'));
  const head = (title: string, showRoomAction = false, draggable = false): HTMLElement =>
    h(doc, 'div', {
      class: `pins-head${draggable ? ' pins-list-drag-handle' : ''}`,
      onpointerdown: draggable ? (event: PointerEvent) => startListPanelDrag(event) : undefined,
    }, h(doc, 'strong', {}, title), h(doc, 'div', { class: 'pins-head-actions' }, ...(showRoomAction ? [roomAction()] : []), h(doc, 'button', { class: 'pins-icon-btn', type: 'button', 'aria-label': 'Close', title: 'Close', onclick: () => closePanel() }, '×')));
  const openPanel = (...nodes: (Node | string)[]): void => {
    panel.replaceChildren(...nodes);
    panel.classList.remove('pins-panel-dialog');
    if (panel.classList.contains('pins-list-panel')) {
      panel.classList.remove('pins-list-panel');
      panel.style.left = '';
      panel.style.top = '';
      panel.style.right = '';
      panel.style.bottom = '';
      panel.style.width = '';
      panel.style.height = '';
    }
    const title = panel.querySelector('.pins-head strong')?.textContent;
    if (title) panel.setAttribute('aria-label', title);
    panel.hidden = false;
    panel.setAttribute('aria-modal', 'false');
    scrim.hidden = true;
  };
  const openDialog = (...nodes: (Node | string)[]): void => {
    openPanel(...nodes);
    panel.classList.add('pins-panel-dialog');
    panel.setAttribute('aria-modal', 'true');
    scrim.hidden = false;
  };
  async function sharePin(pinId: string): Promise<void> {
    const url = new URL(win.location.href);
    url.searchParams.delete('toolbar');
    url.searchParams.set('pin', pinId);
    const routeHash = stripToken(url.hash).replace(/^#/, '');
    url.hash = `${routeHash ? `${routeHash}&` : ''}toolbar=${encodeURIComponent(String(token))}`;
    const link = url.toString();
    try {
      if (win.navigator.clipboard?.writeText) await win.navigator.clipboard.writeText(link);
      else {
        const temp = h(doc, 'textarea', { readonly: '', value: link });
        Object.assign(temp.style, { position: 'fixed', left: '-10000px', top: '0' });
        root.append(temp);
        temp.select();
        const copied = doc.execCommand('copy');
        temp.remove();
        if (!copied) throw new Error('Clipboard access is unavailable.');
      }
      setStatus('Pin link copied');
    } catch {
      const input = h(doc, 'input', { type: 'url', value: link, readonly: '' });
      openDialog(head('Share pin'), h(doc, 'p', { class: 'pins-dialog-intro' }, 'Copy this link to share the pin and open it directly on this page.'), input,
        h(doc, 'div', { class: 'pins-actions' }, h(doc, 'button', { class: 'pins-btn', onclick: closePanel }, 'Close')));
      input.focus();
      input.select();
    }
  }
  const clearFloatingToolbar = (): void => {
    formatToolbar?.remove();
    formatToolbar = null;
    formatAnchor = null;
    if (formatOnScroll) {
      win.removeEventListener('scroll', formatOnScroll, true);
      win.removeEventListener('resize', formatOnScroll);
      formatOnScroll = undefined;
    }
  };
  function closePanel(): void {
    filterOpen = false;
    panel.hidden = true;
    scrim.hidden = true;
    panel.replaceChildren();
    panel.classList.remove('pins-panel-dialog');
    clearFloatingToolbar();
    observer?.takeRecords();
    cancelActive = undefined;
    activeThreadPinId = null;
    composing = false;
  }

  const modeBtns = {
    click: h(doc, 'button', { class: 'pins-tool-btn', type: 'button', 'aria-label': 'Select an element', 'aria-pressed': 'false', title: 'Select an element', onclick: () => setMode(mode === 'click' ? 'off' : 'click') }, toolbarIcon(doc, 'select')),
    lasso: h(doc, 'button', { class: 'pins-tool-btn', type: 'button', 'aria-label': 'Draw around elements', 'aria-pressed': 'false', title: 'Draw around elements', onclick: () => setMode(mode === 'lasso' ? 'off' : 'lasso') }, toolbarIcon(doc, 'lasso')),
  };
  const dragHandle = h(doc, 'button', {
    class: 'pins-tool-btn pins-drag-handle', type: 'button', title: 'Drag to move toolbar', 'aria-label': 'Drag to move toolbar',
    onpointerdown: (event: PointerEvent) => startToolbarDrag(event),
    onkeydown: (event: KeyboardEvent) => moveToolbarByKeyboard(event),
  }, toolbarIcon(doc, 'drag'));
  const commentButton = h(doc, 'button', { class: 'pins-tool-btn', type: 'button', title: 'Add a page comment', 'aria-label': 'Add a page comment', onclick: () => openCommentDialog({ kind: 'screen' }) }, toolbarIcon(doc, 'comment'));
  const listButton = h(doc, 'button', {
    class: 'pins-tool-btn', type: 'button', title: 'Open review pins', 'aria-label': 'Open review pins',
    onclick: () => {
      if (!panel.hidden && panel.classList.contains('pins-list-panel')) closePanel();
      else showList();
    },
  }, toolbarIcon(doc, 'list'));
  const refreshButton = h(doc, 'button', { class: 'pins-tool-btn', type: 'button', title: 'Refresh pins', 'aria-label': 'Refresh pins', onclick: () => void refresh() }, toolbarIcon(doc, 'refresh'));
  const themeButton = h(doc, 'button', {
    class: 'pins-tool-btn', type: 'button', title: darkMode ? 'Switch to light mode' : 'Switch to dark mode',
    'aria-label': darkMode ? 'Switch to light mode' : 'Switch to dark mode',
    onclick: () => {
      darkMode = !darkMode;
      themeChoice = darkMode ? 'dark' : 'light';
      toolbarStore.setItem(themeKey, themeChoice);
      applyTheme();
    },
  }, toolbarIcon(doc, darkMode ? 'theme-light' : 'theme-dark'));
  const applyTheme = (): void => {
    root.classList.toggle('pins-theme-dark', darkMode);
    doc.getElementById('pins-token-gate')?.classList.toggle('pins-theme-dark', darkMode);
    themeButton.title = darkMode ? 'Switch to light mode' : 'Switch to dark mode';
    themeButton.setAttribute('aria-label', themeButton.title);
    themeButton.replaceChildren(toolbarIcon(doc, darkMode ? 'theme-light' : 'theme-dark'));
  };
  if (themeChoice === undefined) {
    const followHostTheme = (): void => {
      if (themeChoice !== undefined) return;
      const host = hostTheme();
      const next = host === 'dark' || (host === undefined && systemDark());
      if (next !== darkMode) {
        darkMode = next;
        applyTheme();
      }
    };
    const HostObserver = (win as Window & typeof globalThis).MutationObserver;
    if (HostObserver) {
      const themeObserver = new HostObserver(followHostTheme);
      themeObserver.observe(doc.documentElement, { attributes: true, attributeFilter: ['data-theme'], subtree: true });
    }
    const darkQuery = win.matchMedia?.('(prefers-color-scheme: dark)');
    darkQuery?.addEventListener?.('change', followHostTheme);
  }
  const hideButton = h(doc, 'button', {
    class: 'pins-tool-btn', type: 'button', title: 'Hide Pins toolbar', 'aria-label': 'Hide Pins toolbar',
    onclick: () => {
      toolbarStore.setItem(toolbarKey, 'false');
      updateToolbarUrl(false);
      root.hidden = true;
    },
  }, toolbarIcon(doc, 'hide'));
  const previousPinButton = h(doc, 'button', {
    class: 'pins-tool-btn', type: 'button', title: 'Previous pin', 'aria-label': 'Previous pin',
    onclick: () => navigatePin(-1),
  }, toolbarIcon(doc, 'chevron-left'));
  const nextPinButton = h(doc, 'button', {
    class: 'pins-tool-btn', type: 'button', title: 'Next pin', 'aria-label': 'Next pin',
    onclick: () => navigatePin(1),
  }, toolbarIcon(doc, 'chevron-right'));
  const pinNavigator = h(doc, 'div', { class: 'pins-pin-nav', role: 'group', 'aria-label': 'Navigate pins' }, previousPinButton, status, nextPinButton);
  pinNavigator.addEventListener('keydown', event => {
    if (event.key === 'ArrowLeft') { event.preventDefault(); navigatePin(-1); }
    if (event.key === 'ArrowRight') { event.preventDefault(); navigatePin(1); }
  });

  let draggingToolbar: { pointerId: number; offsetX: number; offsetY: number } | undefined;
  let draggingListPanel: { pointerId: number; offsetX: number; offsetY: number } | undefined;
  function clampListPanel(persist: boolean): void {
    const rect = panel.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const availableWidth = Math.max(1, win.innerWidth - 16);
    const availableHeight = Math.max(1, win.innerHeight - 16);
    const width = Math.min(rect.width, availableWidth);
    const height = Math.min(rect.height, availableHeight);
    if (width !== rect.width) panel.style.width = `${width}px`;
    if (height !== rect.height) panel.style.height = `${height}px`;
    const left = Math.max(8, Math.min(Math.max(8, win.innerWidth - width - 8), rect.left));
    const top = Math.max(8, Math.min(Math.max(8, win.innerHeight - height - 8), rect.top));
    panel.style.left = `${left}px`;
    panel.style.top = `${top}px`;
    panel.style.right = 'auto';
    panel.style.bottom = 'auto';
    if (persist) toolbarStore.setItem(listGeometryKey, JSON.stringify({ left, top, width, height }));
  }
  function startListPanelDrag(event: PointerEvent): void {
    const target = event.target as Element | null;
    if (event.button !== 0 || target?.closest('button, input, textarea, select, a')) return;
    event.preventDefault();
    const rect = panel.getBoundingClientRect();
    panel.style.left = `${rect.left}px`;
    panel.style.top = `${rect.top}px`;
    panel.style.right = 'auto';
    panel.style.bottom = 'auto';
    draggingListPanel = { pointerId: event.pointerId, offsetX: event.clientX - rect.left, offsetY: event.clientY - rect.top };
    panel.classList.add('pins-list-panel-dragging');
    (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
  }
  function restoreListPanelGeometry(): void {
    panel.classList.add('pins-list-panel');
    try {
      const saved = JSON.parse(toolbarStore.getItem(listGeometryKey) ?? 'null') as { left?: unknown; top?: unknown; width?: unknown; height?: unknown } | null;
      if (!saved || ![saved.left, saved.top, saved.width, saved.height].every(value => typeof value === 'number' && Number.isFinite(value))) return;
      panel.style.left = `${saved.left}px`;
      panel.style.top = `${saved.top}px`;
      panel.style.right = 'auto';
      panel.style.bottom = 'auto';
      panel.style.width = `${saved.width}px`;
      panel.style.height = `${saved.height}px`;
    } catch { /* Ignore malformed saved panel geometry. */ }
  }
  win.addEventListener('pointermove', event => {
    if (!draggingListPanel || event.pointerId !== draggingListPanel.pointerId) return;
    panel.style.left = `${event.clientX - draggingListPanel.offsetX}px`;
    panel.style.top = `${event.clientY - draggingListPanel.offsetY}px`;
    clampListPanel(false);
  });
  const stopListPanelDrag = (event: PointerEvent): void => {
    if (!draggingListPanel || event.pointerId !== draggingListPanel.pointerId) return;
    draggingListPanel = undefined;
    panel.classList.remove('pins-list-panel-dragging');
    clampListPanel(true);
  };
  win.addEventListener('pointerup', stopListPanelDrag);
  win.addEventListener('pointercancel', stopListPanelDrag);
  win.addEventListener('resize', () => {
    if (panel.classList.contains('pins-list-panel')) clampListPanel(true);
  });
  const listPanelResizeObserver = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(() => {
    if (panel.classList.contains('pins-list-panel') && !draggingListPanel) clampListPanel(true);
  });
  listPanelResizeObserver?.observe(panel);

  function clampToolbarPosition(persist: boolean): void {
    const rect = bar.getBoundingClientRect();
    const maxLeft = Math.max(8, win.innerWidth - rect.width - 8);
    const maxTop = Math.max(8, win.innerHeight - rect.height - 8);
    const left = Math.max(8, Math.min(maxLeft, rect.left));
    const top = Math.max(8, Math.min(maxTop, rect.top));
    bar.style.left = `${left}px`;
    bar.style.top = `${top}px`;
    bar.style.right = 'auto';
    bar.style.bottom = 'auto';
    if (persist) toolbarStore.setItem(toolbarPositionKey, JSON.stringify({ x: left, y: top }));
  }
  function startToolbarDrag(event: PointerEvent): void {
    if (event.button !== 0) return;
    event.preventDefault();
    const rect = bar.getBoundingClientRect();
    bar.style.left = `${rect.left}px`;
    bar.style.top = `${rect.top}px`;
    bar.style.right = 'auto';
    bar.style.bottom = 'auto';
    draggingToolbar = { pointerId: event.pointerId, offsetX: event.clientX - rect.left, offsetY: event.clientY - rect.top };
    root.classList.add('pins-bar-dragging');
    dragHandle.setPointerCapture?.(event.pointerId);
  }
  function moveToolbarByKeyboard(event: KeyboardEvent): void {
    const step = event.shiftKey ? 32 : 12;
    const delta: Record<string, [number, number]> = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
    const move = delta[event.key];
    if (!move) return;
    event.preventDefault();
    const rect = bar.getBoundingClientRect();
    bar.style.left = `${rect.left + move[0]}px`;
    bar.style.top = `${rect.top + move[1]}px`;
    clampToolbarPosition(true);
  }
  win.addEventListener('pointermove', event => {
    if (!draggingToolbar || event.pointerId !== draggingToolbar.pointerId) return;
    bar.style.left = `${event.clientX - draggingToolbar.offsetX}px`;
    bar.style.top = `${event.clientY - draggingToolbar.offsetY}px`;
    clampToolbarPosition(false);
  });
  const stopToolbarDrag = (event: PointerEvent): void => {
    if (!draggingToolbar || event.pointerId !== draggingToolbar.pointerId) return;
    draggingToolbar = undefined;
    root.classList.remove('pins-bar-dragging');
    clampToolbarPosition(true);
  };
  win.addEventListener('pointerup', stopToolbarDrag);
  win.addEventListener('pointercancel', stopToolbarDrag);

  let savedToolbarPosition: { x: number; y: number } | undefined;
  try {
    const stored = JSON.parse(toolbarStore.getItem(toolbarPositionKey) ?? 'null') as { x?: unknown; y?: unknown } | null;
    if (stored && typeof stored.x === 'number' && Number.isFinite(stored.x) && typeof stored.y === 'number' && Number.isFinite(stored.y)) {
      savedToolbarPosition = { x: stored.x, y: stored.y };
      bar.style.left = `${stored.x}px`;
      bar.style.top = `${stored.y}px`;
      bar.style.right = 'auto';
      bar.style.bottom = 'auto';
    }
  } catch { /* Ignore malformed saved positions. */ }

  bar.append(
    dragHandle,
    modeBtns.click,
    modeBtns.lasso,
    commentButton,
    listButton,
    refreshButton,
    pinNavigator,
    themeButton,
    hideButton,
  );
  doc.head.append(style);
  doc.body.append(root);
  if (savedToolbarPosition) clampToolbarPosition(true);
  win.addEventListener('resize', () => {
    if (bar.style.left && bar.style.top) clampToolbarPosition(true);
  });

  function setMode(next: Mode): void {
    mode = next;
    modeBtns.click.setAttribute('aria-pressed', String(mode === 'click'));
    modeBtns.lasso.setAttribute('aria-pressed', String(mode === 'lasso'));
    doc.documentElement.classList.toggle('pins-lasso-mode', mode === 'lasso');
    doc.documentElement.classList.remove('pins-lasso-drag');
    hover?.classList.remove('pins-hover');
    hover = null;
    box.hidden = true;
    setStatus(mode === 'off' ? summary() : mode === 'click' ? 'Click an element to comment or edit. Esc cancels.' : 'Drag around elements to comment. Esc cancels.');
  }

  // ---- edits ----
  const currentValue = (el: Element, property: string): string =>
    property === 'text' ? normText(el.textContent) : win.getComputedStyle(el).getPropertyValue(property);

  function applyEdits(pin: Pin, el: Element): void {
    for (const edit of latestEdits(pin).values()) {
      if (edit.from === edit.to || currentValue(el, edit.property) !== edit.from) continue;
      if (edit.property === 'text') el.textContent = edit.to;
      else (el as HTMLElement).style.setProperty(edit.property, edit.to);
    }
  }

  // ---- matching and markers ----
  const elementsOf = (pin: Pin, res: ReturnType<typeof checkPin>): Element[] => {
    if (pin.kind === 'lasso') {
      return (res.parts ?? []).map(p => p.candidates[0]?.element as unknown as Element).filter(Boolean);
    }
    if (pin.kind === 'element' && res.candidates[0]) return [res.candidates[0].element as unknown as Element];
    return [];
  };

  function renderMarkers(): void {
    layer.replaceChildren();
    for (const p of placed) {
      const first = p.els[0];
      if (!first) continue;
      const r = pageRect(first);
      const unread = me !== null && p.pin.comments.some(c => isUnread(c, me!.userId));
      layer.append(h(doc, 'button', {
        class: 'pins-marker' + (unread ? ' unread' : ''),
        style: `left:${r.x}px;top:${r.y}px`,
        title: p.pin.text || p.pin.kind,
        'aria-label': `Open ${p.pin.kind} pin ${pins.indexOf(p.pin) + 1}`,
        onclick: () => handlePinMarker(p.pin),
      }, String(pins.indexOf(p.pin) + 1)));
    }
  }

  function revealPin(pin: Pin): void {
    const targets = placed.find(p => p.pin.id === pin.id)?.els.filter(el => el.isConnected) ?? [];
    const first = targets[0];
    if (!first) return;
    if (typeof first.scrollIntoView === 'function') {
      try { first.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'center' }); }
      catch { first.scrollIntoView(); }
    }
    highlightCleanup?.();
    clearTimeout(highlightTimer);
    const rings = targets.map(() => h(doc, 'div', { class: 'pins-target-highlight', 'aria-hidden': 'true' }));
    const ringGroup = h(doc, 'div', { class: 'pins-highlight-group', 'aria-hidden': 'true' }, ...rings);
    root.append(ringGroup);
    highlightEl = ringGroup;
    const reposition = (): void => {
      targets.forEach((el, i) => {
        const rect = el.getBoundingClientRect();
        Object.assign(rings[i].style, {
          left: `${rect.left - 4}px`, top: `${rect.top - 4}px`,
          width: `${Math.max(rect.width + 8, 12)}px`, height: `${Math.max(rect.height + 8, 12)}px`,
        });
      });
    };
    reposition();
    const update = (): void => reposition();
    win.addEventListener('scroll', update, true);
    win.addEventListener('resize', update);
    const cleanup = (): void => {
      ringGroup.remove();
      if (highlightEl === ringGroup) highlightEl = null;
      win.removeEventListener('scroll', update, true);
      win.removeEventListener('resize', update);
      if (highlightCleanup === cleanup) highlightCleanup = undefined;
    };
    highlightCleanup = cleanup;
    highlightTimer = win.setTimeout(cleanup, 1700);
  }

  function targetForPin(pin: Pin): Target {
    const els = placed.find(p => p.pin.id === pin.id)?.els ?? [];
    if (pin.kind === 'element' && els[0]) return { kind: 'element', el: els[0], pinId: pin.id };
    if (pin.kind === 'lasso' && pin.lasso) return { kind: 'lasso', els, outline: pin.lasso.outline, pinId: pin.id };
    return { kind: 'screen', pinId: pin.id };
  }

  function focusAfterClientNavigation(pinId: string, openDetails: boolean): void {
    let attempts = 0;
    const retry = async (): Promise<void> => {
      if (busy) {
        if (attempts++ < 20) win.setTimeout(() => void retry(), 250);
        return;
      }
      await rescan();
      const pin = pins.find(candidate => candidate.id === pinId);
      const onRoute = pin && routeScore(pin.route, normalizeRoute(win.location.href)) > 0;
      const matched = pin?.kind === 'screen' || placed.some(item => item.pin.id === pinId);
      if (pin && onRoute && matched) {
        if (openDetails) {
          showThread(pin);
          revealPin(pin);
          showSelectionToolbar(targetForPin(pin), true);
        } else handlePinMarker(pin);
        return;
      }
      if (attempts++ < 20) win.setTimeout(() => void retry(), 250);
    };
    win.setTimeout(() => void retry(), 0);
  }

  function navigateToPin(pin: Pin, manual = false, openDetails = false): boolean {
    if (routeScore(pin.route, normalizeRoute(win.location.href)) > 0 || navigateType === 'none') return false;
    const allowed = manual
      ? navigateMode === 'manual'
      : navigateMode === 'auto' || (navigateMode === 'screen' && pin.kind === 'screen');
    if (!allowed) return false;
    const target = new URL(pin.route, win.location.href);
    if (target.origin !== win.location.origin) return false;
    target.searchParams.set('toolbar', 'true');
    target.searchParams.set('pin', pin.id);
    if (openDetails) target.searchParams.set('view', 'true');
    else target.searchParams.delete('view');
    if (navigateType === 'server-side') {
      win.location.assign(target.href);
    } else {
      win.history.pushState(null, '', target.pathname + target.search + target.hash);
      const event = doc.createEvent('Event');
      event.initEvent('popstate', false, false);
      win.dispatchEvent(event);
      focusAfterClientNavigation(pin.id, openDetails);
    }
    return true;
  }

  function handlePinMarker(pin: Pin): void {
    if (pin.status === 'deleted') { showThread(pin); return; }
    if (pin.kind === 'screen' && routeScore(pin.route, normalizeRoute(win.location.href)) === 0) return;
    activeToolbarPinId = pin.id;
    const preservePanel = !panel.hidden;
    const listIsOpen = preservePanel && panel.classList.contains('pins-list-panel');
    const keepThreadOpen = activeThreadPinId !== null && preservePanel;
    if (keepThreadOpen) showThread(pin);
    revealPin(pin);
    showSelectionToolbar(targetForPin(pin), preservePanel);
    if (listIsOpen) {
      win.setTimeout(() => {
        const row = [...panel.querySelectorAll<HTMLElement>('.pins-row')]
          .find(candidate => candidate.dataset.pinId === pin.id);
        if (row && typeof row.scrollIntoView === 'function') {
          row.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
      }, 0);
    }
    setStatus(summary());
  }

  function navigatePin(direction: -1 | 1): void {
    if (!placed.length) return;
    const current = placed.findIndex(item => item.pin.id === activeToolbarPinId);
    const index = current < 0
      ? direction > 0 ? 0 : placed.length - 1
      : (current + direction + placed.length) % placed.length;
    handlePinMarker(placed[index].pin);
  }

  async function rescan(): Promise<void> {
    busy = true;
    try {
      placed = [];
      stale = [];
      const here = normalizeRoute(win.location.href);
      for (const pin of pins) {
        if (pin.status === 'deleted') continue;
        const onThisRoute = routeScore(pin.route, here) > 0;
        if (pin.kind === 'screen' && !onThisRoute) continue;
        if (onThisRoute) {
          await runRestoreHooks({ type: pin.restore?.type ?? 'none', data: pin.restore?.data, markers: stateMarkers(pin) });
        }
        const res = checkPin(doc as unknown as QueryRoot, pin);
        if (res.stale) {
          if (onThisRoute) stale.push(pin);
          continue;
        }
        const els = elementsOf(pin, res);
        if (pin.kind === 'element' && els[0]) {
          applyEdits(pin, els[0]);
        }
        placed.push({ pin, els });
      }
      if (activeToolbarPinId && !placed.some(item => item.pin.id === activeToolbarPinId)) activeToolbarPinId = null;
      previousPinButton.disabled = placed.length === 0;
      nextPinButton.disabled = placed.length === 0;
      renderMarkers();
      setStatus(summary());
    } finally {
      observer?.takeRecords(); // drop the mutations this pass made itself
      busy = false;
    }
  }

  async function refresh(): Promise<void> {
    try {
      const data = await call('POST', '/api/sync', {});
      pins = data?.pins ?? [];
      members = data?.members ?? [];
    } catch (err) {
      setStatus(`sync failed: ${(err as Error).message}`);
      return;
    }
    syncObserver();
    await rescan();
  }

  function syncObserver(): void {
    const route = normalizeRoute(win.location.href);
    const shouldWatch = live && pins.some(pin => routeScore(pin.route, route) > 0);
    if (!shouldWatch) {
      observer?.disconnect();
      observer = undefined;
      return;
    }
    if (observer) return;
    const browserWindow = win as Window & typeof globalThis;
    observer = new browserWindow.MutationObserver(records => {
      if (busy || composing || pins.length === 0) return;
      if (records.every(r => inRoot(r.target))) return;
      clearTimeout(timer);
      timer = win.setTimeout(() => void rescan(), 250);
    });
    observer.observe(doc.body, { childList: true, subtree: true, characterData: true, attributes: true });
  }

  function handleRouteChange(): void {
    const route = normalizeRoute(win.location.href);
    if (route === observedRoute) return;
    observedRoute = route;
    syncObserver();
    void rescan();
  }

  function watchRouteChanges(): void {
    win.addEventListener('popstate', handleRouteChange);
    win.addEventListener('hashchange', handleRouteChange);
    const history = win.history;
    const pushState = history.pushState.bind(history);
    history.pushState = function (data: any, unused: string, url?: string | URL | null): void {
      pushState(data, unused, url);
      handleRouteChange();
    };
    const replaceState = history.replaceState.bind(history);
    history.replaceState = function (data: any, unused: string, url?: string | URL | null): void {
      replaceState(data, unused, url);
      handleRouteChange();
    };
  }

  // ---- threads and lists ----
  async function updatePinStatus(pin: Pin, status: PinStatus, returnToList = false): Promise<void> {
    if (!(await ensureMe())) return;
    try {
      await call('PATCH', `/api/pins/${pin.id}`, { status });
      if (status === 'deleted') screenshotCache.delete(pin.id);
      await refresh();
      const fresh = pins.find(p => p.id === pin.id);
      if (fresh && returnToList) showList();
      else if (fresh) showThread(fresh);
    } catch (err) {
      setStatus(`Could not update pin: ${(err as Error).message}`);
    }
  }

  function showThread(pin: Pin): void {
    if (panel.classList.contains('pins-list-panel')) listScrollPosition = panel.scrollTop;
    activeToolbarPinId = pin.id;
    setStatus(summary());
    if (cancelActive) cancelActive();
    else clearFloatingToolbar();
    composing = false;
    cancelActive = undefined;
    activeThreadPinId = pin.id;
    const sorted = [...pin.comments].sort((a, b) => Date.parse(a.created) - Date.parse(b.created));
    let replyTo: string | undefined;
    const replyHint = h(doc, 'div', { class: 'pins-reply-hint', hidden: '' });
    const replyToLabel = h(doc, 'span', {});
    replyHint.append('Replying to ', replyToLabel, h(doc, 'button', { class: 'pins-link', onclick: () => { replyTo = undefined; replyHint.hidden = true; } }, 'Cancel'));
    const ta = h(doc, 'textarea', { rows: '2', placeholder: 'Write a reply…' });
    const children = new Map<string | null, PinComment[]>();
    for (const comment of sorted) {
      const list = children.get(comment.parent) ?? [];
      list.push(comment);
      children.set(comment.parent, list);
    }
    const renderComment = (c: PinComment, depth = 0): HTMLElement => {
      const unread = me !== null && isUnread(c, me.userId);
      const item = h(doc, 'article', { class: `pins-c${depth ? ' reply' : ''}`, 'data-comment-id': c.id },
        h(doc, 'div', { class: 'pins-meta' }, h(doc, 'strong', {}, nameOf(c.author)), h(doc, 'span', {}, new Date(c.created).toLocaleString()), unread ? h(doc, 'span', { class: 'pins-unread' }, 'New') : ''),
        h(doc, 'div', { class: 'pins-comment-body' }, c.body),
        c.edit ? h(doc, 'div', { class: 'pins-edit' }, `${c.edit.property}: ${c.edit.from} → ${c.edit.to}`) : '',
        h(doc, 'button', { class: 'pins-link pins-reply-link', onclick: () => { replyTo = c.id; replyToLabel.textContent = nameOf(c.author); replyHint.hidden = false; ta.focus(); } }, 'Reply'));
      const descendants = children.get(c.id) ?? [];
      return h(doc, 'div', { class: 'pins-comment-group' }, item, ...descendants.map(child => renderComment(child, depth + 1)));
    };
    const thread = h(doc, 'div', { class: 'pins-thread' }, ...(children.get(null) ?? []).map(c => renderComment(c)));
    const send = h(doc, 'button', {
      class: 'pins-btn primary',
      onclick: async () => {
        const text = ta.value.trim();
        if (!text || !(await ensureMe())) return;
        try {
          await call('POST', '/api/comments', { body: text, parent: replyTo, pinId: replyTo ? undefined : pin.id });
          await refresh();
          const fresh = pins.find(p => p.id === pin.id);
          if (fresh) { showThread(fresh); revealPin(fresh); }
        } catch (err) {
          setStatus(`Not saved: ${(err as Error).message}`);
        }
      },
    }, 'Send');
    const deleted = pin.status === 'deleted';
    const toggle = h(doc, 'button', {
      class: 'pins-btn', type: 'button',
      onclick: () => void updatePinStatus(pin, deleted || pin.status === 'resolved' ? 'open' : 'resolved'),
    }, deleted ? 'Restore pin' : pin.status === 'resolved' ? 'Reopen pin' : 'Mark resolved');
    const acknowledge = !deleted && pin.status === 'open'
      ? h(doc, 'button', { class: 'pins-btn', type: 'button', onclick: () => void updatePinStatus(pin, 'acknowledged') }, 'Acknowledge')
      : '';
    const deleteButton = deleted ? '' : h(doc, 'button', {
      class: 'pins-btn', type: 'button', onclick: () => void updatePinStatus(pin, 'deleted'),
    }, 'Delete pin');
    const navigateButton = !deleted && navigateType !== 'none' && navigateMode === 'manual'
      && routeScore(pin.route, normalizeRoute(win.location.href)) === 0
      ? h(doc, 'button', { class: 'pins-btn', type: 'button', onclick: () => { navigateToPin(pin, true, true); } }, 'Navigate to screen')
      : '';
    const capturedBy = sorted[0];
    const metadata = h(doc, 'dl', { class: 'pins-detail-grid' },
      h(doc, 'div', {}, h(doc, 'dt', {}, 'Captured by'), h(doc, 'dd', {}, capturedBy ? `${nameOf(capturedBy.author)} · user ${capturedBy.author}` : 'Unknown')),
      h(doc, 'div', {}, h(doc, 'dt', {}, 'Browser type'), h(doc, 'dd', {}, pin.browser ?? 'Not recorded')),
      h(doc, 'div', {}, h(doc, 'dt', {}, 'Captured'), h(doc, 'dd', {}, new Date(pin.created).toLocaleString())),
      h(doc, 'div', {}, h(doc, 'dt', {}, 'Viewport'), h(doc, 'dd', {}, `${pin.viewport.w} × ${pin.viewport.h}`)),
      h(doc, 'div', {}, h(doc, 'dt', {}, 'Route'), h(doc, 'dd', {}, pin.route)),
      h(doc, 'div', {}, h(doc, 'dt', {}, 'Pin ID'), h(doc, 'dd', {}, pin.id)),
      pin.resolved ? h(doc, 'div', {}, h(doc, 'dt', {}, 'Resolved by'), h(doc, 'dd', {}, `${nameOf(pin.resolved.by)} · ${new Date(pin.resolved.at).toLocaleString()}`)) : '',
    );
    const match = deleted ? undefined : checkPin(doc as unknown as QueryRoot, pin);
    const anchorCandidate = match && pin.kind === 'element' && match.B < 0.95 && match.S >= 0.5
      ? match.candidates[0]?.element as unknown as Element | undefined
      : undefined;
    const anchorControl = anchorCandidate
      ? h(doc, 'div', { class: 'pins-anchor-control' },
        h(doc, 'div', {},
          h(doc, 'strong', {}, 'Element match needs an anchor update'),
          h(doc, 'div', { class: 'pins-format-caption' }, `Match B ${match!.B.toFixed(2)} · uniqueness S ${match!.S.toFixed(2)}`)),
        h(doc, 'button', { class: 'pins-btn', type: 'button', onclick: async (event: MouseEvent) => {
          const button = event.currentTarget as HTMLButtonElement;
          button.disabled = true;
          button.textContent = 'Updating…';
          try {
            await recaptureMatchedElement(pin, anchorCandidate);
            await refresh();
            const fresh = pins.find(candidate => candidate.id === pin.id);
            if (fresh) {
              showThread(fresh);
              revealPin(fresh);
              setStatus('Element anchor updated.');
            }
          } catch (err) {
            button.disabled = false;
            button.textContent = 'Update anchor';
            setStatus(`Could not update anchor: ${(err as Error).message}`);
          }
        } }, 'Update anchor'))
      : '';
    const screenshotItems = screenshotCache.get(pin.id) ?? [];
    const screenshotGallery = h(doc, 'div', { class: 'pins-shot-gallery' }, ...screenshotItems.map(s =>
      h(doc, 'figure', { class: 'pins-shot' }, h(doc, 'img', { src: s.dataUrl, alt: `${s.mode} screenshot of ${pin.route}` }), h(doc, 'figcaption', {}, `${s.mode} · ${new Date(s.created).toLocaleString()}`))));
    const shotStatus = h(doc, 'span', { class: 'pins-format-value' });
    const requestShot = (mode: 'page' | 'component') => async (): Promise<void> => {
      shotStatus.textContent = `Capturing ${mode} screenshot…`;
      try {
        const request = await call('POST', '/api/screenshots', { pinId: pin.id, mode });
        if (!request?.listeners) throw new Error('No open tab on this route can provide a screenshot.');
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline) {
          const result = await call('GET', `/api/screenshots/${request.requestId}`);
          if (result?.dataUrl) {
            const list = screenshotCache.get(pin.id) ?? [];
            list.push({ mode, dataUrl: result.dataUrl, created: new Date().toISOString() });
            screenshotCache.set(pin.id, list);
            showThread(pin);
            revealPin(pin);
            return;
          }
          await new Promise(resolve => win.setTimeout(resolve, 250));
        }
        throw new Error('Screenshot request timed out.');
      } catch (err) {
        shotStatus.textContent = (err as Error).message;
      }
    };
    const details = h(doc, 'section', { class: 'pins-details' },
      h(doc, 'h3', { class: 'pins-section-title' }, 'Pin details'), metadata,
      h(doc, 'div', { class: 'pins-detail-actions' }, acknowledge, toggle, deleteButton, navigateButton),
      anchorControl,
      deleted ? '' : h(doc, 'div', { class: 'pins-shot-head' }, h(doc, 'strong', {}, 'Screenshots'), h(doc, 'span', { class: 'pins-format-caption' }, 'Request one from an open tab on this route.')),
      deleted ? '' : h(doc, 'div', { class: 'pins-actions pins-shot-actions' },
        h(doc, 'button', { class: 'pins-btn', onclick: requestShot('page') }, 'Capture page'),
        h(doc, 'button', { class: 'pins-btn', onclick: requestShot('component'), disabled: pin.kind === 'screen' }, 'Capture component'), shotStatus),
      deleted ? '' : screenshotGallery);
    if (me) {
      const uid = me.userId;
      markRead(pin, uid); // local copy, so the unread dot clears now
      void call('POST', '/api/read', { pinId: pin.id }).catch(() => undefined);
    }
    openPanel(
      head(`${pin.kind} pin`, true),
      h(doc, 'div', { class: 'pins-panel-actions' },
        h(doc, 'button', { class: 'pins-link', onclick: () => showList() }, '← All pins'),
        h(doc, 'button', { class: 'pins-link pins-share-link', title: 'Copy a link to this pin', onclick: () => void sharePin(pin.id) }, toolbarIcon(doc, 'share'), 'Share')),
      details,
      h(doc, 'h3', { class: 'pins-section-title pins-thread-title' }, 'Thread'), thread,
      replyHint, h(doc, 'label', { class: 'pins-section-label' }, 'Add a reply'), ta,
      h(doc, 'div', { class: 'pins-actions' }, send),
    );
    win.setTimeout(() => {
      const items = thread.querySelectorAll<HTMLElement>('[data-comment-id]');
      const selected = items[items.length - 1] ?? thread;
      if (typeof selected.scrollIntoView === 'function') selected.scrollIntoView({ block: 'nearest' });
    }, 0);
  }

  function showFilterModal(): void {
    filterOpen = true;
    if (cancelActive) cancelActive();
    else clearFloatingToolbar();
    composing = false;
    cancelActive = undefined;
    activeThreadPinId = null;
    const close = (): void => {
      filterOpen = false;
      showList(true);
    };
    const selectControl = (label: string, name: 'status' | 'attention' | 'sort', options: [string, string][]): HTMLElement =>
      h(doc, 'label', { class: 'pins-list-control' }, h(doc, 'span', {}, label),
        h(doc, 'select', {
          'aria-label': label, 'data-filter-control': name,
          onchange: (event: Event) => {
            const value = (event.currentTarget as HTMLSelectElement).value;
            if (name === 'status') listStatusFilter = value as typeof listStatusFilter;
            else if (name === 'attention') listAttentionFilter = value as typeof listAttentionFilter;
            else listSort = value as typeof listSort;
          },
        }, ...options.map(([value, text]) => h(doc, 'option', {
          value,
          selected: (name === 'status' ? listStatusFilter : name === 'attention' ? listAttentionFilter : listSort) === value,
        }, text))));
    const dateControl = (label: string, name: 'from' | 'to'): HTMLElement =>
      h(doc, 'label', { class: 'pins-list-control' }, h(doc, 'span', {}, label),
        h(doc, 'input', {
          type: 'date', 'aria-label': label, 'data-filter-date': name,
          value: name === 'from' ? listUpdatedFrom : listUpdatedTo,
          onchange: (event: Event) => {
            const value = (event.currentTarget as HTMLInputElement).value;
            if (name === 'from') listUpdatedFrom = value;
            else listUpdatedTo = value;
          },
        }));
    const authors = h(doc, 'div', { class: 'pins-filter-authors' }, ...members.map(member =>
      h(doc, 'label', { class: 'pins-filter-author' },
        h(doc, 'input', {
          type: 'checkbox', 'data-filter-author': String(member.id), checked: listAuthors.includes(member.id),
          onchange: (event: Event) => {
            const checked = (event.currentTarget as HTMLInputElement).checked;
            listAuthors = checked ? [...listAuthors, member.id] : listAuthors.filter(id => id !== member.id);
          },
        }), h(doc, 'span', {}, member.name))));
    const reset = (): void => {
      listStatusFilter = 'all';
      listAttentionFilter = 'all';
      listSort = 'newest';
      listSearch = '';
      listAuthors = [];
      listCurrentPageOnly = false;
      listUpdatedFrom = '';
      listUpdatedTo = '';
      close();
    };
    const modalHead = h(doc, 'div', { class: 'pins-head' }, h(doc, 'strong', {}, 'Filter issues'),
      h(doc, 'div', { class: 'pins-head-actions' }, h(doc, 'button', {
        class: 'pins-icon-btn', type: 'button', 'aria-label': 'Close', title: 'Close', onclick: close,
      }, '×')));
    openDialog(modalHead,
      h(doc, 'div', { class: 'pins-filter-grid' },
        selectControl('Status', 'status', [['all', 'All'], ['open', 'Open'], ['acknowledged', 'Acknowledged'], ['resolved', 'Resolved'], ['deleted', 'Deleted']]),
        selectControl('Attention', 'attention', [['all', 'All issues'], ['unread', 'Unread'], ['stale', 'Stale']]),
        selectControl('Sort', 'sort', [['newest', 'Newest first'], ['oldest', 'Oldest first'], ['updated', 'Recently active']]),
        h(doc, 'div', {}, h(doc, 'span', { class: 'pins-section-label' }, 'Author'), authors),
        h(doc, 'div', {}, h(doc, 'label', { class: 'pins-filter-check' },
          h(doc, 'input', {
            type: 'checkbox', 'data-filter-current': 'true', checked: listCurrentPageOnly,
            onchange: (event: Event) => { listCurrentPageOnly = (event.currentTarget as HTMLInputElement).checked; },
          }), h(doc, 'span', {}, 'Current page only'))),
        dateControl('Updated from', 'from'),
        dateControl('Updated to', 'to')),
      h(doc, 'div', { class: 'pins-actions' },
        h(doc, 'button', { class: 'pins-btn primary', onclick: close }, 'Apply filters'),
        h(doc, 'button', { class: 'pins-btn', onclick: reset }, 'Clear all')));
  }

  function showList(preserveToolbar = false): void {
    filterOpen = false;
    if (!preserveToolbar) {
      if (cancelActive) cancelActive();
      else clearFloatingToolbar();
      composing = false;
      cancelActive = undefined;
    }
    activeThreadPinId = null;
    const rerender = (control?: 'search' | 'status' | 'attention' | 'sort'): void => {
      const scrollTop = panel.scrollTop;
      listScrollPosition = scrollTop;
      showList(true);
      panel.scrollTop = scrollTop;
      if (control === 'search') {
        const input = panel.querySelector<HTMLInputElement>('[data-list-control="search"]');
        input?.focus();
        input?.setSelectionRange(input.value.length, input.value.length);
      } else if (control) {
        panel.querySelector<HTMLSelectElement>(`[data-filter-control="${control}"]`)?.focus();
      }
    };
    const activeFilters = (): number =>
      (listStatusFilter !== 'all' ? 1 : 0)
      + (listAttentionFilter !== 'all' ? 1 : 0)
      + (listSort !== 'newest' ? 1 : 0)
      + (listSearch.trim() ? 1 : 0)
      + (listAuthors.length ? 1 : 0)
      + (listCurrentPageOnly ? 1 : 0)
      + (listUpdatedFrom ? 1 : 0)
      + (listUpdatedTo ? 1 : 0);
    const count = activeFilters();
    const controls = h(doc, 'div', { class: 'pins-list-tools' },
      h(doc, 'label', { class: 'pins-search' }, toolbarIcon(doc, 'search'),
        h(doc, 'input', {
          type: 'search', placeholder: 'Search pins and comments', 'aria-label': 'Search pins and comments',
          'data-list-control': 'search', value: listSearch,
          oninput: (event: Event) => { listSearch = (event.currentTarget as HTMLInputElement).value; rerender('search'); },
        })),
      h(doc, 'button', {
        class: 'pins-icon-btn pins-filter-btn', type: 'button', title: 'Filter issues', 'aria-label': 'Filter issues',
        onclick: () => showFilterModal(),
      }, toolbarIcon(doc, 'filter'), ...(count ? [h(doc, 'span', { class: 'pins-filter-count' }, String(count))] : [])));
    const filteredPins = pins.filter(pin => {
      if (pin.status === 'deleted' && listStatusFilter !== 'deleted') return false;
      if (listStatusFilter !== 'all' && pin.status !== listStatusFilter) return false;
      const unread = me !== null && pin.comments.some(comment => isUnread(comment, me!.userId));
      const isStale = stale.some(candidate => candidate.id === pin.id);
      if (listAttentionFilter === 'unread' && !unread) return false;
      if (listAttentionFilter === 'stale' && !isStale) return false;
      const needle = listSearch.trim().toLowerCase();
      if (needle) {
        const haystack = [pin.text, pin.route, ...pin.comments.map(comment => comment.body)].join('\n').toLowerCase();
        if (!haystack.includes(needle)) return false;
      }
      if (listAuthors.length && !pin.comments.some(comment => listAuthors.includes(comment.author))) return false;
      if (listCurrentPageOnly && routeScore(pin.route, normalizeRoute(win.location.href)) === 0) return false;
      if (listUpdatedFrom && Date.parse(pin.updatedAt) < Date.parse(listUpdatedFrom)) return false;
      if (listUpdatedTo && Date.parse(pin.updatedAt) > Date.parse(`${listUpdatedTo}T23:59:59.999`)) return false;
      return true;
    });
    filteredPins.sort((a, b) => {
      const aTime = Date.parse(listSort === 'updated' ? a.updatedAt : a.created);
      const bTime = Date.parse(listSort === 'updated' ? b.updatedAt : b.created);
      return (listSort === 'oldest' ? aTime - bTime : bTime - aTime) || a.id.localeCompare(b.id);
    });
    const rows = filteredPins.map((pin, i) => {
      const uid = me?.userId;
      const unread = uid === undefined ? 0 : pin.comments.filter(c => isUnread(c, uid)).length;
      const isStale = stale.some(candidate => candidate.id === pin.id);
      const focus = (): void => {
        if (pin.status === 'deleted') { view(); return; }
        if (navigateToPin(pin)) return;
        if (pin.kind === 'screen' && routeScore(pin.route, normalizeRoute(win.location.href)) === 0) {
          setStatus(`This screen pin belongs to ${pin.route}.`);
          return;
        }
        activeToolbarPinId = pin.id;
        revealPin(pin);
        showSelectionToolbar(targetForPin(pin), true);
        setStatus(summary());
      };
      const view = (): void => {
        if (navigateToPin(pin, false, true)) return;
        activeToolbarPinId = pin.id;
        showThread(pin);
        if (pin.status === 'deleted') return;
        revealPin(pin);
        showSelectionToolbar(targetForPin(pin), true);
      };
      const listChildren = new Map<string | null, PinComment[]>();
      const sortedComments = [...pin.comments].sort((a, b) => Date.parse(a.created) - Date.parse(b.created));
      const commentsById = new Map(sortedComments.map(comment => [comment.id, comment]));
      for (const comment of sortedComments) {
        const comments = listChildren.get(comment.parent) ?? [];
        comments.push(comment);
        listChildren.set(comment.parent, comments);
      }
      const roots = sortedComments.filter(comment => comment.parent === null || !commentsById.has(comment.parent));
      const preview: { comment: PinComment; depth: number; latest: boolean }[] = [];
      for (const comment of roots) {
        if (preview.length >= 3) break;
        preview.push({ comment, depth: 0, latest: false });
        for (const child of listChildren.get(comment.id) ?? []) {
          if (preview.length >= 3) break;
          preview.push({ comment: child, depth: 1, latest: false });
        }
      }
      const latestComment = [...pin.comments].sort((a, b) =>
        Date.parse(b.updatedAt || b.created) - Date.parse(a.updatedAt || a.created)
        || Date.parse(b.created) - Date.parse(a.created))[0];
      if (latestComment && !preview.some(item => item.comment.id === latestComment.id)) {
        let depth = 0;
        let parent = latestComment.parent;
        const visited = new Set<string>([latestComment.id]);
        while (parent && commentsById.has(parent) && !visited.has(parent)) {
          visited.add(parent);
          depth++;
          parent = commentsById.get(parent)?.parent ?? null;
        }
        const latest = { comment: latestComment, depth: Math.min(depth, 1), latest: true };
        if (preview.length < 3) preview.push(latest);
        else preview[2] = latest;
      }
      const renderListComment = ({ comment, depth, latest }: { comment: PinComment; depth: number; latest: boolean }): HTMLElement => h(doc, 'div', {
        class: `pins-list-comment${depth ? ' reply' : ''}${latest ? ' latest' : ''}`,
      },
        h(doc, 'div', { class: 'pins-list-meta' }, h(doc, 'strong', {}, nameOf(comment.author)), h(doc, 'span', {}, new Date(comment.created).toLocaleString())),
        h(doc, 'div', { class: 'pins-list-body' }, comment.body));
      const hasMore = preview.length < pin.comments.length;
      const commentList = pin.comments.length
        ? h(doc, 'div', { class: 'pins-list-comments' }, ...preview.map(renderListComment), hasMore ? h(doc, 'button', { class: 'pins-link pins-view-more', type: 'button', onclick: view }, 'View more') : '')
        : h(doc, 'div', { class: 'pins-list-comments pins-small' }, pin.text || 'No comments yet.');
      return h(doc, 'div', {
        class: 'pins-row', role: 'group', 'aria-label': `Pin ${i + 1}`, 'data-pin-id': pin.id,
        onclick: (event: MouseEvent) => {
          const target = event.target as Element | null;
          if (target?.closest('button, a')) return;
          focus();
        },
      },
        h(doc, 'button', { class: 'pins-row-main', type: 'button', onclick: focus, 'aria-label': `Focus pin ${i + 1} on page` },
          h(doc, 'div', { class: 'pins-row-top' },
            h(doc, 'span', { class: 'pins-row-index' }, String(i + 1)),
            h(doc, 'span', { class: 'pins-row-title' }, `${pin.kind === 'screen' ? 'Page comment' : pin.kind === 'lasso' ? 'Selection comment' : 'Element comment'}`),
            h(doc, 'span', { class: `pins-pill ${pin.status}` }, pin.status),
            isStale ? h(doc, 'span', { class: 'pins-pill stale' }, 'Stale') : '',
          ),
          h(doc, 'div', { class: 'pins-row-route' }, `${pin.route}${unread ? ` · ${unread} new` : ''}`)),
        commentList,
        h(doc, 'div', { class: 'pins-row-actions' },
          h(doc, 'button', { class: 'pins-link', onclick: view }, 'View'),
          pin.status === 'open' ? h(doc, 'button', { class: 'pins-link', onclick: () => void updatePinStatus(pin, 'acknowledged', true) }, 'Acknowledge') : '',
          pin.status !== 'resolved' && pin.status !== 'deleted' ? h(doc, 'button', { class: 'pins-link', onclick: () => void updatePinStatus(pin, 'resolved', true) }, 'Mark resolved') : '',
          pin.status === 'deleted'
            ? h(doc, 'button', { class: 'pins-link', onclick: () => void updatePinStatus(pin, 'open', true) }, 'Restore')
            : h(doc, 'button', { class: 'pins-link', onclick: () => void updatePinStatus(pin, 'deleted', true) }, 'Delete'),
          h(doc, 'button', { class: 'pins-icon-btn pins-row-share', title: 'Copy a link to this pin', 'aria-label': 'Share pin', onclick: () => void sharePin(pin.id) }, toolbarIcon(doc, 'share'))));
    });
    const emptyMessage = pins.length
      ? 'No issues match these filters.'
      : 'Nothing here yet. Select an element or add a page comment to start a review.';
    openPanel(head('Review pins', true, true), controls,
      h(doc, 'p', { class: 'pins-dialog-intro pins-list-intro' }, `${rows.length} of ${pins.length} ${pins.length === 1 ? 'issue' : 'issues'} · Click an item to focus it; choose View to open its thread.`),
      ...rows, ...(rows.length ? [] : [h(doc, 'div', { class: 'pins-empty' }, emptyMessage)]),
      h(doc, 'div', { class: 'pins-list-bottom-space', 'aria-hidden': 'true' }));
    restoreListPanelGeometry();
    clampListPanel(true);
    panel.scrollTop = listScrollPosition;
  }

  // ---- identity ----
  function ensureMe(): Promise<boolean> {
    if (me) return Promise.resolve(true);
    return new Promise<boolean>(resolve => {
      const input = h(doc, 'input', { type: 'text', placeholder: 'Your name', maxlength: '64' });
      const go = h(doc, 'button', {
        class: 'pins-btn primary',
        onclick: async () => {
          const name = input.value.trim();
          if (!name) return;
          try {
            const who = await call('POST', '/api/auth', { token, name });
            me = { authId: who.authId, userId: who.userId, name: who.name };
            localStore.setItem(meKey, JSON.stringify(me));
            closePanel();
            resolve(true);
          } catch (err) {
            setStatus(`Could not sign in: ${(err as Error).message}`);
          }
        },
      }, 'Continue');
      const no = h(doc, 'button', { class: 'pins-btn', onclick: () => { closePanel(); resolve(false); } }, 'Cancel');
      openPanel(head('Who are you?'), h(doc, 'p', {}, 'Your name appears on your comments.'), input, go, no);
    });
  }

  // ---- composing ----

  function pageColorSamples(target: Element): string[] {
    const colors = new Set<string>();
    const elements = [target, ...Array.from(doc.body.querySelectorAll('*')).filter(el => !inRoot(el))];
    for (const el of elements.slice(0, 180)) {
      const style = win.getComputedStyle(el);
      for (const raw of [style.color, style.backgroundColor, style.borderTopColor]) {
        if (!raw || raw === 'transparent' || /,\s*0(?:\.0+)?\)$/.test(raw)) continue;
        const color = toHex(raw).toLowerCase();
        if (color !== '#000000' || !/^rgba?\(\s*0\s*,\s*0\s*,\s*0\s*,/.test(raw)) colors.add(color);
        if (colors.size >= 10) return Array.from(colors);
      }
    }
    return Array.from(colors);
  }

  function placeFloatingToolbar(): void {
    if (!formatToolbar) return;
    const rect = formatAnchor?.getBoundingClientRect();
    const size = formatToolbar.getBoundingClientRect();
    const left = rect ? Math.max(12, Math.min(rect.left, win.innerWidth - size.width - 12)) : Math.max(12, (win.innerWidth - size.width) / 2);
    let top = rect ? rect.bottom + 12 : 72;
    if (top + size.height > win.innerHeight - 12) top = rect ? rect.top - size.height - 12 : 72;
    Object.assign(formatToolbar.style, { left: `${left}px`, top: `${Math.max(12, top)}px` });
  }

  function watchToolbarPosition(): void {
    formatOnScroll = () => placeFloatingToolbar();
    win.addEventListener('scroll', formatOnScroll, true);
    win.addEventListener('resize', formatOnScroll);
    placeFloatingToolbar();
  }

  function showSelectionToolbar(t: Target, preservePanel = false): void {
    if (!t.pinId && t.kind === 'element') {
      const selectedElement = t.el;
      const existing = [...placed].reverse().find(item => item.els.some(el => el === selectedElement));
      if (existing) t = { ...t, pinId: existing.pin.id };
    }
    if (t.pinId) activeToolbarPinId = t.pinId;
    const keepPanelOpen = preservePanel && !panel.hidden;
    if (keepPanelOpen) {
      clearFloatingToolbar();
      cancelActive = undefined;
    } else closePanel();
    composing = true;
    formatAnchor = t.kind === 'element' ? t.el : t.kind === 'lasso' ? t.els[0] : null;
    const controls = h(doc, 'div', { class: 'pins-selection-toolbar', role: 'toolbar', 'aria-label': 'Selected content actions' },
      h(doc, 'span', { class: 'pins-selection-label' }, t.kind === 'element' ? 'Selected element' : t.kind === 'lasso' ? 'Selected area' : 'This page'),
      h(doc, 'button', { class: 'pins-btn', type: 'button', title: 'Open issue list', 'aria-label': 'Open issue list', onclick: () => showList(true) }, toolbarIcon(doc, 'list')),
      h(doc, 'button', { class: 'pins-btn', type: 'button', title: 'Comment on this selection', 'aria-label': 'Comment on this selection', onclick: () => openCommentDialog(t) }, toolbarIcon(doc, 'comment')),
      t.kind === 'element' ? h(doc, 'button', {
        class: 'pins-btn primary', type: 'button', title: t.el.children.length === 0 ? 'Edit text' : 'Edit style',
        'aria-label': t.el.children.length === 0 ? 'Edit text' : 'Edit style', onclick: () => showEditToolbar(t),
      }, toolbarIcon(doc, 'edit')) : '',
    );
    formatToolbar = controls;
    root.append(controls);
    watchToolbarPosition();
    cancelActive = keepPanelOpen ? () => { clearFloatingToolbar(); composing = false; cancelActive = undefined; } : closePanel;
  }

  function showEditToolbar(t: Extract<Target, { kind: 'element' }>): void {
    const el = t.el as HTMLElement;
    const canEditText = el.children.length === 0;
    const fromText = normText(el.textContent);
    const originalContent = el.textContent ?? '';
    const computed = win.getComputedStyle(el);
    const fromColor = computed.color;
    const fromSize = computed.fontSize;
    const initialColor = toHex(fromColor);
    const initialSize = String(parseFloat(fromSize) || 16);
    const colorStyle = el.style.getPropertyValue('color');
    const colorPriority = el.style.getPropertyPriority('color');
    const sizeStyle = el.style.getPropertyValue('font-size');
    const sizePriority = el.style.getPropertyPriority('font-size');
    const outlineStyle = el.style.getPropertyValue('outline');
    const outlineOffsetStyle = el.style.getPropertyValue('outline-offset');
    const editableAttribute = el.getAttribute('contenteditable');
    const colorInput = h(doc, 'input', { type: 'color', value: initialColor, 'aria-label': 'Text color' });
    const sizeInput = h(doc, 'input', { type: 'range', min: '8', max: '96', step: '1', value: initialSize, 'aria-label': 'Font size' });
    const sizeValue = h(doc, 'span', { class: 'pins-format-value' }, `${initialSize}px`);
    const saveButton = h(doc, 'button', { class: 'pins-btn primary pins-format-save', disabled: '' }, 'Save edit');
    let colorChanged = false;
    let sizeChanged = false;
    const edits = (): Edit[] => {
      const output: Edit[] = [];
      const toText = normText(el.textContent);
      if (canEditText && toText !== fromText) output.push({ property: 'text', from: fromText, to: toText });
      if (colorChanged) output.push({ property: 'color', from: fromColor, to: colorInput.value });
      if (sizeChanged) output.push({ property: 'font-size', from: fromSize, to: `${sizeInput.value}px` });
      return output;
    };
    const updateSave = (): void => { saveButton.disabled = edits().length === 0; };
    const restoreProperty = (name: string, value: string, priority: string): void => {
      if (value) el.style.setProperty(name, value, priority);
      else el.style.removeProperty(name);
    };
    const restoreEditState = (): void => {
      if (editableAttribute === null) el.removeAttribute('contenteditable');
      else el.setAttribute('contenteditable', editableAttribute);
      restoreProperty('outline', outlineStyle, '');
      restoreProperty('outline-offset', outlineOffsetStyle, '');
    };
    const cancel = (): void => {
      if (canEditText) el.textContent = originalContent;
      restoreProperty('color', colorStyle, colorPriority);
      restoreProperty('font-size', sizeStyle, sizePriority);
      restoreEditState();
      closePanel();
    };
    cancelActive = cancel;
    if (canEditText) {
      el.contentEditable = 'true';
      el.focus();
      el.style.setProperty('outline', '3px solid #e11d48');
      el.style.setProperty('outline-offset', '3px');
      el.addEventListener('input', updateSave);
    }
    colorInput.addEventListener('input', () => {
      colorChanged = colorInput.value !== initialColor;
      el.style.setProperty('color', colorInput.value);
      updateSave();
    });
    sizeInput.addEventListener('input', () => {
      sizeChanged = sizeInput.value !== initialSize;
      sizeValue.textContent = `${sizeInput.value}px`;
      el.style.setProperty('font-size', `${sizeInput.value}px`);
      updateSave();
    });
    const swatches = h(doc, 'div', { class: 'pins-swatches' }, ...pageColorSamples(el).map(color => h(doc, 'button', {
      class: 'pins-swatch', type: 'button', title: `Use page color ${color}`, 'aria-label': `Use page color ${color}`,
      style: `background:${color}`, onclick: () => {
        colorInput.value = color;
        const event = doc.createEvent('Event');
        event.initEvent('input', true, false);
        colorInput.dispatchEvent(event);
      },
    })));
    formatToolbar?.remove();
    formatAnchor = el;
    formatToolbar = h(doc, 'div', { class: 'pins-format-toolbar', role: 'group', 'aria-label': 'Edit selected element' },
      h(doc, 'div', { class: 'pins-format-title' }, canEditText ? 'Edit selected text' : 'Edit selected style'),
      h(doc, 'div', { class: 'pins-format-caption' }, canEditText ? 'Type directly on the highlighted page text.' : 'Text editing is available on text-only elements.'),
      h(doc, 'div', { class: 'pins-format-row' }, h(doc, 'label', {}, 'Text color'), colorInput),
      h(doc, 'div', { class: 'pins-format-caption' }, 'Choose a page color or open the picker.'), swatches,
      h(doc, 'div', { class: 'pins-format-row pins-size-row' }, h(doc, 'label', {}, 'Font size'), sizeValue), sizeInput,
      h(doc, 'div', { class: 'pins-format-actions' }, h(doc, 'button', { class: 'pins-link', onclick: cancel }, 'Cancel'), saveButton));
    root.append(formatToolbar);
    watchToolbarPosition();
    saveButton.addEventListener('click', async () => {
      const changes = edits();
      if (!changes.length) return;
      restoreEditState();
      const saved = await submit(t, '', changes);
      if (!saved && canEditText) {
        el.contentEditable = 'true';
        el.style.setProperty('outline', '3px solid #e11d48');
        el.style.setProperty('outline-offset', '3px');
      } else if (canEditText) el.removeEventListener('input', updateSave);
    });
  }

  function openCommentDialog(t: Target): void {
    if (cancelActive) cancelActive();
    else clearFloatingToolbar();
    composing = true;
    const ta = h(doc, 'textarea', { rows: '4', placeholder: t.kind === 'element' ? 'What should change about this element?' : 'Write a comment…' });
    const post = h(doc, 'button', { class: 'pins-btn primary', onclick: () => void submit(t, ta.value.trim(), []) }, 'Post comment');
    openDialog(
      head(t.kind === 'element' ? 'Comment on element' : t.kind === 'lasso' ? 'Comment on selection' : 'Comment on page'),
      h(doc, 'p', { class: 'pins-dialog-intro' }, 'Add context for your reviewer or agent. The comment stays attached to this pin.'),
      h(doc, 'label', { class: 'pins-section-label' }, 'Comment'), ta,
      h(doc, 'div', { class: 'pins-actions' }, h(doc, 'button', { class: 'pins-btn', onclick: closePanel }, 'Cancel'), post),
    );
    cancelActive = closePanel;
    ta.focus();
  }

  async function capturePin(t: Target, originalText?: string): Promise<PinData> {
    const meta = { route: normalizeRoute(win.location.href), viewport: { w: win.innerWidth, h: win.innerHeight } };
    const ctx: CaptureContext = {
      type: t.kind === 'element' ? 'click' : t.kind === 'lasso' ? 'lasso' : 'screen',
      element: t.kind === 'element' ? t.el : undefined,
      route: meta.route,
      viewport: meta.viewport,
      data: {},
    };
    await runCaptureHooks(ctx);
    const restore = { type: ctx.type, data: ctx.data };
    if (t.kind === 'element') {
      const captured = capture(t.el as unknown as DomLike, doc as unknown as QueryRoot, meta);
      if (originalText !== undefined) {
        captured.text = originalText;
        captured.full.text = originalText;
      }
      return { ...captured, browser: browserName(win.navigator.userAgent), kind: 'element', restore };
    }
    if (t.kind === 'lasso') {
      const lasso = captureLasso(
        t.els as unknown as DomLike[],
        doc as unknown as QueryRoot,
        meta,
        t.outline,
        el => pageRect(el as unknown as Element),
      );
      return { ...emptyCapture(meta), browser: browserName(win.navigator.userAgent), kind: 'lasso', lasso, restore };
    }
    return { ...screenPin(meta), browser: browserName(win.navigator.userAgent), restore };
  }

  async function recaptureMatchedElement(pin: Pin, el: Element): Promise<void> {
    const fresh = await capturePin({ kind: 'element', el });
    // Re-anchoring refreshes the element fingerprint, not the route where the pin was created.
    fresh.route = pin.route;
    const keys: (keyof PinData)[] = ['browser', 'viewport', 'path', 'full', 'text', 'restore'];
    if (keys.every(key => JSON.stringify(pin[key]) === JSON.stringify(fresh[key]))) return;
    const saved = await call('PUT', `/api/pins/${encodeURIComponent(pin.id)}/capture`, fresh) as Pin;
    Object.assign(pin, saved);
  }

  async function submit(t: Target, text: string, edits: Edit[]): Promise<boolean> {
    if (!text && edits.length === 0) {
      setStatus('Write a comment or change something first.');
      return false;
    }
    if (!(await ensureMe())) return false;
    try {
      const originalText = edits.find(e => e.property === 'text')?.from;
      const data = t.pinId ? undefined : await capturePin(t, originalText);
      const items: { body: string; edit?: Edit }[] = [];
      if (text) items.push({ body: text });
      for (const e of edits) items.push({ body: `${e.property}: ${e.from} → ${e.to}`, edit: e });
      let pinId: string | undefined = t.pinId;
      for (const item of items) {
        const payload = pinId ? { ...item, pinId } : { ...item, pin: data };
        const res = await call('POST', '/api/comments', payload);
        pinId = res.pinId ?? pinId;
      }
      closePanel();
      await refresh();
      setStatus(`Saved. ${summary()}`);
      return true;
    } catch (err) {
      setStatus(`Not saved: ${(err as Error).message}`);
      return false;
    }
  }

  // ---- input ----
  doc.addEventListener('mousemove', e => {
    if (mode === 'click' && !inRoot(e.target)) {
      const el = e.target as Element;
      if (hover !== el) {
        hover?.classList.remove('pins-hover');
        hover = el;
        el.classList.add('pins-hover');
      }
    }
    if (drag) {
      const o = boxFrom(drag, e.pageX, e.pageY);
      Object.assign(box.style, { left: `${o.x}px`, top: `${o.y}px`, width: `${o.w}px`, height: `${o.h}px` });
      box.hidden = false;
    }
  }, true);

  doc.addEventListener('mousedown', e => {
    if (mode !== 'lasso' || inRoot(e.target) || e.button !== 0) return;
    e.preventDefault();
    drag = { x0: e.pageX, y0: e.pageY };
    doc.documentElement.classList.add('pins-lasso-drag');
  }, true);

  doc.addEventListener('mouseup', e => {
    if (!drag) return;
    const o = boxFrom(drag, e.pageX, e.pageY);
    drag = null;
    finishLasso(o);
  }, true);

  doc.addEventListener('click', e => {
    if (mode !== 'click' || inRoot(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    const el = e.target as Element;
    el.classList.remove('pins-hover');
    setMode('off');
    showSelectionToolbar({ kind: 'element', el }, !panel.hidden);
  }, true);

  doc.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    setMode('off');
    drag = null;
    box.hidden = true;
    if (cancelActive) cancelActive();
    else closePanel();
  });

  function boxFrom(a: { x0: number; y0: number }, x1: number, y1: number): Rect {
    return { x: Math.min(a.x0, x1), y: Math.min(a.y0, y1), w: Math.abs(x1 - a.x0), h: Math.abs(y1 - a.y0) };
  }

  function finishLasso(o: Rect): void {
    box.hidden = true;
    setMode('off');
    if (o.w < 4 || o.h < 4) return;
    const inside = Array.from(doc.body.querySelectorAll('*')).filter(el => {
      if (inRoot(el)) return false;
      const r = pageRect(el);
      return r.w > 0 && r.h > 0 && r.x >= o.x && r.y >= o.y &&
        r.x + r.w <= o.x + o.w && r.y + r.h <= o.y + o.h;
    });
    if (!inside.length) {
      setStatus('Nothing sits fully inside that outline.');
      return;
    }
    showSelectionToolbar({ kind: 'lasso', els: inside, outline: o }, !panel.hidden);
  }

  // ---- screenshots (answer requests from the CLI) ----
  function html2canvas(): Promise<H2C> {
    const w = win as unknown as { html2canvas?: H2C };
    if (w.html2canvas) return Promise.resolve(w.html2canvas);
    h2cLoading ??= new Promise<H2C>((resolve, reject) => {
      const s = doc.createElement('script');
      s.src = 'https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js';
      s.onload = () => (w.html2canvas ? resolve(w.html2canvas) : reject(new Error('html2canvas did not load')));
      s.onerror = () => reject(new Error('html2canvas failed to load'));
      doc.head.append(s);
    });
    return h2cLoading;
  }

  async function answerShot(ev: { requestId: string; mode: string; pin: Pin }): Promise<void> {
    if (normalizeRoute(win.location.href) !== ev.pin.route) return; // only a tab on the pin's route answers
    const h2c = await html2canvas();
    const target: Element = doc.body;
    let opts: Record<string, number> = {};
    if (ev.mode === 'component') {
      const els = elementsOf(ev.pin, checkPin(doc as unknown as QueryRoot, ev.pin));
      if (!els.length) return;
      const rs = els.map(pageRect);
      const x = Math.min(...rs.map(r => r.x));
      const y = Math.min(...rs.map(r => r.y));
      const w = Math.max(...rs.map(r => r.x + r.w)) - x;
      const hgt = Math.max(...rs.map(r => r.y + r.h)) - y;
      opts = { x, y, width: w, height: hgt };
    }
    const visibility = root.style.visibility;
    root.style.visibility = 'hidden';
    try {
      const canvas = await h2c(target, opts);
      await call('POST', `/api/screenshots/${ev.requestId}`, { dataUrl: canvas.toDataURL('image/png') });
    } finally {
      root.style.visibility = visibility;
    }
  }

  function refreshFromChange(): void {
    const listOpen = !panel.hidden && panel.classList.contains('pins-list-panel');
    const threadId = activeThreadPinId;
    void refresh().then(() => {
      if (listOpen) showList();
      else if (threadId !== null && !composing) {
        const fresh = pins.find(p => p.id === threadId);
        if (fresh) showThread(fresh);
      }
    });
  }

  async function listen(): Promise<void> {
    for (;;) {
      try {
        const res = await doFetch(`${server}/api/events`, { headers: { authorization: `Bearer ${token}` } });
        if (!res.body) throw new Error('no event stream');
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let cut: number;
          while ((cut = buf.indexOf('\n\n')) >= 0) {
            const ev = parseFrame(buf.slice(0, cut));
            buf = buf.slice(cut + 2);
            if (ev?.event === 'screenshot') {
              answerShot(ev.data).catch(err => console.warn('pins: screenshot failed', err));
            } else if (ev?.event === 'changed') {
              refreshFromChange();
            }
          }
        }
      } catch {
        // reconnect below
      }
      await new Promise(r => win.setTimeout(r, 5000));
    }
  }

  // ---- start ----
  if (live) watchRouteChanges();
  setMode('off');
  let autoFocused = false;
  let autoFocusTimer: number | undefined;
  const focusPin = (retry = false): void => {
    if (autoFocused || !autofocusPinId) return;
    const pin = pins.find(p => p.id === autofocusPinId);
    if (pin) {
      if (pin.kind === 'screen' && routeScore(pin.route, normalizeRoute(win.location.href)) === 0) return;
      autoFocused = true;
      clearTimeout(autoFocusTimer);
      if (autofocusView) {
        showThread(pin);
        revealPin(pin);
        showSelectionToolbar(targetForPin(pin), true);
      } else handlePinMarker(pin);
    } else if (retry) {
      void refresh().then(() => {
        const loaded = pins.find(p => p.id === autofocusPinId);
        if (loaded && !autoFocused && (loaded.kind !== 'screen' || routeScore(loaded.route, normalizeRoute(win.location.href)) > 0)) {
          autoFocused = true;
          if (autofocusView) {
            showThread(loaded);
            revealPin(loaded);
            showSelectionToolbar(targetForPin(loaded), true);
          } else handlePinMarker(loaded);
        }
      });
    }
  };
  if (autofocusPinId) autoFocusTimer = win.setTimeout(() => focusPin(true), 5000);
  await refresh();
  focusPin();
  if (live) void listen();
}
