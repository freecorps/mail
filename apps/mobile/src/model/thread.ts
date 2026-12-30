// View model of the thread screen: the conversation, attachment URLs, and the actions (all optimistic and queued
// offline; see offline/optimistic.ts).
import { useCallback, useEffect, useMemo, useRef } from "react";
import { useConnectionState, useMutation, useQuerySnapshot } from "@freecorps/ember-react-native";
import type { AttachmentArg } from "../lib/uploads";
import { newRequestId } from "../lib/request-id";
import { api, type Message, type Thread, type ThreadStatus } from "../api";
import { isOptimisticId } from "../offline/optimistic";
import type { LoadStatus, Source } from "./threads";

/** Where an email the thread sent is, for its marker. */
export type DeliveryState = "pending" | "sent" | "delivered" | "delayed" | "failed" | "spam" | "canceled";

/**
 * The marker of an outbound message from its email's status (`delivery`): sending, sent (accepted by the provider),
 * delivered (the recipient's server took it), delayed, not delivered, marked as spam, canceled. Null without one
 * (notes, inbound, or an email the API no longer has).
 */
export function deliveryState(m: { direction: string; delivery?: { status: string } | null }): DeliveryState | null {
  if (m.direction !== "outbound" || !m.delivery) return null;
  switch (m.delivery.status) {
    case "scheduled":
    case "queued":
    case "sending":
      return "pending";
    case "sent":
      return "sent";
    case "delivered":
      return "delivered";
    case "delivery_delayed":
      return "delayed";
    case "complained":
      return "spam";
    case "canceled":
      return "canceled";
    case "bounced":
    case "failed":
    case "suppressed":
    case "rejected":
      return "failed";
    default:
      return null;
  }
}

export interface MessageItem {
  message: Message;
  /** Optimistic (not confirmed by the server yet). */
  pending: boolean;
  /** Inline images of this message: Content-ID → URL. */
  cid: Record<string, string>;
}

/** `Content-ID` → URL for the inline attachments whose URL is known. */
const emptyCid = Object.freeze({});
const cidCache = new WeakMap<Message, { urls: Record<string, string | null> | undefined; value: Record<string, string> }>();
export function cidMap(m: Message, urls: Record<string, string | null> | undefined): Record<string, string> {
  if (!m.attachments.length || !urls) return emptyCid;
  const cached = cidCache.get(m);
  if (cached && cached.urls === urls) return cached.value;
  const out: Record<string, string> = {};
  for (const a of m.attachments) {
    const u = urls?.[a.file];
    if (a.contentId && u) out[a.contentId.replace(/^<|>$/g, "")] = u;
  }
  const value = Object.keys(out).length ? out : emptyCid;
  cidCache.set(m, { urls, value });
  return value;
}

export function messageItems(messages: readonly Message[], urls: Record<string, string | null> | undefined): MessageItem[] {
  return messages.map((m) => ({ message: m, pending: isOptimisticId(m._id), cid: cidMap(m, urls) }));
}

/**
 * `peek` for a context-menu preview (iOS `Link.Preview`): no timeline. `markOnOpen: false`: peeking, or a screen behind
 * another, does not read the conversation.
 */
