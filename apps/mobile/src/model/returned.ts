// A send queued offline that the server refused after the app was closed and opened again: the composer that wrote it is
// gone, so its text comes back from the queued mutation itself (`onRestoredMutationResult`). They wait here until a
// screen can show them (signed in, unlocked, no composer open), one at a time. Pure: tested in vitest.
import type { AttachmentArg } from "../lib/uploads";
import { replaceFailure, sendFailure, threadGone, type FailureNotice } from "./replace";
import type { UndoneCompose } from "./undone-compose";

export interface ReturnedSend {
  notice: FailureNotice;
  params: Record<string, string>;
  compose: UndoneCompose;
}

type SendArgs = {
  threadId?: string; messageId?: string; mailbox?: string; draftId?: string; replaceEmailId?: string;
  to?: string[]; cc?: string[]; bcc?: string[]; subject?: string; text?: string; bodyHtml?: string; signature?: boolean; attachments?: AttachmentArg[];
};

export function returnedSend(fn: string, args: Record<string, unknown>, error: unknown): ReturnedSend | null {
  const why = replaceFailure(error);
  if (!/^inbox:(reply|compose|forward)$/.test(fn) || why === "dropped") return null;
  const a = args as SendArgs;
  const orphan = threadGone(error);
  const reply = fn === "inbox:reply" && !orphan;
  const files = a.attachments ?? [];
  // A replaced send's files open nothing once it is gone, and nobody knows here which ones were its.
  const lost = !!a.replaceEmailId && (why === "gone" || (orphan && fn === "inbox:reply"));
  const notice: FailureNotice = why === "gone"
    ? { title: "compose.notSent", body: files.length ? "compose.replaceGoneFiles" : "compose.replaceGone" }
    : orphan
      ? { title: "compose.notSent", body: (lost && files.length) || fn === "inbox:forward" ? "compose.threadGoneFiles" : "compose.threadGone" }
      : sendFailure(error);
  return {
    notice,
    params: reply
      ? { threadId: a.threadId!, mode: a.cc?.length ? "all" : "reply" }
      : fn === "inbox:forward" && !orphan
        ? { forwardThread: a.threadId!, forwardMessage: a.messageId! }
        : { ...(a.mailbox ? { mailbox: a.mailbox } : {}), ...(a.draftId && !orphan ? { draftId: a.draftId } : {}) },
    compose: {
      ...(a.replaceEmailId && !lost ? { replaceEmailId: a.replaceEmailId } : { refused: true }),
      ...(reply ? { threadId: a.threadId! } : {}),
      ...(a.signature === false ? { signature: false } : {}),
      ...(a.bodyHtml ? { bodyHtml: a.bodyHtml } : {}),
      mailbox: a.mailbox ?? "",
      to: a.to ?? [], cc: a.cc ?? [], bcc: a.bcc ?? [], subject: a.subject ?? "", text: a.text ?? "",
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
  add: (r: ReturnedSend | null) => void (r && set([...waiting, r])),
  /** The oldest one, once shown. */
  shift: () => set(waiting.slice(1)),
  /** Sign-out: nothing of this account may come back. */
  clear: () => set([]),
  get: () => waiting,
  subscribe(l: () => void) {
    listeners.add(l);
    return () => void listeners.delete(l);
  },
};
