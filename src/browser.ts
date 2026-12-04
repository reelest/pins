// Bundled as dist/pins.js. Served to sites by the server, and injected by the CLI for check and capture.
import { capture, captureLasso, emptyCapture, screenPin } from './core/capture';
import type { DomLike, QueryRoot } from './core/dom';
import { checkPin, summarize } from './core/matcher';
import { registerPlugin, runRestoreHooks, stateMarkers } from './core/plugins';
import { normalizeRoute, routeScore } from './core/route';
import type { Pin, Viewport } from './core/types';
import { mountOverlay } from './overlay/overlay';

/** Captures the one element matching `selector`. Throws unless it matches exactly one. */
export function captureBySelector(root: Document, selector: string, meta: { route: string; viewport: Viewport }) {
  const hits = Array.from(root.querySelectorAll(selector));
  if (hits.length !== 1) throw new Error(`selector matched ${hits.length} elements; it must match exactly one`);
  return capture(hits[0] as unknown as DomLike, root as unknown as QueryRoot, meta);
}

/** Runs restore hooks, then matches a stored pin against the live page. */
export async function check(root: Document, pin: Pin) {
  await runRestoreHooks({ type: pin.restore?.type ?? 'none', data: pin.restore?.data, markers: stateMarkers(pin) });
  return summarize(checkPin(root as unknown as QueryRoot, pin));
}

const api = {
  capture,
  captureLasso,
  emptyCapture,
  screenPin,
  checkPin,
  summarize,
  registerPlugin,
  normalizeRoute,
  routeScore,
  captureBySelector,
  check,
};

(globalThis as unknown as { Pins: typeof api }).Pins = api;

// Mount the reviewer toolbar only when a site loads this script with data-server.
const current = typeof document !== 'undefined' ? (document.currentScript as HTMLScriptElement | null) : null;
if (current?.dataset.server) {
  mountOverlay({ server: current.dataset.server }).catch(err => console.error('pins: overlay failed', err));
}
