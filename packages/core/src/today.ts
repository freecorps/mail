import type { Thread } from "./inbox";

/** A conversation waiting on the contact for longer than this is due a follow-up. */
export const STALE_MS = 24 * 3_600_000;
/** Rows per section; the rest is a count. */
export const TODAY_ROWS = 5;
/** Waiting threads read to find the stale ones (newest first, so the stale ones are the tail). */
export const WAITING_SCAN = 100;

/** Waiting threads whose last message is older than `ms`, the longest waiting first. */
export function staleWaiting(rows: readonly Thread[], now: number, ms = STALE_MS): Thread[] {
  return rows.filter((t) => now - t.lastMessageAt > ms).sort((a, b) => a.lastMessageAt - b.lastMessageAt);
}

/**
 * Whether stale threads exist past the rows scanned: the list is newest first, so when it is not done and its oldest
 * scanned row is already stale, every unseen (older) row is stale too.
 */
export function overdueBeyondScan(page: readonly Thread[], isDone: boolean, now: number, ms = STALE_MS): boolean {
  const oldest = page.at(-1);
  return !isDone && !!oldest && now - oldest.lastMessageAt > ms;
}
