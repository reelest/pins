import type { Pin, Viewport } from './types';

export interface CaptureContext {
  type: 'click' | 'edit' | 'lasso' | 'screen';
  /** The selected element in the browser. Undefined for page notes. */
  element?: unknown;
  route: string;
  viewport: Viewport;
  /** Saved with the pin and passed back to restore hooks. Plugins may add to it. */
  data: Record<string, unknown>;
}

export interface RestoreContext {
  type: string;
  data: unknown;
  /** Flattened state markers captured with the pin. */
  markers: Record<string, string>;
}

export interface Plugin {
  name: string;
  /** Runs before capture. Write state markers (data-pins-state-*) onto the DOM here. */
  onBeforeCaptureState?(ctx: CaptureContext): void | Promise<void>;
  /** Runs before a pin is matched. Put the page back into the captured state here. */
  onBeforeRestoreState?(ctx: RestoreContext): void | Promise<void>;
}

const registry: Plugin[] = [];

export function registerPlugin(p: Plugin): void {
  if (!registry.some(x => x.name === p.name)) registry.push(p);
}

export function clearPlugins(): void {
  registry.length = 0;
}

export async function runCaptureHooks(ctx: CaptureContext): Promise<void> {
  for (const p of registry) await p.onBeforeCaptureState?.(ctx);
}

export async function runRestoreHooks(ctx: RestoreContext): Promise<void> {
  for (const p of registry) await p.onBeforeRestoreState?.(ctx);
}

/** Collects the state markers stored on a pin's full path. */
export function stateMarkers(pin: Pick<Pin, 'full'>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const seg of pin.full.path) Object.assign(out, seg.state ?? {});
  return out;
}
