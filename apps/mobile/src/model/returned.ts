// A send queued offline that the server refused after the app was closed and opened again: the composer that wrote it is
// gone, so its text comes back from the queued mutation itself (`onRestoredMutationResult`). They wait here until a
// screen can show them (signed in as who wrote them, unlocked, no sheet open), one at a time.
import type { PendingMutationRecord } from "@freecorps/ember-client";
import type { AttachmentArg } from "../lib/uploads";
import { replySubject } from "./compose";
import { replaceFailure, sendFailure, threadGone, type FailureNotice } from "./replace";
import { scheduleFailure } from "./schedule";
import { takeSentFrom, type SentFrom } from "./sent-from";
import type { UndoneCompose } from "./undone-compose";

export interface ReturnedSend {
  /** Who wrote it: shown to nobody else. */
  owner: string;
  notice: FailureNotice;
  params: Record<string, string>;
  compose: UndoneCompose;
}

type SendArgs = {
  threadId?: string; messageId?: string; mailbox?: string; draftId?: string; replaceEmailId?: string;
  to?: string[]; cc?: string[]; bcc?: string[]; subject?: string; text?: string; sendAt?: number; bodyHtml?: string; signature?: boolean; attachments?: AttachmentArg[];
};

export function returnedSend(fn: string, args: Record<string, unknown>, error: unknown, from: SentFrom | null = null): Omit<ReturnedSend, "owner"> | null {
  const why = replaceFailure(error);
  if (!/^inbox:(reply|compose|forward)$/.test(fn) || why === "dropped") return null;
  const a = args as SendArgs;
  const orphan = threadGone(error);
  const reply = fn === "inbox:reply" && !orphan;
  const files = a.attachments ?? [];
  // A replaced send's files open nothing once it is gone, and nobody knows here which ones were its.
  const lost = !!a.replaceEmailId && (why === "gone" || (orphan && fn === "inbox:reply"));
  const mailbox = a.mailbox ?? from?.mailbox ?? "";
  const to = fn === "inbox:reply" && orphan && from ? [from.contact] : (a.to ?? []);
  const notice: FailureNotice = why === "gone"
    ? { title: "compose.notSent", body: files.length ? "compose.replaceGoneFiles" : "compose.replaceGone" }
    : orphan
      ? { title: "compose.notSent", body: (lost && files.length) || (fn === "inbox:forward" && from?.files !== false) ? "compose.threadGoneFiles" : !from && fn === "inbox:reply" ? "compose.threadGoneTo" : "compose.threadGone" }
      : a.sendAt ? scheduleFailure(error) : sendFailure(error);
  return {
    notice,
    params: reply
      ? { threadId: a.threadId!, mode: a.cc?.length ? "all" : "reply" }
      : fn === "inbox:forward" && !orphan
        ? { forwardThread: a.threadId!, forwardMessage: a.messageId! }
        : { ...(mailbox ? { mailbox } : {}), ...(a.draftId && !orphan ? { draftId: a.draftId } : {}) },
    compose: {
      ...(a.replaceEmailId && !lost ? { replaceEmailId: a.replaceEmailId } : { refused: true }),
      ...(reply ? { threadId: a.threadId! } : {}),
      ...(a.signature === false ? { signature: false } : {}),
      ...(a.bodyHtml ? { bodyHtml: a.bodyHtml } : {}),
      mailbox,
      to, cc: a.cc ?? [], bcc: a.bcc ?? [], subject: a.subject ?? (from ? replySubject(from.subject) : ""), text: a.text ?? "",
      attachments: lost ? [] : files,
    },
  };
}

let waiting: readonly ReturnedSend[] = [];
const listeners = new Set<() => void>();
const set = (next: readonly ReturnedSend[]) => {
  waiting = next;
  for (const l of listeners) l();
};

export const returned = {
  add: (r: ReturnedSend) => set([...waiting, r]),
  /** Shown. */
  remove: (r: ReturnedSend) => set(waiting.filter((x) => x !== r)),
  /** Sign-out: nothing of this account may come back. */
  clear: () => set([]),
  get: () => waiting,
  subscribe(l: () => void) {
    listeners.add(l);
    return () => void listeners.delete(l);
  },
};

/** The client's `onRestoredMutationResult`. */
export async function restoredResult(m: Pick<PendingMutationRecord, "fn" | "args" | "identity" | "lastUser">, r: { ok: true } | { ok: false; error: unknown }): Promise<void> {
  const from = await takeSentFrom(m.args.requestId);
  const owner = (m.identity ?? m.lastUser)?.subject;
  const back = r.ok ? null : returnedSend(m.fn, m.args, r.error, from);
  if (back && owner) returned.add({ ...back, owner });
}
