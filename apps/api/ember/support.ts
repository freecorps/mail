// Hooks the email component calls (function handles in ember.config.ts), in the transaction that files the message.
import { v } from "@freecorps/ember-server";
import { components, internalMutation, type QueryCtx } from "./_generated/server";
import { PushNotifications } from "@freecorps/ember-push";
import { eventTypeOf } from "../src/webhooks.ts";
import { canSeeWith, owners, type Member } from "./access.ts";
import { badgeCountsOf, rememberDelivery } from "./inbox.ts";
import { inboundPushes, prefsOf, type InboundEvent } from "./notifications.ts";
import { quietNames } from "./quiet.ts";
import { noteInbound } from "./ephemeral.ts";
import { emailEventData, emit } from "./webhooks.ts";

const push = new PushNotifications(components.push);
const email = components.email.lib;

/**
 * The pushes of an inbound message, one per member (ember/notifications.ts): who can see the mailbox and did not turn
 * it off, each with their own badge and preview setting. None for a quiet mailbox (ember/quiet.ts).
 */
export function pushesFor(ctx: Pick<QueryCtx, "db" | "runQuery"> & { now?: number }, e: InboundEvent) {
  if (quietNames(ctx).has(e.mailbox)) return [];
  const personal = owners(ctx.db);
  const prefs = new Map<string, ReturnType<typeof prefsOf>>();
  const members: Member[] = ctx.db.query("members").collect().filter((m) => {
    if (!canSeeWith(personal, m, e.mailbox)) return false;
    const p = prefsOf(ctx.db, m.userId);
    prefs.set(m.userId, p);
    return !p.muted.includes(e.mailbox);
  });
  if (!members.length) return [];
  const boxes = ctx.runQuery(email.mailboxes, {}).map((b) => b.name).filter((b) => members.some((m) => canSeeWith(personal, m, b)));
  // The same counts as `inbox:mailboxes` (snoozed threads left out), so the badge a push sets is the one the app
  // shows once it opens.
  const unread = badgeCountsOf(ctx, boxes);
  return inboundPushes({ e, members, personal, prefs: (u) => prefs.get(u)!, boxes, unread, at: ctx.now ?? Date.now() });
}

/**
 * A new inbound message: push to everyone who can see the mailbox (the mobile inbox), unless they turned it off.
 * Spam and automated mail stay quiet.
 */
export const onInbound = internalMutation({
  args: {
    threadId: v.string(),
    messageId: v.string(),
    mailbox: v.string(),
    number: v.number(),
    newThread: v.boolean(),
    status: v.string(),
    from: v.object({ email: v.string(), name: v.optional(v.string()) }),
    subject: v.string(),
    snippet: v.string(),
    autoSubmitted: v.boolean(),
  },
  handler: (ctx, e) => {
    // An ephemeral inbox notes its messages, spam included; no webhook and no push.
    if (noteInbound(ctx, e)) return null;
    if (e.status === "spam") return null;
    // Webhooks get every message but spam (automated mail included, flagged); personal mailboxes never (webhooks.ts).
    emit(ctx, "email.received", {
      mailbox: e.mailbox,
      thread_id: e.threadId,
      message_id: e.messageId,
      number: e.number,
      new_thread: e.newThread,
      status: e.status,
      from: e.from,
      subject: e.subject,
      snippet: e.snippet,
      auto_submitted: e.autoSubmitted,
    }, { mailbox: e.mailbox });
    if (e.autoSubmitted) return null;
    // A personal mailbox's mail reaches only its owner (ember/access.ts); a shared one's, its members and the admins.
    // One send per member: the badge and the preview are theirs. No collapse id: iOS stacks a conversation's
    // notifications (thread-id), and the app replaces a thread's notification on Android itself.
    const pushes = pushesFor(ctx, e);
    for (const p of pushes) push.send(ctx, [p.userId], p.message);
    return pushes.length || null;
  },
});

/** A delivery event of a sent email (delivered, deferred, bounced, complained, failed, rejected): to the webhooks. */
export const onEvent = internalMutation({
  args: {
    emailId: v.string(),
    project: v.string(),
    type: v.string(),
    status: v.string(),
    recipient: v.optional(v.union(v.string(), v.null())),
    tags: v.optional(v.any()),
  },
  handler: (ctx, e) => {
    const type = eventTypeOf(e.type);
    if (!type) return 0;
    const data = emailEventData(ctx, e);
    if (data.thread_id) rememberDelivery(ctx, data.thread_id, e.emailId);
    return emit(ctx, type, data, { project: e.project });
  },
});
