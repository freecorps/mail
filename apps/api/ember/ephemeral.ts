// Ephemeral inboxes (`/ephemeral-inboxes`, ember/http.ts): a random address for a test, usually an AI agent's, that only
// receives and is deleted with everything in it when its time is up.
//
// Who reads one: its own token, or the API key that made it. Every read here checks that itself, and the expiry, in the
// same transaction. For everyone else it is a mailbox with an owner who is no member (ember/access.ts), so the rules of
// personal mailboxes hide it: no inbox, no push, no badge, no webhook, no other key.
//
// The end: `expire` runs at `expiresAt` (scheduled when the inbox is made; a daily cron covers a job that failed). An
// inbox closed sooner has its `expiresAt` moved and its address removed, in a transaction of its own, so access ends
// whatever becomes of the deletion that follows. Mail that comes later is refused by the address's shape (`route`), not
// taken by the catch-all.
import { MINUTE, RateLimiter } from "@freecorps/ember-rate-limit";
import { v } from "@freecorps/ember-server";
import { components, internalMutation, internalQuery, type DatabaseReader, type MutationCtx, type QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { isEphemeralAddress, MAX_ACTIVE, MAX_MESSAGES, MAX_PER_KEY, MAX_STORED_BYTES, MAX_UNCHECKED } from "../src/ephemeral.ts";

const email = components.email.lib;

type Inbox = Doc<"ephemeralInboxes">;

/** Who asks: the inbox's token (its hash), or an API key's id ("admin" for the admin token). */
const callerV = v.union(v.object({ hash: v.string() }), v.object({ key: v.string() }));
type Caller = { hash: string } | { key: string };

const byId = (db: DatabaseReader, id: string): Inbox | null => {
  const n = db.normalizeId("ephemeralInboxes", id);
  return n ? db.get(n) : null;
};
const byMailbox = (db: DatabaseReader, mailbox: string) => db.query("ephemeralInboxes").withIndex("by_mailbox", (q) => q.eq("mailbox", mailbox)).first();

/** The inbox if `who` may read it and it has not expired; null for every other reason, which the caller cannot tell apart. */
function open(ctx: Pick<QueryCtx, "db" | "now">, id: string, who: Caller): Inbox | null {
  const box = byId(ctx.db, id);
  if (!box || box.expiresAt <= ctx.now) return null;
  return ("hash" in who ? box.hash === who.hash : box.createdBy === who.key) ? box : null;
}

const view = (b: Inbox) => ({ id: b._id as string, address: b.address, label: b.label ?? null, createdAt: b.createdAt, expiresAt: b.expiresAt, messages: b.received });
const messagesOf = (db: DatabaseReader, box: Inbox) => db.query("ephemeralMessages").withIndex("by_inbox", (q) => q.eq("inbox", box._id)).collect();

// ---------------------------------------------------------------------------------------------------- making one

export const create = internalMutation({
  args: { name: v.string(), hash: v.string(), createdBy: v.string(), ttlMs: v.number(), label: v.optional(v.string()), domain: v.optional(v.string()), domains: v.array(v.string()) },
  handler: (ctx, a) => {
    const refuse = (error: "limit" | "domain" | "key", message: string) => ({ ok: false as const, error, message });
    // Checked again here: it may have been revoked since the request came in, and `closeInboxesOf` has run by now.
    if (a.createdBy !== "admin") {
      const id = ctx.db.normalizeId("apiKeys", a.createdBy);
      const key = id ? ctx.db.get(id) : null;
      if (!key || key.revokedAt) return refuse("key", "API key is invalid");
    }
    const active = ctx.db.query("ephemeralInboxes").withIndex("by_expiry", (q) => q.gt("expiresAt", ctx.now)).collect();
    if (active.filter((b) => b.createdBy === a.createdBy).length >= MAX_PER_KEY) return refuse("limit", `This key already has ${MAX_PER_KEY} active ephemeral inboxes: delete one, or wait for one to expire`);
    if (active.length >= MAX_ACTIVE) return refuse("limit", `The service already has ${MAX_ACTIVE} active ephemeral inboxes`);
    const receiving = ctx.db.query("domains").collect().filter((d) => d.receiving);
    // The operator's list (EPHEMERAL_DOMAINS), else the domains whose every address reaches this Worker.
    const usable = a.domains.length ? a.domains.filter((n) => receiving.some((d) => d.name === n)) : receiving.filter((d) => d.catchAll).map((d) => d.name);
    if (a.domain && !usable.includes(a.domain)) return refuse("domain", "domain must be one that takes ephemeral inboxes");
    if (!a.domain && !a.domains.length && usable.length > 1) return refuse("domain", "domain is required: more than one takes ephemeral inboxes here");
    const domain = a.domain ?? usable[0];
    if (!domain) return refuse("domain", "domain must be set up first: no domain here takes mail for every address (EPHEMERAL_DOMAINS)");
    const address = `${a.name}@${domain}`;
    ctx.runMutation(email.upsertMailbox, { name: a.name, address });
    const expiresAt = ctx.now + a.ttlMs;
    const id = ctx.db.insert("ephemeralInboxes", { mailbox: a.name, address, hash: a.hash, createdBy: a.createdBy, ...(a.label ? { label: a.label } : {}), createdAt: ctx.now, expiresAt, admitted: 0, bytes: 0, received: 0 });
    ctx.scheduler.runAt(expiresAt, internal.ephemeral.expire, { id });
    return { ok: true as const, inbox: view(byId(ctx.db, id)!) };
  },
});

// ---------------------------------------------------------------------------------------------------- reading

export const get = internalQuery({
  args: { id: v.string(), who: callerV },
  handler: (ctx, a) => {
    const box = open(ctx, a.id, a.who);
    return box ? view(box) : null;
  },
});

/** The active inboxes a key made, or every one (`key: null`, full_access): never what is in them. */
export const list = internalQuery({
  args: { key: v.union(v.string(), v.null()) },
  handler: (ctx, a) =>
    ctx.db
      .query("ephemeralInboxes")
      .withIndex("by_expiry", (q) => q.gt("expiresAt", ctx.now))
      .collect()
      .filter((b) => a.key === null || b.createdBy === a.key)
      .map(view),
});

/**
 * What arrived, oldest first: after the message `after`, and only those whose sender and subject contain `from` and
 * `subject` (any case). Null: no such inbox for the caller. `unknownAfter`: `after` is not a message of this inbox.
 */
export const messages = internalQuery({
  args: { id: v.string(), who: callerV, after: v.optional(v.string()), from: v.optional(v.string()), subject: v.optional(v.string()) },
  handler: (ctx, a) => {
    const box = open(ctx, a.id, a.who);
    if (!box) return null;
    const all = messagesOf(ctx.db, box).map((m) => ({ id: m.message, at: m.at, from: m.from, subject: m.subject, spam: m.spam }));
    const start = a.after === undefined ? 0 : all.findIndex((m) => m.id === a.after) + 1;
    if (a.after !== undefined && start === 0) return { unknownAfter: true as const };
    const has = (value: string, part: string | undefined) => part === undefined || value.toLowerCase().includes(part.toLowerCase());
    return { messages: all.slice(start).filter((m) => has(m.from, a.from) && has(m.subject, a.subject)) };
  },
});

/** One message as the email component keeps it; null when the inbox is not the caller's or the message not the inbox's. */
export const message = internalQuery({
  args: { id: v.string(), who: callerV, message: v.string() },
  handler: (ctx, a) => {
    const box = open(ctx, a.id, a.who);
    const entry = box && messagesOf(ctx.db, box).find((m) => m.message === a.message);
    if (!box || !entry) return null;
    const t = ctx.runQuery(email.thread, { threadId: entry.threadId });
    const m = t?.messages.find((x) => x._id === entry.message);
    return t && m && t.thread.mailbox === box.mailbox ? { message: m, spam: entry.spam } : null;
  },
});

/** MCP tool calls of one key: a wait is one call, so an agent at work stays far below. */
const limiter = new RateLimiter(components.rateLimit, { mcp: { kind: "token bucket", rate: 120, period: MINUTE } });
/** Counts one tool call: 0 when it may go on, else the ms to wait. */
export const allowCall = internalMutation({
  args: { key: v.string() },
  handler: (ctx, a): number => {
    const r = limiter.limit(ctx, "mcp", { key: a.key });
    return r.ok ? 0 : r.retryAfter;
  },
});

// ---------------------------------------------------------------------------------------------------- receiving

/**
 * hooks.onRoute, before anything else is known of a message: refused when it is for an ephemeral address whose inbox is
 * gone, expired or full. Whoever sent it: an "allow" or "spam" rule skips `admit`, not this. Here too, `mailbox` is the
 * domain's catch-all once the inbox is gone.
 */
export const route = internalQuery({
  args: { to: v.string(), mailbox: v.string() },
  handler: (ctx, a): { reject: true } | null => {
    if (!isEphemeralAddress(a.to)) return null;
    const box = byMailbox(ctx.db, a.mailbox);
    return !box || box.expiresAt <= ctx.now || box.received >= MAX_MESSAGES ? { reject: true } : null;
  },
});

/**
 * Before a message of `bytes` to an ephemeral address is stored (ember/spam.ts): whether it is taken. Not when the inbox
 * is gone, expired or full.
 *
 * One that is taken is counted, once: `key` is the hash of its Message-ID, and the same one sent again adds only the
 * bytes it has over the first. Never fewer: the component keeps the first it stored and drops the rest, so taking bytes
 * off would let an inbox hold more than MAX_STORED_BYTES. What is counted and then not stored lets as many more messages
 * skip this check before the inbox closes (MAX_UNCHECKED).
 */
export const admit = internalMutation({
  args: { mailbox: v.string(), bytes: v.number(), key: v.optional(v.string()) },
  handler: (ctx, a): boolean => {
    const box = byMailbox(ctx.db, a.mailbox);
    if (!box || box.expiresAt <= ctx.now) return false;
    const before = a.key === undefined ? null : ctx.db.query("ephemeralAdmitted").withIndex("by_key", (q) => q.eq("inbox", box._id).eq("key", a.key!)).first();
    const more = Math.max(0, a.bytes - (before?.bytes ?? 0));
    if ((!before && Math.max(box.admitted, box.received) >= MAX_MESSAGES) || box.bytes + more > MAX_STORED_BYTES) return false;
    ctx.db.patch(box._id, { admitted: box.admitted + (before ? 0 : 1), bytes: box.bytes + more });
    if (before) ctx.db.patch(before._id, { bytes: before.bytes + more });
    else if (a.key !== undefined) ctx.db.insert("ephemeralAdmitted", { inbox: box._id, key: a.key, bytes: a.bytes });
    return true;
  },
});

/** A message was stored (`support:onInbound`): noted when its mailbox is ephemeral. Returns whether it is. */
export function noteInbound(ctx: MutationCtx, e: { mailbox: string; messageId: string; threadId: string; from: { email: string; name?: string }; subject: string; status: string }): boolean {
  const box = byMailbox(ctx.db, e.mailbox);
  if (!box) return false;
  // Only mail that skipped `admit` gets here with the inbox full, when many come at once.
  if (box.received >= MAX_MESSAGES) close(ctx, box);
  else {
    // The name is the sender's to choose: a long one must not push the address out.
    const from = e.from.name ? `${e.from.name.slice(0, 60)} <${e.from.email}>` : e.from.email;
    ctx.db.insert("ephemeralMessages", { inbox: box._id, message: e.messageId, threadId: e.threadId, at: ctx.now, from: from.slice(0, 320), subject: e.subject.slice(0, 500), spam: e.status === "spam" });
    ctx.db.patch(box._id, { received: box.received + 1 });
    if (box.received + 1 - box.admitted >= MAX_UNCHECKED) close(ctx, box);
  }
  return true;
}

// ---------------------------------------------------------------------------------------------------- the end

/** One transaction of the deletion stops after the conversation that takes it past this many bytes read; the next goes on. */
const STEP_BYTES = 4 * 1024 * 1024;
const STEP_THREADS = 50;

/**
 * Deletes the mailbox, its conversations and their files, and last the row: until every conversation is gone, the row
 * keeps them out of everyone's sight. In steps, so only the size of one conversation matters (MAX_UNCHECKED).
 */
function purge(ctx: MutationCtx, box: Inbox) {
  ctx.runMutation(email.removeMailbox, { name: box.mailbox });
  for (const m of messagesOf(ctx.db, box)) ctx.db.delete(m._id);
  for (const m of ctx.db.query("ephemeralAdmitted").withIndex("by_key", (q) => q.eq("inbox", box._id)).collect()) ctx.db.delete(m._id);
  const { page, isDone } = ctx.runQuery(email.threads, { mailbox: box.mailbox, paginationOpts: { numItems: STEP_THREADS, cursor: null } });
  let done = 0;
  for (const t of page) {
    if (done && ctx.meta.getTransactionMetrics().bytesRead.used > STEP_BYTES) break;
    const files = new Set<string>();
    for (const m of ctx.runQuery(email.thread, { threadId: t._id })?.messages ?? []) {
      if (m.raw) files.add(m.raw);
      for (const f of m.attachments) files.add(f.file);
    }
    ctx.runMutation(email.deleteThread, { threadId: t._id });
    // Now, not after the collector's grace (24 h by default).
    for (const f of files) ctx.storage.delete(f);
    done++;
  }
  if (isDone && done === page.length) ctx.db.delete(box._id);
  else ctx.scheduler.runAfter(0, internal.ephemeral.expire, { id: box._id });
}

/** Ends access now, and the address with it: nothing more comes in. The deletion follows in a transaction of its own. */
function close(ctx: MutationCtx, box: Inbox) {
  ctx.runMutation(email.removeMailbox, { name: box.mailbox });
  if (box.expiresAt > ctx.now) ctx.db.patch(box._id, { expiresAt: ctx.now });
  ctx.scheduler.runAfter(0, internal.ephemeral.expire, { id: box._id });
}

/** The job set when the inbox was made, or when it was closed. */
export const expire = internalMutation({
  args: { id: v.string() },
  // One conversation with MAX_STORED_BYTES and MAX_UNCHECKED large messages is more than the default (16 MiB).
  limits: { bytesRead: 64 * 1024 * 1024 },
  handler: (ctx, a): null => {
    const box = byId(ctx.db, a.id);
    if (box && box.expiresAt <= ctx.now) purge(ctx, box);
    return null;
  },
});

/** Expired inboxes whose job failed (daily, ember/crons.ts). Returns how many it queued. */
export const sweep = internalMutation({
  args: {},
  handler: (ctx): number => {
    const due = ctx.db.query("ephemeralInboxes").withIndex("by_expiry", (q) => q.lte("expiresAt", ctx.now)).collect();
    for (const b of due) close(ctx, b);
    return due.length;
  },
});

/** Closes one before its time: its token, the key that made it, or any full_access key (`who: null`). */
export const remove = internalMutation({
  args: { id: v.string(), who: v.union(callerV, v.null()) },
  handler: (ctx, a): boolean => {
    const box = a.who ? open(ctx, a.id, a.who) : byId(ctx.db, a.id);
    if (!box) return false;
    close(ctx, box);
    return true;
  },
});

/** An API key was revoked: the inboxes it made close now, their tokens with them. */
export function closeInboxesOf(ctx: MutationCtx, key: string) {
  for (const b of ctx.db.query("ephemeralInboxes").withIndex("by_creator", (q) => q.eq("createdBy", key)).collect()) close(ctx, b);
}