export function useThread(threadId: string, { markOnOpen = true, peek = false }: { markOnOpen?: boolean; peek?: boolean } = {}) {
  const s = useQuerySnapshot(api.inbox.thread, { threadId });
  const urlsSnap = useQuerySnapshot(api.inbox.attachments, !isOptimisticId(threadId) && s.value?.messages.some((m) => m.attachments.length) ? { threadId } : "skip");
  const { online } = useConnectionState();
  const markRead = useMutation(api.inbox.markRead);
  const markUnread = useMutation(api.inbox.markUnread);
  const setStatus = useMutation(api.inbox.setStatus);
  const assignTo = useMutation(api.inbox.assign);
  const replyM = useMutation(api.inbox.reply);
  const noteM = useMutation(api.inbox.note);
  const deleteM = useMutation(api.inbox.deleteThread);

  // The device's copy goes on answering for a conversation the server no longer gives (deleted by a colleague, its only
  // message, a scheduled one, canceled or edited, or no more access to the mailbox): the timeline, which has no copy here, tells.
  const timeline = useQuerySnapshot(api.inbox.activity, peek || isOptimisticId(threadId) ? "skip" : { threadId });
  const gone = (s.status === "success" && s.value === null) || /thread not found|no access to mailbox/i.test(timeline.error?.message ?? "");
  const thread: Thread | null = gone ? null : (s.value?.thread ?? null);
  const urls = urlsSnap.value;
  const items = useMemo(() => messageItems(s.value?.messages ?? [], urls), [s.value, urls]);

  // Opening an unread thread marks it read, once per visit (marking it unread again afterwards sticks).
  const marked = useRef(false);
  useEffect(() => {
    if (!markOnOpen || !thread || marked.current || isOptimisticId(thread._id)) return;
    marked.current = true;
    if (thread.unreadCount > 0) markRead({ threadId }).catch(() => {});
  }, [thread, threadId, markRead, markOnOpen]);

  const swallow = (p: Promise<unknown>) => void p.catch(() => {});
  const toggleRead = useCallback(() => {
    if (!thread) return;
    swallow(thread.unreadCount > 0 ? markRead({ threadId }) : markUnread({ threadId }));
  }, [thread, threadId, markRead, markUnread]);
  const toggleArchive = useCallback(() => {
    if (!thread) return;
    swallow(setStatus({ threadId, status: thread.status === "closed" ? "open" : "closed" }));
  }, [thread, threadId, setStatus]);
  const assign = useCallback((userId: string | null) => swallow(assignTo({ threadId, userId })), [threadId, assignTo]);
  /** The header's status menu. */
  const changeStatus = useCallback((status: ThreadStatus) => swallow(setStatus({ threadId, status })), [threadId, setStatus]);
  /** Deletes the conversation for good (the screen closes first). */
  const remove = useCallback(() => swallow(deleteM({ threadId })), [threadId, deleteM]);
  /** Puts threads back to a status (undo of an archive). */
  const restoreStatus = useCallback((id: string, status: ThreadStatus) => swallow(setStatus({ threadId: id, status })), [setStatus]);
  /** Resolves when the server confirmed (the optimistic message shows right away, also offline). */
  const reply = useCallback(
    (text: string, attachments?: AttachmentArg[], cc?: string[]) =>
      replyM({ threadId, text: text.trim(), requestId: newRequestId(), ...(cc?.length ? { cc } : {}), ...(attachments?.length ? { attachments } : {}) }),
    [threadId, replyM],
  );
  const note = useCallback((text: string) => noteM({ threadId, text: text.trim() }), [threadId, noteM]);

  return {
    status: (s.status === "success" ? "ready" : s.status) as LoadStatus,
    error: s.error ?? null,
    /** The server (or the optimistic delete) said there is no such conversation: gone, not failed. */
    gone,
    activity: timeline.value,
    source: (s.source ?? "server") as Source,
    thread,
    marks: s.value?.marks ?? [],
    items,
    attachmentUrls: urls ?? {},
    online,
    canReply: !!thread && thread.status !== "spam",
    toggleRead,
    toggleArchive,
    restoreStatus,
    changeStatus,
    remove,
    assign,
    reply,
    note,
  };
}

/**
 * A conversation made only of a scheduled message goes away with it (canceled, or edited: the new version starts
 * another one), and so does its screen, once nothing (the composer) is over it (`active`). Returns the way out for
 * whoever deletes the conversation: the screen is left once.
 */
export function useLeaveWithSchedule(vm: Pick<ReturnType<typeof useThread>, "status" | "thread" | "items">, active: boolean, leave: () => void): () => void {
  const only = useRef(false);
  if (vm.thread) only.current = vm.items.length > 0 && vm.items.every((i) => i.message.scheduledFor !== undefined);
  const left = useRef(false);
  const once = useCallback(() => {
    if (left.current) return;
    left.current = true;
    leave();
  }, [leave]);
  const vanished = !vm.thread && vm.status !== "loading" && only.current;
  useEffect(() => {
    if (vanished && active) once();
  }, [vanished, active, once]);
  return once;
}

export function useMembers(mailbox: string | null) {
  const s = useQuerySnapshot(api.inbox.members, mailbox ? { mailbox } : "skip");
  return { members: s.value ?? [], status: (s.status === "success" ? "ready" : s.status) as LoadStatus };
}
