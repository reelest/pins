import { randomBytes } from 'node:crypto';

export interface HubEvent { event: string; data: unknown }
export type Sink = (ev: HubEvent) => void;

interface Shot { roomId: string; status: 'pending' | 'done'; dataUrl?: string; expires: number }

const SHOT_TTL_MS = 60_000;

/**
 * In-memory event and screenshot hub. Subscribers are open SSE streams. Pin changes
 * wake waiting CLI commands; screenshot requests wait until a browser tab answers.
 */
export class Hub {
  private readonly subs = new Map<string, Set<Sink>>();
  private readonly shots = new Map<string, Shot>();

  subscribe(roomId: string, sink: Sink): () => void {
    let bucket = this.subs.get(roomId);
    if (!bucket) {
      bucket = new Set();
      this.subs.set(roomId, bucket);
    }
    const set = bucket;
    set.add(sink);
    return () => { set.delete(sink); };
  }

  /** Returns how many subscribers received the event. */
  publish(roomId: string, ev: HubEvent): number {
    const set = this.subs.get(roomId);
    if (!set) return 0;
    for (const sink of [...set]) {
      try {
        sink(ev);
      } catch {
        set.delete(sink);
      }
    }
    return set.size;
  }

  openShot(roomId: string): string {
    const now = Date.now();
    for (const [id, s] of this.shots) if (s.expires < now) this.shots.delete(id);
    const id = `shot_${randomBytes(8).toString('hex')}`;
    this.shots.set(id, { roomId, status: 'pending', expires: now + SHOT_TTL_MS });
    return id;
  }

  fulfil(id: string, roomId: string, dataUrl: string): boolean {
    const s = this.shots.get(id);
    if (!s || s.roomId !== roomId || s.status !== 'pending' || s.expires < Date.now()) return false;
    s.status = 'done';
    s.dataUrl = dataUrl;
    return true;
  }

  shot(id: string, roomId: string): { status: 'pending' } | { status: 'done'; dataUrl: string } | undefined {
    const s = this.shots.get(id);
    if (!s || s.roomId !== roomId || s.expires < Date.now()) return undefined;
    if (s.status === 'pending') return { status: 'pending' };
    return { status: 'done', dataUrl: s.dataUrl ?? '' };
  }
}
