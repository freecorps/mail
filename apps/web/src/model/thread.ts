// View model of the thread screen: the conversation, attachment URLs, and the actions (all optimistic; queued while
// reconnecting; see lib/optimistic.ts).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useConnectionState, useMutation, useQuerySnapshot } from "@freecorps/ember-react";
import { useDevData } from "@/dev/data";
import { fixtureThread } from "@/dev/fixtures";
import { api, type Message, type Thread } from "@/lib/api";
import { isOptimisticId } from "@/lib/optimistic";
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

export function useThread(threadId: string) {
  // Dev only (break-ui): a fixture row of `?data=` opens its fixture conversation; production builds drop it.
  const dev = useDevData();
  const [devNow] = useState(() => Date.now());
  const fx = useMemo(
    () => (import.meta.env.DEV && dev && threadId.startsWith("fx_") ? fixtureThread(dev, threadId, devNow) : null),
    [dev, threadId, devNow],
  );
  const live = useQuerySnapshot(api.inbox.thread, fx ? "skip" : { threadId });
  const s = fx ? { ...live, status: "success" as const, value: fx, error: undefined, source: "server" as const } : live;
  const urlsSnap = useQuerySnapshot(
    api.inbox.attachments,
    !isOptimisticId(threadId) && s.value?.messages.some((m) => m.attachments.length) ? { threadId } : "skip",
  );
  const { online } = useConnectionState();
  const markRead = useMutation(api.inbox.markRead);
  const markUnread = useMutation(api.inbox.markUnread);
  const setStatus = useMutation(api.inbox.setStatus);
  const assignTo = useMutation(api.inbox.assign);
  const replyM = useMutation(api.inbox.reply);
  const noteM = useMutation(api.inbox.note);

  const thread: Thread | null = s.value?.thread ?? null;
  const urls = urlsSnap.value;
  const items = useMemo(() => messageItems(s.value?.messages ?? [], urls), [s.value, urls]);

  // Opening an unread thread marks it read, once per visit (marking it unread again afterwards sticks).
  const marked = useRef(false);
  useEffect(() => {
    if (!thread || marked.current || isOptimisticId(thread._id) || fx) return;
    if (!thread.unreadCount) {
      marked.current = true;
      return;
    }
    const timer = setTimeout(() => {
      marked.current = true;
      void markRead({ threadId }).catch(() => {
        marked.current = false;
      });
    }, 500);
    return () => clearTimeout(timer);
  }, [thread, threadId, markRead, fx]);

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
  /** Resolves when the server confirmed (the optimistic message shows right away, also offline). */
  const reply = useCallback(
    (text: string, cc?: string[]) => replyM({ threadId, text: text.trim(), ...(cc?.length ? { cc } : {}) }),
    [threadId, replyM],
  );
  const note = useCallback((text: string) => noteM({ threadId, text: text.trim() }), [threadId, noteM]);

  return {
    status: (s.status === "success" ? "ready" : s.status) as LoadStatus,
    error: s.error ?? null,
    source: (s.source ?? "server") as Source,
    thread,
    marks: s.value?.marks ?? [],
    items,
    attachmentUrls: urls ?? {},
    online,
    canReply: !!thread && thread.status !== "spam",
    toggleRead,
    toggleArchive,
    assign,
    reply,
    note,
  };
}

export function useMembers(mailbox: string | null) {
  const s = useQuerySnapshot(api.inbox.members, mailbox ? { mailbox } : "skip");
  return { members: s.value ?? [], status: (s.status === "success" ? "ready" : s.status) as LoadStatus };
}

/** A run of older messages folded into one "N earlier messages" line. */
export type Fold = { kind: "message"; index: number } | { kind: "fold"; from: number; count: number };

/**
 * Which messages show (each one collapsed or open) and which fold into a single line: a long conversation keeps its
 * first message and the last three, the rest behind "N mensagens anteriores" until asked for.
 */
export function foldMessages(count: number, showAll: boolean): Fold[] {
  const all = Array.from({ length: count }, (_, index): Fold => ({ kind: "message", index }));
  if (showAll || count <= 5) return all;
  return [all[0]!, { kind: "fold", from: 1, count: count - 4 }, ...all.slice(count - 3)];
}
