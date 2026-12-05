/**
 * Back and forward through the page's views (fork), like an editor's Go Back / Go Forward: every place you open (a view tab,
 * an Agent's detail, a status scope) is a step; going back and then somewhere new drops the steps ahead, as a browser does.
 * Pure, so the page keeps the list where it likes (per host, across leaving and reopening the screen) and the tests read it.
 */
export interface NavHistory<T> { readonly entries: readonly T[]; readonly index: number }
export const NAV_HISTORY_LIMIT = 50;

export const navKey = (location: unknown): string => JSON.stringify(location);

export function createHistory<T>(first: T): NavHistory<T> { return { entries: [first], index: 0 }; }

export function currentOf<T>(history: NavHistory<T>): T { return history.entries[history.index]!; }

/** A new place: the same as the current one is no step; the steps ahead are dropped; the oldest go beyond `limit`. */
export function visit<T>(history: NavHistory<T>, location: T, limit = NAV_HISTORY_LIMIT): NavHistory<T> {
  if (navKey(currentOf(history)) === navKey(location)) return history;
  const entries = [...history.entries.slice(0, history.index + 1), location].slice(-Math.max(1, limit));
  return { entries, index: entries.length - 1 };
}

/** The current place has settled into another (a saved view restored on opening): no new step. */
export function replaceCurrent<T>(history: NavHistory<T>, location: T): NavHistory<T> {
  if (navKey(currentOf(history)) === navKey(location)) return history;
  const entries = [...history.entries];
  entries[history.index] = location;
  return { entries, index: history.index };
}

export const canStep = (history: NavHistory<unknown>, delta: -1 | 1): boolean => {
  const index = history.index + delta;
  return index >= 0 && index < history.entries.length;
};

/** One step back (-1) or forward (1), or null at either end. */
export function step<T>(history: NavHistory<T>, delta: -1 | 1): NavHistory<T> | null {
  return canStep(history, delta) ? { entries: history.entries, index: history.index + delta } : null;
}
