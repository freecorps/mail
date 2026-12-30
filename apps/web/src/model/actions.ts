// A multi-selection goes in steps of one transaction each. Undo restores each thread’s previous state.
import { inSteps } from "@freecorps/mail-core";
import { useCallback, useMemo } from "react";
import type { EmberClient } from "@freecorps/ember-client";
import { useEmberClient, useMutation } from "@freecorps/ember-react";
import { toast } from "sonner";
import { useI18n } from "@/i18n/context";
import { plural } from "@/i18n/strings";
import { api, type ThreadStatus } from "@/lib/api";

export interface ActionTarget {
  threadId: string;
  /** Null when the caller does not know it (search hits carry none). */
  status: ThreadStatus | null;
  unread: boolean;
}

/** What an action needs from a list row. */
export const toTarget = (r: { threadId: string; status: ThreadStatus | null; unread: boolean }): ActionTarget => ({
  threadId: r.threadId,
  status: r.status,
  unread: r.unread,
});

/** A thread's status from its loaded conversation (the open one, or one opened before), if the client has it. */
export const cachedStatus = (client: EmberClient, threadId: string): ThreadStatus | null =>
  client.localQueryResult(api.inbox.thread, { threadId }).value?.thread.status ?? null;

/**
 * The status a thread has before an action changes it, for undo only: the target's, else the loaded conversation's
 * (both known at once; read before the optimistic patch), else the server's, from one read sent before the write (same
 * connection, so it sees the thread as it was). Null when it cannot be known: that thread has nothing to undo.
 */
export function statusBefore(client: EmberClient, x: ActionTarget): ThreadStatus | null | Promise<ThreadStatus | null> {
  const known = x.status ?? cachedStatus(client, x.threadId);
  if (known) return known;
  return client.query(api.inbox.thread, { threadId: x.threadId }).then(
    (d) => d.thread.status,
    () => null,
  );
}

/** How long the "Desfazer" toast stays: long enough to notice and reach it. */
export const UNDO_MS = 6000;

