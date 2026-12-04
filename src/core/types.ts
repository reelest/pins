/** One level of a DOM path. "*" in `tag` means any element. */
export interface Segment {
  tag: string;
  id?: string;
  dataId?: string;
  /** data-* (except data-id and state markers), role and aria-label */
  attrs?: Record<string, string>;
  classes?: string[];
  /** Plugin state markers (data-pins-state-*), prefix removed. Never pruned. */
  state?: Record<string, string>;
  /** 1-based position among siblings. Pruned paths carry it only where needed. */
  pos?: number;
}

export interface Viewport { w: number; h: number }
export interface Rect { x: number; y: number; w: number; h: number }

export interface Capture {
  route: string;
  /** Browser family reported by the capturing client, when available. */
  browser?: string;
  viewport: Viewport;
  /** Pruned path, root to target. Used only to find candidates. */
  path: Segment[];
  /** Unpruned path and target text. Used for scoring. */
  full: { path: Segment[]; text: string };
  text: string;
}

export interface Edit { property: string; from: string; to: string }

export interface Comment {
  id: string;
  parent: string | null;
  author: number;
  body: string;
  edit?: Edit;
  created: string;
  updatedAt: string;
  updatedBy: number;
  /** Bumped on every write to this comment. */
  rev: number;
  /** userId -> the rev that user has received. Unread while behind `rev`. */
  read: Record<string, number>;
}

export type PinKind = 'element' | 'lasso' | 'screen';
export type PinStatus = 'open' | 'acknowledged' | 'resolved' | 'deleted';

export interface Lasso { outline: Rect; items: Capture[] }

export interface RestoreInfo { type: string; data: unknown }

export interface Pin extends Capture {
  id: string;
  kind: PinKind;
  status: PinStatus;
  resolved?: { by: number; at: string };
  comments: Comment[];
  lasso?: Lasso;
  restore?: RestoreInfo;
  created: string;
  updatedAt: string;
}

/** What a client sends to create a pin. The server adds id, status, comments and times. */
export type PinData = Omit<Pin, 'id' | 'status' | 'resolved' | 'comments' | 'created' | 'updatedAt'>;
