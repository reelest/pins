// Bundled as dist/pins.js. Served to sites by the server, and injected by the CLI for check and capture.
import { capture, captureLasso, emptyCapture, screenPin } from './core/capture';
import type { DomLike, QueryRoot } from './core/dom';
import { checkPin, summarize } from './core/matcher';
import { registerPlugin, runRestoreHooks, stateMarkers } from './core/plugins';
import { normalizeRoute, routeScore } from './core/route';
import type { Pin, Viewport } from './core/types';
import { mountOverlay, type NavigationMode, type NavigationType } from './overlay/overlay';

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

// Use data-server when configured, otherwise use the host that served pins.js.
const current = typeof document !== 'undefined' ? (document.currentScript as HTMLScriptElement | null) : null;
if (current) {
  const server = current.dataset.server || (current.src ? new URL(current.src, current.ownerDocument.baseURI).origin : '');
  const type = current.dataset.navigateType ?? current.getAttribute('navigate-type') ?? undefined;
  const mode = current.dataset.navigateMode ?? current.getAttribute('navigate-mode') ?? undefined;
  const navigateType = ['server-side', 'client-side', 'none'].includes(type ?? '') ? type as NavigationType : 'none';
  const navigateMode = ['auto', 'screen', 'manual'].includes(mode ?? '') ? mode as NavigationMode : 'auto';
  if (server) {
    mountOverlay({ server, navigateType, navigateMode })
      .catch(err => console.error('pins: overlay failed', err));
  }
}
