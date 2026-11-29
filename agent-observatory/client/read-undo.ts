import type { ReadReceipt } from "../shared/read-state";

/**
 * 标记已读 can be taken back for a few seconds (fork), the way Gmail holds a sent mail: the host has no way to raise an
 * attention flag again once cleared, so the mark is not sent while it can still be undone. It is held here, the pages show
 * it as read at once (they put `receipts` over the server's, `useHeldReads`), and it is sent when the time is up, when
 * another mark follows, or when something needs it on the server (`settleReads`). Undo sends nothing.
 *
 * One store for every open view of the plugin; the popup is drawn by the view the mark was made in (`scope`).
 */
export const READ_UNDO_MS = 5000;

export interface HeldRead {
  /** The view that shows the popup (client/read-undo-toast.tsx). */ scope: string;
  agentId: string;
  /** What the server is expected to store for this mark: the pages read it as read while it is held and on its way. */ receipt: ReadReceipt;
  /** Sends the mark and applies its answer (the server's receipt is in the cache by then). Whether the result is read now; it reports a refusal itself. */ commit: () => Promise<boolean>;
  /** The mark was taken back and nothing was sent: put the page back as it was. */ revert: () => void;
}
export interface ReadUndoState {
  /** The mark that can still be undone. */ held: { id: number; scope: string; agentId: string } | null;
  /** Receipts of the held mark and of those sent and not answered yet. */ receipts: readonly ReadReceipt[];
}

const NONE: readonly ReadReceipt[] = [];
let state: ReadUndoState = { held: null, receipts: NONE };
let current: (HeldRead & { id: number; timer: ReturnType<typeof setTimeout> }) | null = null;
const sending = new Map<number, { receipt: ReadReceipt; done: Promise<boolean> }>();
const listeners = new Set<() => void>();
let sequence = 0;

function publish() {
  const receipts = [...[...sending.values()].map(item => item.receipt), ...(current ? [current.receipt] : [])];
  state = { held: current ? { id: current.id, scope: current.scope, agentId: current.agentId } : null, receipts: receipts.length ? receipts : NONE };
  for (const listener of [...listeners]) listener();
}

/** Holds a mark for `delay` ms. Only one is held: the one before is sent now, as a new action in Gmail settles the last. */
export function holdRead(read: HeldRead, delay = READ_UNDO_MS): number {
  flushRead();
  const id = ++sequence;
  current = { ...read, id, timer: setTimeout(() => { if (current?.id === id) flushRead(); }, delay) };
  publish();
  return id;
}

/** Sends the held mark now (`scope`: only if that view holds it). Its receipt stays shown until the answer is applied. */
export function flushRead(scope?: string): void {
  if (!current || scope !== undefined && current.scope !== scope) return;
  const entry = current;
  clearTimeout(entry.timer); current = null;
  // Started in this very call: a view going away (closed, the app put in the background) still gets its request out.
  let sent: Promise<boolean>;
  try { sent = entry.commit(); } catch { sent = Promise.resolve(false); }
  // Whatever the answer, the receipt the mark was shown with goes when it is over: one task later, as the cache tells the
  // pages of the server's receipt on a timer, and the row must not read unread in between.
  const done = Promise.resolve(sent).catch(() => false).then(read => new Promise<boolean>(resolve => setTimeout(() => { sending.delete(entry.id); publish(); resolve(read === true); }, 0)));
  sending.set(entry.id, { receipt: entry.receipt, done });
  publish();
}

/** Takes the held mark back. False once it is no longer held (sent, or another one took its place). */
export function undoRead(id: number): boolean {
  if (current?.id !== id) return false;
  const entry = current;
  clearTimeout(entry.timer); current = null;
  publish();
  entry.revert();
  return true;
}

/**
 * Sends the held mark and waits for every mark on its way. Before anything that relies on the server knowing: 归档 (an
 * archived Agent counts as read only by its receipt) and a quick reply (which starts the next turn). False when one of
 * them was refused: the pages showed that result as read and it is not, so what relied on it should not go on.
 */
export async function settleReads(): Promise<boolean> {
  flushRead();
  return (await Promise.all([...sending.values()].map(item => item.done))).every(Boolean);
}

export const readUndoState = (): ReadUndoState => state;
export function subscribeReadUndo(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/**
 * The receipt a mark is shown with before the server answers: `token` is the completion the server stores it for
 * (server/read-state.ts `completionToken`). Its read time is never before what it reads, also on a device whose clock runs
 * behind the host's, or the pages would not count it (shared/model.ts `applyReadReceipt`).
 */
export function heldReceipt(agent: { id: string; lastUserMessageAt: string | null; lastExecutionAt?: string | null }, token: string, now = Date.now()): ReadReceipt {
  const at = (value: string | null | undefined) => { const parsed = Date.parse(value ?? ""); return Number.isFinite(parsed) ? parsed : 0; };
  return { agentId: agent.id, completionAt: token, lastUserMessageAt: agent.lastUserMessageAt, readAt: new Date(Math.max(now, at(token), at(agent.lastExecutionAt))).toISOString() };
}
