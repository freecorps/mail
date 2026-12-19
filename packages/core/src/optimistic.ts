import type { Thread, View, ViewCount } from "./inbox";
import type { ThreadsArgs } from "./index";

const ACTIVE = new Set(["open", "waiting"]);

/** Whether a thread is snoozed now (Ember 0.7: out of every list and count but "Adiadas"). */
export const isSnoozed = (t: Pick<Thread, "snoozed">): boolean => t.snoozed === true;
export const tagged = (t: Thread, tag: string | undefined) => tag === undefined || (t.tags?.includes(tag) ?? false);

/**
 * The server's view rules (apps/api `inbox:view`): which threads a view (and status, and tag) lists. A snoozed thread
 * is only in `snoozed`; every other view leaves it out until it wakes.
 */
export function viewRule(viewer: string | null, view: View, status: string | undefined, tag?: string): (t: Thread) => boolean {
  const inStatus = (t: Thread, fallback: (t: Thread) => boolean) => (status ? t.status === status : fallback(t));
  const rule = ((): ((t: Thread) => boolean) => {
    switch (view) {
      case "all":
        return (t) => inStatus(t, () => true);
      case "waiting":
        return (t) => t.status === "waiting";
      case "assigned":
        return (t) => viewer !== null && t.assignee === viewer && inStatus(t, (x) => ACTIVE.has(x.status));
      case "unread":
        return (t) => t.unreadCount > 0 && inStatus(t, (x) => ACTIVE.has(x.status));
      case "snoozed":
        return (t) => inStatus(t, () => true);
    }
  })();
  const snoozedView = view === "snoozed";
  return (t) => isSnoozed(t) === snoozedView && tagged(t, tag) && rule(t);
}

/** A mailbox list's rule (`inbox:threads`): its status, and no snoozed thread unless it asks for them. */
export function listKeeps(args: ThreadsArgs, t: Thread): boolean {
  return (
    args.mailbox === t.mailbox &&
    (args.status === undefined || args.status === t.status) &&
    (args.unread === undefined || args.unread === t.unreadCount > 0) &&
    (args.assignee === undefined || args.assignee === (t.assignee ?? null)) &&
    isSnoozed(t) === (args.snoozed === true) &&
    tagged(t, args.tag)
  );
}

/** Moves one count for a thread that was (`was`) and is (`is`) counted in it. */
export function moved(c: ViewCount, was: boolean, is: boolean, before: Thread, after: Thread | null): ViewCount {
  return {
    ...c,
    threads: Math.max(0, c.threads + (is ? 1 : 0) - (was ? 1 : 0)),
    unread: Math.max(0, c.unread + (is && after ? after.unreadCount : 0) - (was ? before.unreadCount : 0)),
  };
}