export function useThreadActions() {
  const { t, locale } = useI18n();
  const client = useEmberClient();
  const report = useCallback((p: Promise<unknown>) => void p.catch(() => toast.error(t("common.error"), { id: "thread-error" })), [t]);
  const bulkStatus = useMutation(api.inbox.bulkSetStatus);
  const bulkRead = useMutation(api.inbox.bulkMarkRead);
  const bulkAssign = useMutation(api.inbox.bulkAssign);
  const bulkDelete = useMutation(api.inbox.bulkDelete);
  const setStatus = useMutation(api.inbox.setStatus);
  const markRead = useMutation(api.inbox.markRead);
  const markUnread = useMutation(api.inbox.markUnread);
  const assignTo = useMutation(api.inbox.assign);
  const reportSpam = useMutation(api.inbox.reportSpam);
  const notSpam = useMutation(api.inbox.notSpam);
  const setRule = useMutation(api.inbox.setSenderRule);

  /**
   * Archives the threads, or reopens them when every one is archived already (the `e` toggle), at once (optimistic).
   * The toast says what happened and undoes it: each thread goes back to the status it had before. Rows without one
   * (search hits) have it read alongside the write; Desfazer waits for that read, and the toast drops Desfazer when
   * nothing turns out to be undoable (statuses unknown, or already what the action set).
   */
  const archive = useCallback(
    (targets: readonly ActionTarget[]) => {
      if (!targets.length) return;
      const reopen = targets.every((x) => x.status === "closed");
      const status: ThreadStatus = reopen ? "open" : "closed";
      // Read first (the cache before the optimistic patch, the server read before the write), never waited on here.
      const before = targets.map((x) => statusBefore(client, x));
      const statuses = Promise.all(before.map((value) => Promise.resolve(value)));
      if (targets.length > 1)
        report(
          inSteps(
            targets.map((x) => x.threadId),
            (threadIds) => bulkStatus({ threadIds, status }),
          ),
        );
      else for (const x of targets) report(setStatus({ threadId: x.threadId, status }));
      const restore = (was: ReadonlyArray<ThreadStatus | null>) =>
        targets.flatMap((x, i) => (was[i] && was[i] !== status ? [{ threadId: x.threadId, status: was[i]! }] : []));
      const n = targets.length;
      const message =
        n === 1
          ? reopen
            ? t("thread.reopened")
            : t("thread.archived")
          : t(plural(locale, reopen ? "list.reopenedMany" : "list.archivedMany", n), { count: n });
      const id = toast(message, {
        duration: UNDO_MS,
        action: {
          label: t("common.undo"),
          onClick: () => {
            void statuses.then((was) => {
              for (const x of restore(was)) report(setStatus(x));
            });
          },
        },
      });
      if (before.some((b) => b instanceof Promise)) {
        void statuses.then((was) => {
          if (!restore(was).length) toast(message, { id, duration: UNDO_MS, action: undefined });
        });
      }
    },
    [bulkStatus, report, client, setStatus, t, locale],
  );

  /**
   * Moves the threads to Spam (`!`, the bulk bar, the thread's Spam menu), or out of it when every one is spam
   * already ("Não é spam", which also removes the rules blocking their senders, as everywhere). Desfazer puts each one
   * back to the status it had, read as `archive` reads it, and is dropped when nothing turns out to be undoable.
   */
  const spam = useCallback(
    (targets: readonly ActionTarget[]) => {
      if (!targets.length) return;
      const back = targets.every((x) => x.status === "spam");
      const n = targets.length;
      if (back) {
        const done = targets.map((x) =>
          notSpam({ threadId: x.threadId, unblock: true }).catch(() => {
            toast.error(t("common.error"), { id: "thread-error" });
            return null;
          }),
        );
        toast(n === 1 ? t("spam.unmarked") : t(plural(locale, "spam.unmarkedMany", n), { count: n }), {
          duration: UNDO_MS,
          action: {
            label: t("common.undo"),
            // Back to Spam, and the blocking rules it removed are set again.
            onClick: () => {
              for (const x of targets) report(setStatus({ threadId: x.threadId, status: "spam" }));
              void Promise.all(done).then((rs) => {
                for (const r of rs) for (const rule of r?.rules ?? []) report(setRule(rule));
              });
            },
          },
        });
        return;
      }
      const before = targets.map((x) => statusBefore(client, x));
      for (const x of targets) report(reportSpam({ threadId: x.threadId }));
      const message = n === 1 ? t("spam.marked") : t(plural(locale, "spam.markedMany", n), { count: n });
      const settled = Promise.all(before.map((b) => Promise.resolve(b)));
      const restore = (was: ReadonlyArray<ThreadStatus | null>) =>
        targets.flatMap((x, i) => (was[i] && was[i] !== "spam" ? [{ threadId: x.threadId, status: was[i]! }] : []));
      const id = toast(message, {
        duration: UNDO_MS,
        action: {
          label: t("common.undo"),
          onClick: () => void settled.then((was) => restore(was).forEach((x) => report(setStatus(x)))),
        },
      });
      void settled.then((was) => {
        if (!restore(was).length) toast(message, { id, duration: UNDO_MS, action: undefined });
      });
    },
    [report, client, notSpam, reportSpam, setRule, setStatus, t, locale],
  );

  /** Marks them read when any is unread, else unread (the bulk bar's one toggle). */
  const toggleRead = useCallback(
    (targets: readonly ActionTarget[]) => {
      const read = targets.some((x) => x.unread);
      if (targets.length > 1)
        return report(
          inSteps(
            targets.filter((x) => x.unread === read).map((x) => x.threadId),
            (threadIds) => bulkRead({ threadIds, read }),
          ),
        );
      for (const x of targets) {
        if (read && x.unread) report(markRead({ threadId: x.threadId }));
        else if (!read) report(markUnread({ threadId: x.threadId }));
      }
    },
    [bulkRead, report, markRead, markUnread],
  );

  const assign = useCallback(
    (targets: readonly ActionTarget[], userId: string | null) => {
      if (targets.length > 1)
        return report(
          inSteps(
            targets.map((x) => x.threadId),
            (threadIds) => bulkAssign({ threadIds, userId }),
          ),
        );
      for (const x of targets) report(assignTo({ threadId: x.threadId, userId }));
    },
    [bulkAssign, report, assignTo],
  );

  /** Any status; archiving goes through `archive` (it offers Desfazer). */
  const setStatusOf = useCallback(
    (targets: readonly ActionTarget[], status: ThreadStatus) => {
      if (status === "closed") return archive(targets);
      if (targets.length > 1)
        report(
          inSteps(
            targets.map((x) => x.threadId),
            (threadIds) => bulkStatus({ threadIds, status }),
          ),
        );
      else for (const x of targets) report(setStatus({ threadId: x.threadId, status }));
    },
    [bulkStatus, report, archive, setStatus],
  );

  return useMemo(
    () => ({ bulkDelete, archive, toggleRead, assign, spam, setStatus: setStatusOf }),
    [bulkDelete, archive, toggleRead, assign, spam, setStatusOf],
  );
}
