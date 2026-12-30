// The inbox for the dashboard and the mobile client (apps/mobile): reactive queries over the email component's
// mailboxes, threads and search, for signed-in members only (identity from the app's auth provider: Ember auth
// via ember/auth.config.ts, or SSO). Members see only their mailboxes; admins see every shared one; a personal mailbox
// only its owner (ember/access.ts). Push devices register here. Lists, counts, tags, the activity timeline, snooze,
// scheduled sends and presence are the email component's (Ember 0.7), behind the same rule.
import { EmberError, v, type FunctionArgs, type FunctionReturnType } from "@freecorps/ember-server";
import { components, internalMutation, internalQuery, mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { limiter } from "./limits.ts";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { toFileId, toThreadId } from "./ids.ts";
import { escapeHtml, senderPattern, type EmailComponentApi } from "@freecorps/ember-email";
import { editableFormat, fileLinksHead } from "@freecorps/mail-email-html/compose";
import { Audit } from "@freecorps/ember-audit";
import { PushNotifications } from "@freecorps/ember-push";
import { canSee, canSeeWith, ownerOf, owners, type Member } from "./access.ts";
import { quietNames } from "./quiet.ts";
import {
  checkDraft,
  checkSavedReply,
  checkSignature,
  COMPOSER_LIMITS as L,
  DRAFT_KINDS,
  DRAFT_TTL_MS,
  effectiveSignature,
  sendExtras,
  signaturesOf,
  type DraftAttachment,
  type DraftDoc,
  type SavedReplyDoc,
} from "./composer.ts";
import { MAIL_CHANNEL, prefsDoc, prefsOf } from "./notifications.ts";
import { hostOfAddress, isRegistrable, orgDomain, SHARED_DOMAIN_REFUSAL, SHARED_DOMAINS } from "../src/spam/domain.ts";
import { inboundOf, noteContacts, train } from "./spam.ts";

const audit = new Audit(components.audit);
const push = new PushNotifications(components.push);
const email = components.email.lib;

const displayName = (m: Member) => m.name ?? m.userId;

function member(ctx: QueryCtx) {
  const who = ctx.auth.getUserIdentity();
  if (!who) throw new Error("unauthenticated");
  const m = ctx.db.query("members").withIndex("by_user", (q) => q.eq("userId", who.subject)).first();
  if (!m) throw new Error("not a member of any mailbox");
  return m;
}

/** The mailboxes `m` can see: their own (personal) first, so a client opening "the first one" opens theirs. */
function memberMailboxes(ctx: QueryCtx, m: Member): string[] {
  const personal = owners(ctx.db);
  const names = ctx
    .runQuery(email.mailboxes, {})
    .map((b) => b.name)
    .filter((n) => canSeeWith(personal, m, n));
  return [...names.filter((n) => personal.has(n)), ...names.filter((n) => !personal.has(n))];
}

function allowed(ctx: QueryCtx, mailbox: string) {
  const m = member(ctx);
  if (!canSee(ctx.db, m, mailbox)) throw new Error(`no access to mailbox ${mailbox}`);
  return m;
}

/** Forgets the spam training of a conversation's messages (it came back out of Spam without "Não é spam"). */
function untrainSpam(ctx: MutationCtx, t: { messages?: Array<{ _id: string; direction: string }> }) {
  const trained = inboundOf(t).filter((x) => ctx.db.query("spamTrained").withIndex("by_message", (q) => q.eq("messageId", x._id)).first()?.as === "spam");
  if (trained.length) train(ctx, trained, null);
}

function threadOf(ctx: QueryCtx, threadId: string) {
  const t = ctx.runQuery(email.thread, { threadId: toThreadId(threadId) });
  if (!t) throw new Error("thread not found");
  const m = allowed(ctx, t.thread.mailbox);
  return { t, m };
}

// ---------------------------------------------------------------------------------------------- attachments
// The app uploads each file straight to R2 (presigned, multipart above 32 MiB) with a ticket from
// `generateUploadUrl`, then sends its file id with the reply or the new conversation. Up to ATTACH_LIMIT in all goes
// as attachments; anything past it goes as a download link in the text (valid LINK_TTL_S), so a 300 MB file still
// reaches the customer. The thread's message keeps every file either way.

/** Bytes sent as MIME attachments per email (the rest become links): well under providers' ~25 MB messages. */
import { noteMentions, foldSearch, searchFilters, type SearchPage, ATTACH_LIMIT, LINK_SEND_AHEAD_MS, LINK_TTL_S, type ContactData, type FolderStream, type FolderResult, type FolderRow } from "@freecorps/mail-core";
export { ATTACH_LIMIT };
/** The largest file a member may upload. */
export const MAX_UPLOAD = 2 * 1024 ** 3;
/** Storage signs for at most a week. Leave the recipient at least a full day to download. */
export const MAX_URL_TTL_S = LINK_TTL_S;

// `size` is accepted so a client may send back a draft's files as it read them; the server never trusts it (sizes
// come from storage).
const attachmentsArg = v.optional(v.array(v.object({ file: v.string(), filename: v.string(), contentType: v.string(), size: v.optional(v.number()) })));
type AttachmentArg = { file: string; filename: string; contentType: string };

const mib = (n: number) => (n >= 1024 * 1024 ? `${(n / (1024 * 1024)).toFixed(n >= 100 * 1024 * 1024 ? 0 : 1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/**
 * Splits the files into attachments and links (smallest attach first, up to ATTACH_LIMIT) and appends the links to
 * the text, and to the composer's HTML body when there is one. Every file must be uploaded (ready) already. `list`:
 * the member's own uploads; `trusted`: files already in a thread they can see (a forwarded message's attachments),
 * which need no upload of theirs. `sendAt` must leave a day before the links expire. `kept`: the files of the pending
 * send this one replaces (`filesOfReplaced`), which may be a colleague's.
 */
export function withAttachments(ctx: QueryCtx, m: Member, text: string, list: AttachmentArg[] | undefined, trusted: AttachmentArg[] = [], bodyHtml?: string, sendAt?: number, kept?: ReadonlySet<string>) {
  const own = list ?? [];
  if (!own.length && !trusted.length) return { text, bodyHtml, attachments: undefined };
  if (own.length + trusted.length > L.attachments) throw new Error(`at most ${L.attachments} attachments`);
  const files = [...trusted.map((a) => ({ ...a, trusted: true })), ...own.map((a) => ({ ...a, trusted: false }))].map(({ trusted: ok, ...a }) => {
    // Only the member's own uploads, or what the replaced send already carried: a file id seen elsewhere (another
    // mailbox's attachment) is refused.
    const known = ok || !!kept?.has(a.file);
    const up = known ? null : ctx.db.query("uploads").withIndex("by_file", (q) => q.eq("file", a.file)).first();
    if (!known && (!up || up.userId !== m.userId)) throw new Error(`attachment ${a.filename}: not an upload of yours`);
    const meta = ctx.storage.getMetadata(a.file);
    if (!meta) throw new Error(`attachment ${a.filename}: file not found`);
    if (meta.state !== "ready") throw new Error(`attachment ${a.filename}: still uploading`);
    return { ...a, file: toFileId(a.file), size: meta.size ?? 0 };
  });
  let attached = 0;
  const link = new Set<string>();
  for (const f of [...files].sort((x, y) => x.size - y.size)) {
    if (attached + f.size <= ATTACH_LIMIT) attached += f.size;
    else link.add(f.file);
  }
  if (!link.size) return { text, bodyHtml, attachments: files.map(({ size: _, ...a }) => a) };
  const expiresIn = MAX_URL_TTL_S;
  const expiry = ctx.now + expiresIn * 1000;
  if (sendAt !== undefined && sendAt > ctx.now + LINK_SEND_AHEAD_MS) {
    throw new EmberError("ValidationError", "a scheduled send can't link files more than 6 days ahead");
  }
  const until = new Date(expiry).toISOString().slice(0, 10);
  const head = fileLinksHead(until);
  const linked = files.filter((f) => link.has(f.file)).map((f) => ({ ...f, url: ctx.storage.getUrl(f.file, { download: f.filename, expiresIn }) as string }));
  const html = linked.map((f) => `<a href="${escapeHtml(f.url)}">${escapeHtml(f.filename)}</a> (${mib(f.size)})`).join("<br>");
  return {
    text: `${text}\n\n—\n${head}\n${linked.map((f) => `${f.filename} (${mib(f.size)}): ${f.url}`).join("\n")}`,
    bodyHtml: bodyHtml === undefined ? undefined : `${bodyHtml}<p>—<br>${escapeHtml(head)}<br>${html}</p>`,
    attachments: files.map(({ size: _, ...a }) => (link.has(a.file) ? { ...a, link: true } : a)),
  };
}

/** An upload ticket for an attachment (members only). */
export const generateUploadUrl = mutation({
  args: { contentType: v.optional(v.string()), size: v.number(), sha256: v.optional(v.string()), multipart: v.optional(v.boolean()) },
  handler: (ctx, a) => {
    const m = member(ctx);
    if (!Number.isSafeInteger(a.size) || a.size <= 0) throw new Error("size must be a positive integer (an empty file is not an attachment)");
    if (a.size > MAX_UPLOAD) throw new Error(`file too large: at most ${mib(MAX_UPLOAD)}`);
    limiter.limit(ctx, "upload", { key: m.userId, throws: true });
    const ticket = ctx.storage.generateUploadUrl(a);
    ctx.db.insert("uploads", { file: ticket.storageId, userId: m.userId, at: ctx.now });
    return ticket;
  },
});

/** A mailbox's badge: `threads` and `unread` messages without its snoozed threads (they count again when they wake), and `snoozed` threads apart. */
export type MailboxCount = { threads: number; unread: number; snoozed: number };

/**
 * Badges from the email component's `counts` aggregates (a few group reads per mailbox, no thread scan). The one
 * source of the mailbox badges, the app icon's badge and the badge a push carries (ember/support.ts).
 */
export function mailboxCountsOf(ctx: Pick<QueryCtx, "runQuery">, names: string[]): Record<string, MailboxCount> {
  const out: Record<string, MailboxCount> = {};
  for (const mailbox of names) {
    const c = ctx.runQuery(email.counts, { mailbox }) as { all: { threads: number; unread: number }; snoozed: { threads: number } };
    out[mailbox] = { threads: c.all.threads, unread: c.all.unread, snoozed: c.snoozed.threads };
  }
  return out;
}

/**
 * `mailboxCountsOf` as the badges show it: a quiet mailbox (ember/quiet.ts) has no unread messages to count. Done here
 * and not in the clients, which add up `unread` themselves (the app's icon badge).
 */
export function badgeCountsOf(ctx: Pick<QueryCtx, "db" | "runQuery">, names: string[]): Record<string, MailboxCount> {
  const out = mailboxCountsOf(ctx, names);
  for (const n of quietNames(ctx)) if (out[n]) out[n] = { ...out[n], unread: 0 };
  return out;
}

/** The badges of `mailboxes`, in one transaction, for the HTTP API (`GET /inbox/mailboxes`, which never asks for a personal one). */
export const mailboxCounts = internalQuery({
  args: { mailboxes: v.array(v.string()) },
  handler: (ctx, a) => mailboxCountsOf(ctx, a.mailboxes),
});

/**
 * Mailboxes this member can see, with their badges (`MailboxCount`: `threads`, `unread`, `snoozed`), the same
 * rule as `views` and the lists: snoozed threads are out of `threads` and `unread`. `personal`: their own mailbox,
 * no one else's. A quiet mailbox's `unread` is 0.
 */
export const mailboxes = query({
  args: {},
  handler: (ctx) => {
    const m = member(ctx);
    const personal = owners(ctx.db);
    const all = ctx.runQuery(email.mailboxes, {}).filter((b) => canSeeWith(personal, m, b.name));
    const counts = badgeCountsOf(ctx, all.map((b) => b.name));
    return all.map((b) => ({ name: b.name, address: b.address, displayName: b.displayName ?? null, personal: personal.has(b.name), ...counts[b.name]! }));
  },
});

// The generated reference infers `any` across the component's pagination branches.
// Use the public email client contract for both the inbox query and the merged views.
type ThreadPage = FunctionReturnType<EmailComponentApi["lib"]["threads"]>;
type ThreadRow = ThreadPage["page"][number];

export const threads = query({
  args: {
    mailbox: v.string(),
    status: v.optional(v.string()),
    assignee: v.optional(v.union(v.string(), v.null())),
    unread: v.optional(v.boolean()),
    tag: v.optional(v.string()),
    snoozed: v.optional(v.boolean()),
    paginationOpts: v.optional(v.object({ numItems: v.number(), cursor: v.union(v.string(), v.null()) })),
  },
  handler: (ctx, a): ThreadPage => {
    allowed(ctx, a.mailbox);
    return ctx.runQuery(email.threads, a);
  },
});

// ---------------------------------------------------------------------------------------------- views
// Lists across every mailbox the member can see, for the home screen of the clients (Mail.app's "All Inboxes"):
//
//   all       every thread, newest first (`status` narrows it, as in `threads`)
//   assigned  threads assigned to the member; open and waiting ones unless `status` says otherwise
//   unread    threads with unread messages; open and waiting ones unless `status` says otherwise
//   waiting   threads waiting on the contact
//   snoozed   snoozed threads ("Adiadas"), soonest to wake first (`status` narrows it)
//
// Snoozed threads are only in `snoozed` (the email component leaves them out of its other lists). `tag` narrows any
// view to the threads with that tag, in the tag's mailbox.
//
// Each range (mailbox × status) is one page read on the email component's own indexes (by mailbox, status, assignee,
// unread, tag or snooze), and the pages are merged: every view is exact and reads at most `mailboxes × statuses ×
// limit` threads.

export const VIEWS = ["all", "assigned", "unread", "waiting", "snoozed"] as const;
export type View = (typeof VIEWS)[number];
/** Most threads one `view` read returns (the list grows its `limit` as it scrolls, up to here). */
export const VIEW_MAX = 300;
/** Most component pages one range reads to fill its part of a page (a filtered page can come back short). */
const RANGE_READS = 10;
const ACTIVE = ["open", "waiting"] as const;

const statusArg = v.optional(v.union(v.literal("open"), v.literal("waiting"), v.literal("closed"), v.literal("spam")));

/** The component filters a view reads each mailbox with, one entry per range (status). */
function rangesOf(view: View, status: string | undefined, m: Member, personal: boolean): Array<Record<string, unknown>> {
  const active = status ? [status] : [...ACTIVE];
  switch (view) {
    case "all":
      return [{ status }];
    case "waiting":
      return [{ status: "waiting" }];
    case "snoozed":
      return [{ status, snoozed: true }];
    case "assigned":
      // A personal mailbox has no assignment: nothing to read there.
      return personal ? [] : active.map((s) => ({ status: s, assignee: m.userId }));
    case "unread":
      return active.map((s) => ({ status: s, unread: true }));
  }
}

/** The newest `want` threads of one range. `done`: the range has no more; `partial`: it stopped at RANGE_READS pages. */
function rangeOf(ctx: QueryCtx, filters: Record<string, unknown>, want: number) {
  // `email.threads` args without the undefined filters (`mailbox` is always one: `view` puts it in every range).
  const args = Object.fromEntries(Object.entries(filters).filter(([, x]) => x !== undefined)) as Omit<FunctionArgs<typeof email.threads>, "paginationOpts">;
  const rows: ThreadRow[] = [];
  let cursor: string | null = null;
  for (let reads = 0; reads < RANGE_READS; reads++) {
    const r: ThreadPage = ctx.runQuery(email.threads, { ...args, paginationOpts: { numItems: want - rows.length, cursor } });
    rows.push(...r.page);
    if (r.isDone) return { rows, done: true, partial: false };
    if (rows.length >= want) return { rows, done: false, partial: false };
    cursor = r.continueCursor;
  }
  return { rows, done: false, partial: true };
}

const byId = (a: ThreadRow, b: ThreadRow) => (a._id < b._id ? 1 : a._id > b._id ? -1 : 0);
const newestFirst = (a: ThreadRow, b: ThreadRow) => b.lastMessageAt - a.lastMessageAt || byId(a, b);
const soonestFirst = (a: ThreadRow, b: ThreadRow) => (a.snoozedUntil ?? 0) - (b.snoozedUntil ?? 0) || byId(a, b);

export type TagDoc = { _id: string; _creationTime: number; mailbox: string; name: string; nameKey: string; color: string; order: number; createdAt: number };

/** The tags of the mailboxes `m` sees (each tag names its mailbox). */
function tagsOf(ctx: QueryCtx, mailboxes: string[]): TagDoc[] {
  return mailboxes.flatMap((mailbox) => ctx.runQuery(email.tags, { mailbox }) as TagDoc[]);
}

/** A tag of a mailbox the member sees: "tag not found" otherwise (another mailbox's tag is not theirs to know). */
function tagOf(ctx: QueryCtx, m: Member, tagId: string): TagDoc {
  const t = tagsOf(ctx, memberMailboxes(ctx, m)).find((x) => x._id === tagId);
  if (!t) throw new Error("tag not found");
  return t;
}

/**
 * A view across the member's mailboxes: `{ page, isDone, partial }`, newest first (`snoozed`: soonest to wake first).
 * `limit` grows as the list scrolls (like `sent`), up to VIEW_MAX. `tag`: only that tag's threads (one of a mailbox
 * the member sees). `partial` is kept for older clients: the reads are exact, so it is only true if a range needed
 * more than RANGE_READS pages.
 */
export const view = query({
  args: { view: v.union(...VIEWS.map((x) => v.literal(x))), status: statusArg, tag: v.optional(v.string()), limit: v.optional(v.number()) },
  handler: (ctx, a) => {
    const m = member(ctx);
    const want = Math.min(Math.max(Math.trunc(a.limit ?? 30), 1), VIEW_MAX);
    const personal = owners(ctx.db);
    const boxes = a.tag !== undefined ? [tagOf(ctx, m, a.tag).mailbox] : memberMailboxes(ctx, m);
    const ranges = boxes.flatMap((mailbox) =>
      rangesOf(a.view as View, a.status, m, personal.has(mailbox)).map((f) => rangeOf(ctx, { mailbox, ...f, ...(a.tag !== undefined ? { tag: a.tag } : {}) }, want)),
    );
    // The component lists a tag's snoozed threads newest first; one mailbox, so its order stands.
    const order = a.view === "snoozed" && a.tag === undefined ? soonestFirst : newestFirst;
    const rows = ranges.flatMap((r) => r.rows).sort(order);
    return { page: rows.slice(0, want), isDone: rows.length <= want && ranges.every((r) => r.done), partial: ranges.some((r) => r.partial) };
  },
});

/** A view's count: its threads and their unread messages. `capped` is kept for older clients: always false (exact). */
export type ViewCount = { threads: number; unread: number; capped: boolean };
type Block = { threads: number; unread: number; unreadThreads: number };
type Counts = { all: Block; byStatus: Record<string, Block>; snoozed: Block; assignee?: { all: Block; byStatus: Record<string, Block>; snoozed: Block }; tags: Record<string, { all: Block }> };

/**
 * The home screen's counts, one per view, plus one per tag of the member's mailboxes (`tags`, by tag id: its threads
 * that are not snoozed). Exact: the email component's `counts` aggregates, a few group reads per mailbox.
 */
export const views = query({
  args: {},
  handler: (ctx) => {
    const m = member(ctx);
    const personal = owners(ctx.db);
    const zero = (): ViewCount => ({ threads: 0, unread: 0, capped: false });
    const out = { all: zero(), assigned: zero(), unread: zero(), waiting: zero(), snoozed: zero() } satisfies Record<View, ViewCount>;
    const tags: Record<string, ViewCount> = {};
    // A quiet mailbox's threads are counted (they are in the lists), its unread messages are not (they are the badges).
    const quiet = quietNames(ctx);
    let silent = false;
    const add = (c: ViewCount, b: Block | undefined, unreadOnly = false) => {
      c.threads += (unreadOnly ? b?.unreadThreads : b?.threads) ?? 0;
      if (!silent) c.unread += b?.unread ?? 0;
    };
    for (const mailbox of memberMailboxes(ctx, m)) {
      const own = !personal.has(mailbox);
      silent = quiet.has(mailbox);
      const c = ctx.runQuery(email.counts, { mailbox, ...(own ? { assignee: m.userId } : {}) }) as Counts;
      add(out.all, c.all);
      add(out.snoozed, c.snoozed);
      add(out.waiting, c.byStatus.waiting);
      for (const s of ACTIVE) {
        // Unread messages are only on unread threads: the status block's `unread` is theirs.
        add(out.unread, c.byStatus[s], true);
        if (c.assignee) add(out.assigned, c.assignee.byStatus[s]);
      }
      for (const [id, t] of Object.entries(c.tags)) add((tags[id] = zero()), t.all);
    }
    return { ...out, tags };
  },
});

/** Most sent conversations one `sent` read returns (the list grows its `limit` as it scrolls, up to here). */
export const SENT_MAX = 300;

/**
 * The mailbox's Sent view: the conversations it wrote in (a reply or a new conversation), by its latest send, newest
 * first. `limit` grows as the list scrolls, like `threads`; the component pages by 100, so this reads its pages on.
 */
export const sent = query({
  args: { mailbox: v.string(), limit: v.optional(v.number()) },
  handler: (ctx, a) => {
    allowed(ctx, a.mailbox);
    const want = Math.min(Math.max(Math.trunc(a.limit ?? 30), 1), SENT_MAX);
    const page: Array<Record<string, unknown>> = [];
    let before: string | undefined;
    // A component page can come back short (it scans a window of sends); a few more reads fill it, bounded.
    for (let reads = 1; ; reads++) {
      const r = ctx.runQuery(email.sent, { mailbox: a.mailbox, limit: Math.min(want - page.length, 100), ...(before ? { before } : {}) }) as {
        page: Array<Record<string, unknown>>;
        next: string | null;
      };
      page.push(...r.page);
      if (!r.next) return { page, isDone: true };
      // At the cap the list ends there (older sends: search); otherwise a bigger `limit` reads on.
      if (page.length >= want || reads >= 10) return { page, isDone: want >= SENT_MAX };
      before = r.next;
    }
  },
});

/** Keep the latest provider markers and bound live reads for sends without an event yet. */
export const DELIVERY_MARKED = 50;

/** Delivery events that end in "not delivered": where the shown reason comes from. */
const FAILURE_EVENTS = new Set(["bounced", "failed", "rejected", "complained"]);

/** Statuses where delivery did not happen: their reason is shown (the bounce's, else the send error's). */
const UNDELIVERED = new Set(["bounced", "failed", "suppressed", "complained"]);

function deliveryOf(ctx: QueryCtx, emailId: string) {
  const e = ctx.runQuery(email.get, { id: emailId });
  if (!e) return null;
  let reason: string | null = null;
  if (UNDELIVERED.has(e.status)) {
    const evs = ctx.runQuery(email.events, { id: e._id });
    const last = evs.filter((x) => x.reason && FAILURE_EVENTS.has(x.type)).sort((x, y) => y.at - x.at)[0];
    reason = (last?.reason ?? e.error?.message ?? null)?.slice(0, 300) ?? null;
  }
  return { status: e.status, reason };
}

/** Called in the provider event transaction. The current status wins over late events. */
export function rememberDelivery(ctx: MutationCtx, threadId: string, emailId: string) {
  const delivery = deliveryOf(ctx, emailId);
  if (!delivery) return;
  const row = ctx.db.query("deliveryMarkers").withIndex("by_thread", (q) => q.eq("threadId", threadId)).first();
  const marker = { emailId, ...delivery };
  const known = row?.markers ?? [];
  // In its place when it is already there, so the cap always drops the oldest send.
  const markers = known.some((x) => x.emailId === emailId) ? known.map((x) => (x.emailId === emailId ? marker : x)) : [...known, marker].slice(-DELIVERY_MARKED);
  if (row) ctx.db.patch(row._id, { markers, at: ctx.now });
  else ctx.db.insert("deliveryMarkers", { threadId, markers, at: ctx.now });
}

function withDelivery(ctx: QueryCtx, t: NonNullable<FunctionReturnType<typeof email.thread>>) {
  const outbound = t.messages.filter((m) => m.direction === "outbound" && m.emailId).slice(-DELIVERY_MARKED);
  if (!outbound.length) return t;
  const row = ctx.db.query("deliveryMarkers").withIndex("by_thread", (q) => q.eq("threadId", t.thread._id)).first();
  const cached = new Map((row?.markers ?? []).map(({ emailId, status, reason }) => [emailId, { status, reason }]));
  // A send without a marker (no event yet, or from before markers, or its marker expired) is read live.
  for (const m of outbound.filter((x) => !cached.has(x.emailId!))) {
    const marker = deliveryOf(ctx, m.emailId!);
    if (marker) cached.set(m.emailId!, marker);
  }
  return { ...t, messages: t.messages.map((m) => {
    const delivery = m.emailId && cached.get(m.emailId);
    return delivery ? { ...m, delivery } : m;
  }) };
}

/**
 * `signed` on each pending scheduled message: whether its email carries a signature, so that editing it keeps it that
 * way. The message holds only what was written; the email's text is that, then "-- " and the signature.
 */
function withSigned<T extends { messages: Array<{ text: string; scheduledFor?: number; emailId?: string }> }>(ctx: QueryCtx, t: T) {
  return { ...t, messages: t.messages.map((m: T["messages"][number]) => {
    if (m.scheduledFor === undefined || !m.emailId) return m;
    const text = ctx.runQuery(email.get, { id: m.emailId })?.text;
    return { ...m, signed: !!text?.startsWith(`${m.text}\n\n-- \n`) };
  }) };
}

function marksOf(ctx: QueryCtx, userId: string, threadId: string) {
  return ctx.db.query("bookmarks").withIndex("by_thread_user", (q) => q.eq("threadId", threadId).eq("userId", userId)).collect();
}

const markKind = v.union(v.literal("starred"), v.literal("pinned"));
export const setMark = mutation({
  args: { threadId: v.string(), kind: markKind, enabled: v.boolean() },
  handler: (ctx, a) => {
    const { t, m } = threadOf(ctx, a.threadId);
    const found = marksOf(ctx, m.userId, a.threadId).find((b) => b.kind === a.kind);
    if (!a.enabled && found) ctx.db.delete(found._id);
    if (a.enabled && !found) ctx.db.insert("bookmarks", {
      threadId: a.threadId, userId: m.userId, kind: a.kind, mailbox: t.thread.mailbox, subject: t.thread.subject, at: ctx.now,
    });
    return null;
  },
});

export const thread = query({
  args: { threadId: v.string() },
  limits: { bytesRead: 64 * 1024 * 1024 }, // The messages, and the sends whose delivery is read live (`withDelivery`).
  handler: (ctx, a) => {
    const { t, m } = threadOf(ctx, a.threadId);
    return { ...withSigned(ctx, withDelivery(ctx, t)), marks: marksOf(ctx, m.userId, a.threadId).map((b) => b.kind) };
  },
});

/** Issue one short-lived download only after resolving the message inside an accessible conversation. */
export const original = query({
  args: { threadId: v.string(), messageId: v.string() },
  handler: (ctx, a) => {
    const { t } = threadOf(ctx, a.threadId);
    const message = t.messages.find((msg) => msg._id === a.messageId);
    if (!message?.raw || message.direction !== "inbound") throw new Error("original not available");
    return ctx.storage.getUrl(message.raw, { download: "message.eml", expiresIn: 300 });
  },
});

/** What a search over several mailboxes may read: past half of it, it stops looking for more. */
const SEARCH_LIMITS = { bytesRead: 64 * 1024 * 1024 };

/** Walk a bounded page of authorized conversations for operators the component's full text index cannot express.
 * Use mailbox and thread indexes first. The continuation is always checked against the current membership. */
export const searchPage = query({
  args: { query: v.string(), contact: v.optional(v.string()), limit: v.optional(v.number()), mailbox: v.optional(v.string()), after: v.optional(v.object({
    mailbox: v.string(), cursor: v.union(v.string(), v.null()), snoozed: v.boolean(),
  })) },
  limits: SEARCH_LIMITS,
  handler: (ctx, a): SearchPage<FunctionReturnType<EmailComponentApi["lib"]["search"]>[number]> => {
    const viewer = member(ctx);
    const boxes = memberMailboxes(ctx, viewer).filter((b) => !a.mailbox || b === a.mailbox).sort();
    if (a.query.length > 1000) throw new EmberError("ValidationError", "query too long");
    // Contact history looks up the envelope contact, including threads started by the agent.
    // Keep the address separate from the query so a display name cannot introduce operators.
    const contact = a.contact?.trim().toLowerCase();
    const f = searchFilters(a.query, !!contact);
    if (!f) return { page: [] };
    if (Number.isNaN(f.after) || Number.isNaN(f.before)) throw new EmberError("ValidationError", "invalid search date");
    if (!boxes.length) return { page: [] };
    let index = a.after ? boxes.indexOf(a.after.mailbox) : 0;
    if (index < 0) throw new EmberError("NotFound", "mailbox not found");
    let cursor = a.after?.cursor ?? null;
    let snoozed = a.after?.snoozed ?? false;
    const page: FunctionReturnType<EmailComponentApi["lib"]["search"]> = [];
    const assignee = f.assignee === "me" ? viewer.userId : f.assignee === "none" ? null : f.assignee;
    let budget = Math.min(16, Math.max(1, Math.trunc(a.limit ?? 16)));
    for (let i = 0; i < 6 && budget > 0 && index < boxes.length; i++) {
      const mailbox = boxes[index]!;
      const tag = f.tag && tagsOf(ctx,[mailbox]).find((t) => t._id === f.tag || foldSearch(t.name) === foldSearch(f.tag!))?._id;
      if (f.tag && !tag) { index++; cursor = null; snoozed = false; continue; }
      const result: ThreadPage = ctx.runQuery(email.threads, {
        mailbox, snoozed, ...(f.status ? { status: f.status } : {}),
        ...(f.unread !== undefined ? { unread: f.unread } : {}),
        ...(assignee !== undefined ? { assignee } : {}), ...(tag ? { tag } : {}),
        paginationOpts: { numItems: budget, cursor },
      });
      budget -= result.page.length;
      for (const row of result.page) {
        if (row.mailbox !== mailbox || (contact && row.contact.toLowerCase() !== contact)) continue;
        const detail = ctx.runQuery(email.thread, { threadId: toThreadId(row._id) });
        if (!detail || detail.thread.mailbox !== mailbox) continue;
        const message = detail.messages.findLast((msg) => {
          if (!(msg.at >= f.after && msg.at < f.before) || (f.direction && msg.direction !== f.direction)) return false;
          if (f.from && msg.from.email.toLowerCase() !== f.from) return false;
          if (f.to && ![...msg.to,...msg.cc].some((addr) => addr.email.toLowerCase() === f.to)) return false;
          if (f.attachment && !msg.attachments.some((file) => !file.inline || !file.contentId)) return false;
          if (!f.terms.length) return true;
          const text = foldSearch([msg.subject, msg.from.email, msg.from.name, msg.text, ...msg.attachments.map((file) => file.filename)].join(" "));
          return f.terms.every((term) => text.includes(term));
        });
        if (!message) continue;
        page.push({
          threadId: row._id, messageId: message._id, mailbox, from: message.from, direction:message.direction,
          subject:message.subject, snippet:message.snippet, at:message.at, status:row.status, unreadCount:row.unreadCount,
          ...(row.assignee ? {assignee:row.assignee,assigneeName:row.assigneeName} : {}), tags:row.tags ?? [],
          ...(row.snoozedUntil ? {snoozedUntil:row.snoozedUntil} : {}),
        });
      }
      if (!result.isDone) {cursor = result.continueCursor;break;}
      cursor=null;
      // Each mailbox has two disjoint ranges. Visit active first, then snoozed, then the next mailbox.
      if (snoozed) {
        index++;
        snoozed = false;
      } else snoozed = true;
    }
    const mailbox = boxes[index];
    return { page:page.sort((x,y) => y.at-x.at), ...(mailbox ? { after:{ mailbox, cursor, snoozed } } : {}) };
  },
});

type SearchHit = FunctionReturnType<typeof email.search>[number];
/**
 * The best `limit` hits in the mailboxes `sees` allows. The component ranks every mailbox together, so mail the caller
 * cannot see (personal, ephemeral) could fill the whole answer: when it took any place, each visible mailbox is searched
 * by itself for what was pushed out.
 */
function searchIn(ctx: Pick<QueryCtx, "db" | "runQuery" | "meta">, text: string, limit: number, sees: (mailbox: string) => boolean): SearchHit[] {
  const top = ctx.runQuery(email.search, { query: text, limit });
  const out = top.filter((r) => sees(r.mailbox));
  if (out.length === top.length) return out;
  const seen = new Set(out.map((r) => r.messageId));
  const more: SearchHit[][] = [];
  for (const b of ctx.runQuery(email.mailboxes, {})) {
    if (!sees(b.name)) continue;
    if (ctx.meta.getTransactionMetrics().bytesRead.used > SEARCH_LIMITS.bytesRead / 2) break;
    // Only what could still fit: the hits already here come first in its list too.
    const own = out.filter((r) => r.mailbox === b.name).length;
    more.push(ctx.runQuery(email.search, { query: text, mailbox: b.name, limit: limit - out.length + own }).filter((r) => !seen.has(r.messageId)));
  }
  // Each list is in its own order of relevance: one from each in turn.
  for (let i = 0; out.length < limit && more.some((l) => i < l.length); i++) for (const l of more) if (l[i] && out.length < limit) out.push(l[i]!);
  return out;
}

export const search = query({
  args: { query: v.string(), mailbox: v.optional(v.string()) },
  limits: SEARCH_LIMITS,
  handler: (ctx, a) => {
    const m = member(ctx);
    if (a.mailbox) {
      allowed(ctx, a.mailbox);
      return ctx.runQuery(email.search, { query: a.query, mailbox: a.mailbox, limit: 50 });
    }
    const personal = owners(ctx.db);
    return searchIn(ctx, a.query, 50, (mailbox) => canSeeWith(personal, m, mailbox));
  },
});

/** The HTTP API's search over every shared mailbox. */
export const searchShared = internalQuery({
  args: { query: v.string() },
  limits: SEARCH_LIMITS,
  handler: (ctx, a) => {
    const personal = owners(ctx.db);
    return searchIn(ctx, a.query, 20, (mailbox) => !personal.has(mailbox));
  },
});

/** Most people a send copies (`cc`), and blind-copies (`bcc`), each: well past any real "reply all". */
export const MAX_CC = 50;
/** How far ahead a send may be scheduled (`sendAt`). */
export const MAX_SEND_AHEAD_MS = 366 * 24 * 3600 * 1000;

const ccArg = v.optional(v.array(v.string()));
/** `cc` and `bcc` of a send, each at most MAX_CC (Ember validates the addresses and keeps `bcc` off every header). */
function copiesOf(a: { cc?: string[]; bcc?: string[] }) {
  if (a.cc && a.cc.length > MAX_CC) throw new Error(`at most ${MAX_CC} people in copy`);
  if (a.bcc && a.bcc.length > MAX_CC) throw new Error(`at most ${MAX_CC} people in blind copy`);
  return { ...(a.cc?.length ? { cc: a.cc } : {}), ...(a.bcc?.length ? { bcc: a.bcc } : {}) };
}

/** `sendAt` of a send: a time in ms up to MAX_SEND_AHEAD_MS ahead (a past one sends now). */
function sendAtOf(ctx: { now: number }, sendAt: number | undefined): { sendAt?: number } {
  if (sendAt === undefined) return {};
  if (!Number.isFinite(sendAt)) throw new Error("sendAt: a time in ms");
  if (sendAt > ctx.now + MAX_SEND_AHEAD_MS) throw new Error("sendAt: at most 366 days ahead");
  return sendAt > ctx.now ? { sendAt } : {};
}

// What the composer adds to a send (reply, compose, forward), all optional, so text-only callers keep working:
//
//   bodyHtml     the rich body, an HTML fragment (`text` stays required: the text/plain part); Ember sanitizes it
//   signature    false: none; default (true): the member's signature for the mailbox (`inbox:signature`), if any
//   quoteHeader  reply only: the localized attribution line above the quote ("Em 5 de nov. de 2026, Ana escreveu:")
//   draftId      a draft of the member's (`inbox:saveDraft`), deleted in the same transaction once the send succeeds
//   bcc          blind copies (at most MAX_CC): in the envelope only, kept on the thread's message for the mailbox
//   replaceEmailId  replace a pending send atomically, in this mailbox and, for replies, this thread
//   sendAt       send at this time (ms, at most 366 days ahead) instead of now: `inbox:scheduled`, `cancelScheduled`
//   requestId    the client's id for this send (a UUID, at most 64 characters): sent once, whatever the retries
const composerArgs = {
  replaceEmailId: v.optional(v.string()),
  bodyHtml: v.optional(v.string()),
  signature: v.optional(v.boolean()),
  draftId: v.optional(v.string()),
  bcc: v.optional(v.array(v.string())),
  sendAt: v.optional(v.number()),
  requestId: v.optional(v.string()),
};

/** How long a send's `requestId` is remembered (the client retries within minutes; its offline queue within days). */
export const SEND_REQUEST_TTL_MS = 7 * 24 * 3600 * 1000;
export const REQUEST_ID_MAX = 64;

/** JSON with object keys sorted, so equal arguments give equal text whatever their key order. */
function canonical(x: unknown): string {
  if (Array.isArray(x)) return `[${x.map(canonical).join(",")}]`;
  if (x && typeof x === "object") {
    const o = x as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(x) ?? "null";
}

/** A 64-bit FNV-1a of `s` (hex): tells one send's arguments from another's (not a security boundary: same member). */
function fnv64(s: string): string {
  let h = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(s)) h = BigInt.asUintN(64, (h ^ BigInt(byte)) * 0x100000001b3n);
  return h.toString(16).padStart(16, "0");
}

/**
 * What a send is, for its `requestId` record: the thread or mailbox it goes to, and a hash of all its arguments but
 * the id (a retry carries the very same ones).
 */
export function sendTarget(where: string, args: Record<string, unknown>): string {
  // Not part of what the message is: the attribution line above the quote is rebuilt by each retry from the device's
  // language and clock (a retry after either changed is still the same send, never a refusal).
  const { requestId: _id, quoteHeader: _q, ...rest } = args;
  return `${where}#${fnv64(canonical(rest))}`;
}

/**
 * At most once per `requestId`: the earlier send's result when the member already sent these arguments with that id
 * (nothing is sent again), else `send()`'s, recorded in the same transaction. The same id with another kind of send,
 * another thread or mailbox, or other arguments is refused (a ValidationError): never someone else's result. Ids are
 * per member, so two members' equal ids never meet.
 */
function sendOnce<T>(ctx: MutationCtx, m: Member, fn: string, target: string, requestId: string | undefined, send: () => T): T {
  if (requestId === undefined) return send();
  if (!requestId || requestId.length > REQUEST_ID_MAX) throw new EmberError("ValidationError", `requestId: 1 to ${REQUEST_ID_MAX} characters`);
  const prior = ctx.db.query("sendRequests").withIndex("by_request", (q) => q.eq("userId", m.userId).eq("requestId", requestId)).first() as {
    fn: string;
    target: string;
    result: T;
  } | null;
  if (prior) {
    if (prior.fn !== fn || prior.target !== target) throw new EmberError("ValidationError", "requestId already used for another send");
    return prior.result;
  }
  const result = send();
  ctx.db.insert("sendRequests", { userId: m.userId, requestId, fn, target, result, at: ctx.now });
  return result;
}

/** The member's draft a send consumes: null when it is gone already (sent or deleted on another device). */
function draftOf(ctx: QueryCtx, m: Member, draftId: string | undefined): Id<"drafts"> | null {
  if (draftId === undefined) return null;
  const id = ctx.db.normalizeId("drafts", draftId);
  const d = id ? ctx.db.get(id) : null;
  if (!d) return null;
  if (d.userId !== m.userId) throw new Error("draft not found");
  return d._id;
}

/** Answers the thread's contact; `cc` copies others too (reply all: the client lists who else was on the message). */
export const reply = mutation({
  args: { threadId: v.string(), text: v.string(), cc: ccArg, attachments: attachmentsArg, quoteHeader: v.optional(v.string()), ...composerArgs },
  handler: (ctx, a) => {
    const { t, m } = threadOf(ctx, a.threadId);
    return sendOnce(ctx, m, "reply", sendTarget(a.threadId, a), a.requestId, () => {
      const draft = draftOf(ctx, m, a.draftId);
      const extras = sendExtras(ctx.db, m.userId, t.thread.mailbox, a);
      const at = sendAtOf(ctx, a.sendAt);
      if (a.replaceEmailId && a.sendAt !== undefined && !at.sendAt) throw new EmberError("ValidationError", "new time already passed");
      const w = withAttachments(ctx, m, a.text, a.attachments, [], extras.bodyHtml, at.sendAt, filesOfReplaced(ctx, m, a.replaceEmailId, t.thread.mailbox));
      // An answered conversation was wanted: its mail teaches the filter what is not spam, and its contact is known.
      if (t.thread.status !== "spam") {
        train(ctx, inboundOf(t, 1), "ham");
        noteContacts(ctx, [t.thread.contact]);
      }
      const sent = ctx.runMutation(email.reply, {
        threadId: toThreadId(a.threadId),
        text: w.text,
        author: displayName(m),
        ...copiesOf(a),
        ...at,
        ...extras,
        ...(w.bodyHtml !== undefined ? { bodyHtml: w.bodyHtml } : {}),
        ...(w.attachments ? { attachments: w.attachments } : {}),
      });
      replacePending(ctx, a.replaceEmailId, t.thread.mailbox, a.threadId);
      if (draft) ctx.db.delete(draft);
      return sent;
    });
  },
});

/**
 * Forwards a message of a thread the member can see, as a new conversation from the same mailbox. The client writes
 * `subject` and `text` (what the member wrote above the quoted original, in their language; `bodyHtml` the same in
 * HTML); the original's files go along (attached up to ATTACH_LIMIT, the rest as links), with any the member
 * uploaded. Not a note.
 */
export const forward = mutation({
  args: { threadId: v.string(), messageId: v.string(), to: v.array(v.string()), cc: ccArg, subject: v.string(), text: v.string(), attachments: attachmentsArg, ...composerArgs },
  handler: (ctx, a) => {
    const { t, m } = threadOf(ctx, a.threadId);
    return sendOnce(ctx, m, "forward", sendTarget(a.threadId, a), a.requestId, () => {
      const msg = (t.messages as Array<{ _id: string; direction: string; attachments: Array<{ file: string; filename: string; contentType: string; inline?: boolean; contentId?: string }> }>).find((x) => x._id === a.messageId);
      if (!msg || msg.direction === "note") throw new Error("message not found in this thread");
      const draft = draftOf(ctx, m, a.draftId);
      // Not the inline images of its HTML (signature logos): nothing in the forward shows them.
      const original = msg.attachments.filter((f) => !(f.inline && f.contentId)).map((f) => ({ file: f.file, filename: f.filename, contentType: f.contentType }));
      const extras = sendExtras(ctx.db, m.userId, t.thread.mailbox, a);
      const at = sendAtOf(ctx, a.sendAt);
      if (a.replaceEmailId && a.sendAt !== undefined && !at.sendAt) throw new EmberError("ValidationError", "new time already passed");
      const w = withAttachments(ctx, m, a.text, a.attachments, original, extras.bodyHtml, at.sendAt, filesOfReplaced(ctx, m, a.replaceEmailId, t.thread.mailbox));
      const sent = ctx.runMutation(email.compose, {
        mailbox: t.thread.mailbox,
        to: a.to,
        ...copiesOf(a),
        ...at,
        subject: a.subject,
        text: w.text,
        author: displayName(m),
        ...extras,
        ...(w.bodyHtml !== undefined ? { bodyHtml: w.bodyHtml } : {}),
        ...(w.attachments ? { attachments: w.attachments } : {}),
      });
      replacePending(ctx, a.replaceEmailId, t.thread.mailbox);
      if (draft) ctx.db.delete(draft);
      return sent;
    });
  },
});

/** Mention alerts never include the note or offer actions that could send a reply to the customer. */
export function mentionPushesFor(ctx: MutationCtx, mailbox: string, threadId: string, text: string, author: string) {
  if (!text.includes("@[")) return [];
  const personal = owners(ctx.db);
  if (personal.has(mailbox)) return [];
  const team = ctx.db.query("members").collect()
    .filter((m) => canSeeWith(personal, m, mailbox))
    .map((m) => ({ ...m, name: displayName(m) }));
  const recipients = new Set(noteMentions(text, team, author).map((m) => m.userId));
  const targets = team.filter((m) => recipients.has(m.userId) && !prefsOf(ctx.db, m.userId).muted.includes(mailbox));
  if (!targets.length) return [];
  const boxes = ctx.runQuery(email.mailboxes, {}).map((b) => b.name)
    .filter((box) => targets.some((m) => canSeeWith(personal, m, box)));
  const counts = badgeCountsOf(ctx, boxes);
  return targets.map((m) => {
    const badge = boxes.reduce((n, box) => n + (canSeeWith(personal, m, box) ? counts[box]!.unread : 0), 0);
    return { userId: m.userId, message: {
      title: "Você recebeu uma menção em uma nota",
      data: { threadId, mailbox, at: ctx.now, mention: true, badge },
      sound: "default" as const, threadId, channelId: MAIL_CHANNEL, badge,
    } };
  });
}

/** An internal note on the thread (never sent); `draftId`: the note's draft, deleted with it. */
export const note = mutation({
  args: { threadId: v.string(), text: v.string(), draftId: v.optional(v.string()) },
  handler: (ctx, a) => {
    const { m, t } = threadOf(ctx, a.threadId);
    const draft = draftOf(ctx, m, a.draftId);
    const r = ctx.runMutation(email.note, { threadId: toThreadId(a.threadId), text: a.text, author: displayName(m) });
    const mailbox = t.thread.mailbox;
    for (const { userId, message } of mentionPushesFor(ctx, mailbox, a.threadId, a.text, m.userId)) {
      push.send(ctx, [userId], message);
    }
    if (draft) ctx.db.delete(draft);
    return r;
  },
});

export const markRead = mutation({
  args: { threadId: v.string() },
  handler: (ctx, a) => {
    threadOf(ctx, a.threadId);
    return ctx.runMutation(email.markRead, { ...a, threadId: toThreadId(a.threadId) });
  },
});

const threadStatus = v.union(v.literal("open"), v.literal("waiting"), v.literal("closed"), v.literal("spam"));
type Status = "open" | "waiting" | "closed" | "spam";

function updateStatus(ctx: MutationCtx, t: ReturnType<typeof threadOf>["t"], status: Status, author: string) {
  if (status === "spam" && t.thread.status !== "spam") train(ctx, inboundOf(t), "spam");
  else if (status !== "spam" && t.thread.status === "spam") untrainSpam(ctx, t);
  return ctx.runMutation(email.setStatus, { threadId: toThreadId(t.thread._id), status, author });
}

export const setStatus = mutation({
  args: { threadId: v.string(), status: threadStatus },
  handler: (ctx, a) => {
    const { t, m } = threadOf(ctx, a.threadId);
    return updateStatus(ctx, t, a.status, m.userId);
  },
});

function sharedThread(ctx: QueryCtx, threadId: string) {
  const t = ctx.runQuery(email.thread, { threadId: toThreadId(threadId) });
  if (!t || ownerOf(ctx.db, t.thread.mailbox) !== null) throw new EmberError("NotFound", "thread not found");
  return t;
}

export const keyStatus = internalMutation({
  args: { threadId: v.string(), status: threadStatus, author: v.string() },
  handler: (ctx, a) => updateStatus(ctx, sharedThread(ctx, a.threadId), a.status, a.author),
});

function clearThreadState(ctx: MutationCtx, threadId: string) {
  const marker = ctx.db.query("deliveryMarkers").withIndex("by_thread", (q) => q.eq("threadId", threadId)).first();
  if (marker) ctx.db.delete(marker._id);
  for (const b of ctx.db.query("bookmarks").withIndex("by_thread_user", (q) => q.eq("threadId", threadId)).collect()) ctx.db.delete(b._id);
  for (const d of ctx.db.query("drafts").withIndex("by_thread", (q) => q.eq("threadId", threadId)).collect()) ctx.db.delete(d._id);
}

/** The admins read the audit log: what an owner does in their personal mailbox stays out of it. */
const audited = (ctx: QueryCtx, mailbox: string | null | undefined) => !mailbox || ownerOf(ctx.db, mailbox) === null;

function removeThread(ctx: MutationCtx, threadId: string, actor: string) {
  clearThreadState(ctx, threadId);
  const result = ctx.runMutation(email.deleteThread, { threadId: toThreadId(threadId) });
  if (result.deleted && audited(ctx, result.mailbox)) audit.log(ctx, { action: "thread.delete", actor, target: threadId });
  return result;
}

export const keyDelete = internalMutation({
  args: { threadId: v.string(), actor: v.string() },
  handler: (ctx, a) => {
    sharedThread(ctx, a.threadId);
    return removeThread(ctx, a.threadId, a.actor);
  },
});

/**
 * Deletes a conversation for good: its messages, notes and files (the email component's `deleteThread`; a reply still
 * waiting to go is canceled). Admins in a shared mailbox, the owner in a personal one; other members cannot.
 */
export const deleteThread = mutation({
  args: { threadId: v.string() },
  handler: (ctx, a) => {
    const { t, m } = threadOf(ctx, a.threadId);
    const owner = ownerOf(ctx.db, t.thread.mailbox);
    if (owner !== null ? owner !== m.userId : !m.admin) throw new Error("only an admin (or a personal mailbox's owner) deletes a conversation");
    return removeThread(ctx, a.threadId, m.userId);
  },
});

export const markUnread = mutation({
  args: { threadId: v.string() },
  handler: (ctx, a) => {
    threadOf(ctx, a.threadId);
    return ctx.runMutation(email.markUnread, { ...a, threadId: toThreadId(a.threadId) });
  },
});

/** Assigns a thread to a member who can see its mailbox (`userId: null` clears it). Not in a personal mailbox. */
export const assign = mutation({
  args: { threadId: v.string(), userId: v.union(v.string(), v.null()) },
  handler: (ctx, a) => {
    const { t, m } = threadOf(ctx, a.threadId);
    if (ownerOf(ctx.db, t.thread.mailbox) !== null) throw new Error("a personal mailbox has no assignment");
    if (a.userId === null) return ctx.runMutation(email.assign, { threadId: toThreadId(a.threadId), assignee: null, author: m.userId });
    const target = ctx.db.query("members").withIndex("by_user", (q) => q.eq("userId", a.userId!)).first() as Member | null;
    if (!target || !canSee(ctx.db, target, t.thread.mailbox)) throw new Error(`${a.userId} cannot see mailbox ${t.thread.mailbox}`);
    return ctx.runMutation(email.assign, { threadId: toThreadId(a.threadId), assignee: target.userId, assigneeName: displayName(target), author: m.userId });
  },
});

/** A new conversation from a mailbox (answers join it through the thread token). */
export const compose = mutation({
  args: { mailbox: v.string(), to: v.array(v.string()), cc: ccArg, subject: v.string(), text: v.string(), attachments: attachmentsArg, ...composerArgs },
  handler: (ctx, a) => {
    const m = allowed(ctx, a.mailbox);
    return sendOnce(ctx, m, "compose", sendTarget(a.mailbox, a), a.requestId, () => {
      const draft = draftOf(ctx, m, a.draftId);
      const extras = sendExtras(ctx.db, m.userId, a.mailbox, a);
      const at = sendAtOf(ctx, a.sendAt);
      if (a.replaceEmailId && a.sendAt !== undefined && !at.sendAt) throw new EmberError("ValidationError", "new time already passed");
      const w = withAttachments(ctx, m, a.text, a.attachments, [], extras.bodyHtml, at.sendAt, filesOfReplaced(ctx, m, a.replaceEmailId, a.mailbox));
      noteContacts(ctx, a.to);
      const sent = ctx.runMutation(email.compose, {
        mailbox: a.mailbox,
        to: a.to,
        ...copiesOf(a),
        ...at,
        subject: a.subject,
        text: w.text,
        author: displayName(m),
        ...extras,
        ...(w.bodyHtml !== undefined ? { bodyHtml: w.bodyHtml } : {}),
        ...(w.attachments ? { attachments: w.attachments } : {}),
      });
      replacePending(ctx, a.replaceEmailId, a.mailbox);
      if (draft) ctx.db.delete(draft);
      return sent;
    });
  },
});

/** Only the caller's public inbox name. Permissions and login credentials are independent. */
export const setDisplayName = mutation({
  args: { name: v.string() },
  handler: (ctx, a) => {
    const row = member(ctx);
    const name = a.name.trim();
    if (!name || name.length > 100 || /[\r\n\0]/.test(name)) throw new EmberError("ValidationError", "invalid display name");
    ctx.db.patch(row._id, { name });
    return null;
  },
});

/** Who the signed-in user is for the inbox: null when signed out or not a member (the app shows "ask an admin"). */
export const me = query({
  args: {},
  handler: (ctx) => {
    const who = ctx.auth.getUserIdentity();
    if (!who) return null;
    const m = ctx.db.query("members").withIndex("by_user", (q) => q.eq("userId", who.subject)).first() as Member | null;
    if (!m) return { userId: who.subject, member: false as const, name: null, admin: false, mailboxes: [] as string[] };
    return { userId: m.userId, member: true as const, name: m.name ?? null, admin: !!m.admin, mailboxes: memberMailboxes(ctx, m) };
  },
});

/**
 * Asks for access: the signed-in user, not a member yet, is listed for admins (GET /inbox/members `requests`) with the
 * email and name of their sign-in, so an admin grants them (or makes their own mailbox) without asking for an id. A
 * member's call does nothing; calling again keeps the first `at` and only updates a changed email or name.
 */
export const requestAccess = mutation({
  args: {},
  handler: (ctx) => {
    const who = ctx.auth.getUserIdentity();
    if (!who) throw new Error("unauthenticated");
    if (ctx.db.query("members").withIndex("by_user", (q) => q.eq("userId", who.subject)).first()) return null;
    limiter.limit(ctx, "access", { key: who.subject, throws: true });
    // Ember auth puts the sign-in's email and name in the token's claims (typed: ./_generated/claims). A token from
    // elsewhere (SSO) may lack them, so each is still checked.
    const claim = (c: unknown) => (typeof c === "string" && c ? c : null);
    const email = claim(who.claims?.email);
    const name = claim(who.claims?.name);
    const row = { userId: who.subject, at: ctx.now, ...(email ? { email: email.slice(0, 320) } : {}), ...(name ? { name: name.slice(0, 200) } : {}) };
    const prev = ctx.db.query("accessRequests").withIndex("by_user", (q) => q.eq("userId", who.subject)).first();
    if (!prev) ctx.db.insert("accessRequests", row);
    // Asking again keeps when they first asked; only a changed email or name is written.
    else {
      // A sign-in without an email or a name never clears the one stored.
      const changed = { ...(email && email.slice(0, 320) !== prev.email ? { email: email.slice(0, 320) } : {}), ...(name && name.slice(0, 200) !== prev.name ? { name: name.slice(0, 200) } : {}) };
      if (Object.keys(changed).length) ctx.db.patch(prev._id, changed);
    }
    return null;
  },
});

/** Members who can see a mailbox (assignment picker). */
export const members = query({
  args: { mailbox: v.string() },
  handler: (ctx, a) => {
    allowed(ctx, a.mailbox);
    const personal = owners(ctx.db);
    return (ctx.db.query("members").collect() as Member[])
      .filter((m) => canSeeWith(personal, m, a.mailbox))
      .map((m) => ({ userId: m.userId, name: displayName(m) }));
  },
});

/**
 * Download URLs of a thread's attachments, by file id (signed, stable within a 5-minute window). Separate from
 * `thread` so that query keeps returning complete documents (offline replicas store them as they are).
 */
export const attachments = query({
  args: { threadId: v.string() },
  handler: (ctx, a) => {
    const { t } = threadOf(ctx, a.threadId);
    const out: Record<string, string | null> = {};
    for (const msg of t.messages as Array<{ attachments: Array<{ file: string; filename: string }> }>) {
      for (const f of msg.attachments) out[f.file] = ctx.storage.getUrl(f.file, { download: f.filename });
    }
    return out;
  },
});

/** Only addresses and ordering timestamps cross the wire. Offline sync still needs complete messages. */
export const contacts = query({
  args: {},
  handler: (ctx): ContactData => {
    const mailboxes = memberMailboxes(ctx, member(ctx));
    const recent = ctx.runQuery(email.recent, { mailboxes, threads: 100 });
    return {
      threads: recent.threads.map(({ contact, contactName, lastMessageAt }) => ({ contact, ...(contactName ? { contactName } : {}), lastMessageAt })),
      messages: recent.messages.map(({ from, to, cc, at }) => ({ from, to, cc, at })),
    };
  },
});

/**
 * The member's latest threads with all their messages (complete documents). The mobile app keeps this subscribed
 * (`sync`), so its offline replica — and its local FTS5 search — covers recent mail of every mailbox it can see.
 */
export const recent = query({
  args: { threads: v.optional(v.number()) },
  handler: (ctx, a) => {
    const m = member(ctx);
    return ctx.runQuery(email.recent, { mailboxes: memberMailboxes(ctx, m), threads: a.threads ?? 50 });
  },
});

/**
 * The mobile app registers its push token after sign-in. `provider` is "expo" (an Expo push token) or "apns" / "fcm"
 * (the direct transport: the native token, its APNs environment and the device's public key, so the push component
 * seals each notification to it).
 */
export const registerDevice = mutation({
  args: {
    token: v.string(),
    provider: v.optional(v.string()),
    platform: v.optional(v.string()),
    deviceName: v.optional(v.string()),
    environment: v.optional(v.string()),
    publicKey: v.optional(v.string()),
  },
  handler: (ctx, a) => {
    const m = member(ctx);
    return push.register(ctx, {
      userId: m.userId,
      token: a.token,
      ...(a.provider ? { provider: a.provider } : {}),
      ...(a.platform ? { platform: a.platform } : {}),
      ...(a.deviceName ? { deviceName: a.deviceName } : {}),
      ...(a.environment ? { environment: a.environment } : {}),
      ...(a.publicKey ? { publicKey: a.publicKey } : {}),
    });
  },
});

export const unregisterDevice = mutation({ args: { token: v.string() }, handler: (ctx, a) => (member(ctx), push.unregister(ctx, a.token)) });

// ---------------------------------------------------------------------------------------------- notifications
// Ajustes › Notificações (ember/notifications.ts): which of the member's mailboxes push to them, and whether the
// notification shows the subject and the snippet. Theirs only, for every device they signed in on.

/** `{ muted, preview }`: `muted` lists only mailboxes the member still sees. */
export const notifications = query({
  args: {},
  handler: (ctx) => {
    const m = member(ctx);
    const p = prefsOf(ctx.db, m.userId);
    const seen = new Set(memberMailboxes(ctx, m));
    return { muted: p.muted.filter((b) => seen.has(b)), preview: p.preview };
  },
});

/**
 * Turns one mailbox's pushes on or off (`mailbox` + `enabled`), and/or the preview. Returns the preferences as
 * `inbox:notifications` does (`muted` filtered to the mailboxes the member sees). Nothing is written when nothing
 * changes (no row until the member really changes something).
 */
export const setNotifications = mutation({
  args: { mailbox: v.optional(v.string()), enabled: v.optional(v.boolean()), preview: v.optional(v.boolean()) },
  handler: (ctx, a) => {
    const m = member(ctx);
    if ((a.mailbox === undefined) !== (a.enabled === undefined)) throw new Error("mailbox and enabled go together");
    if (a.mailbox !== undefined && !canSee(ctx.db, m, a.mailbox)) throw new Error(`no access to mailbox ${a.mailbox}`);
    const doc = prefsDoc(ctx.db, m.userId);
    const p = prefsOf(ctx.db, m.userId);
    const muted = a.mailbox === undefined ? p.muted : a.enabled ? p.muted.filter((b) => b !== a.mailbox) : [...new Set([...p.muted, a.mailbox])];
    const preview = a.preview ?? p.preview;
    const changed = preview !== p.preview || muted.length !== p.muted.length || muted.some((b, i) => b !== p.muted[i]);
    if (changed) {
      const next = { muted, preview, updatedAt: ctx.now };
      if (doc) ctx.db.patch(doc._id, next);
      else ctx.db.insert("notificationPrefs", { userId: m.userId, ...next });
    }
    const seen = new Set(memberMailboxes(ctx, m));
    return { muted: muted.filter((b) => seen.has(b)), preview };
  },
});

// ---------------------------------------------------------------------------------------------- composer
// Signatures, drafts and saved replies (rules and limits: ember/composer.ts, shared with the clients as
// `@freecorps/mail-email-html/compose`). Signatures and drafts are the member's own, never anyone else's; saved
// replies belong to a mailbox.

const optionalMailbox = v.optional(v.union(v.string(), v.null()));

/** The member's signatures: their default (`mailbox` absent) and per mailbox, for the mailboxes they still see. */
export const signatures = query({
  args: {},
  handler: (ctx) => {
    const m = member(ctx);
    const personal = owners(ctx.db);
    return signaturesOf(ctx.db, m.userId).filter((s) => s.mailbox === undefined || canSeeWith(personal, m, s.mailbox));
  },
});

/**
 * The signature the member's mail from `mailbox` carries (the composer's preview): the one saved for that mailbox,
 * else their default, else null (no signature). `from`: that mailbox, or null for the default.
 */
export const signature = query({
  args: { mailbox: v.string() },
  handler: (ctx, a) => {
    const m = allowed(ctx, a.mailbox);
    const s = effectiveSignature(ctx.db, m.userId, a.mailbox);
    return s ? { text: s.text, html: s.html ?? null, from: s.from } : null;
  },
});

/**
 * Saves the member's signature for `mailbox` (one they see, shared or personal), or their default for every mailbox
 * with `mailbox` absent or null. `text` is the text part (at most 5k), `html` the rich one (at most 20k, sanitized by
 * Ember when sent). Returns the signature's id.
 */
export const setSignature = mutation({
  args: { mailbox: optionalMailbox, text: v.string(), html: v.optional(v.string()), plainOnly: v.optional(v.boolean()), mobileEditor: v.optional(v.boolean()) },
  handler: (ctx, a) => {
    const m = a.mailbox ? allowed(ctx, a.mailbox) : member(ctx);
    checkSignature(a.text, a.html);
    const mailbox = a.mailbox ?? undefined;
    const doc = { userId: m.userId, ...(mailbox ? { mailbox } : {}), text: a.text, ...(a.html !== undefined && a.html.trim() ? { html: a.html } : {}), updatedAt: ctx.now };
    const prev = signaturesOf(ctx.db, m.userId).find((s) => s.mailbox === mailbox);
    if (!prev) return ctx.db.insert("signatures", doc);
    if (prev.html && (a.plainOnly || (a.mobileEditor && !editableFormat(prev.text, prev.html)))) throw new Error("signature now has formatting");
    ctx.db.replace(prev._id, doc);
    return prev._id;
  },
});

/** Deletes the member's signature for `mailbox` (or their default): true when there was one. */
export const deleteSignature = mutation({
  args: { mailbox: optionalMailbox, plainOnly: v.optional(v.boolean()), mobileEditor: v.optional(v.boolean()) },
  handler: (ctx, a) => {
    const m = member(ctx);
    const prev = signaturesOf(ctx.db, m.userId).find((s) => s.mailbox === (a.mailbox ?? undefined));
    if (prev?.html && (a.plainOnly || (a.mobileEditor && !editableFormat(prev.text, prev.html)))) throw new Error("signature now has formatting");
    if (prev) ctx.db.delete(prev._id);
    return !!prev;
  },
});

/**
 * The member's drafts, newest first (complete documents, for offline replicas), only for mailboxes they still see.
 * `threadId`: that thread's drafts (reply, note, forward), which needs access to it.
 */
export const drafts = query({
  args: { threadId: v.optional(v.string()) },
  handler: (ctx, a) => {
    const m = member(ctx);
    if (a.threadId !== undefined) {
      threadOf(ctx, a.threadId);
      return (ctx.db.query("drafts").withIndex("by_thread", (q) => q.eq("threadId", a.threadId).eq("userId", m.userId)).collect() as DraftDoc[])
        .filter((d) => d.userId === m.userId)
        .sort((x, y) => y.updatedAt - x.updatedAt);
    }
    const personal = owners(ctx.db);
    const mine = ctx.db.query("drafts").withIndex("by_user", (q) => q.eq("userId", m.userId)).order("desc").take(L.draftsPerMember) as DraftDoc[];
    return mine.filter((d) => canSeeWith(personal, m, d.mailbox));
  },
});

const kindArg = v.union(...DRAFT_KINDS.map((k) => v.literal(k)));

/**
 * Saves a draft (clients debounce). `id`: the draft to replace (the member's own); without it, a reply, note or
 * forward replaces the member's draft of the same kind on that thread (one per thread and kind, so two devices
 * write the same one), and a new conversation is a new draft. Every call writes the whole draft.
 *
 *   reply | note  threadId (the mailbox is the thread's)
 *   forward       threadId and messageId (the message forwarded; its files go along when sent)
 *   compose       mailbox (one the member sees)
 *
 * `attachments`: the member's own uploads (`generateUploadUrl`), kept while the draft waits. Returns `{ id, updatedAt }`.
 */
export const saveDraft = mutation({
  args: {
    id: v.optional(v.string()),
    kind: kindArg,
    threadId: v.optional(v.string()),
    messageId: v.optional(v.string()),
    mailbox: v.optional(v.string()),
    to: v.optional(v.array(v.string())),
    cc: v.optional(v.array(v.string())),
    bcc: v.optional(v.array(v.string())),
    subject: v.optional(v.string()),
    text: v.string(),
    bodyHtml: v.optional(v.string()),
    attachments: attachmentsArg,
  },
  handler: (ctx, a) => {
    const m = member(ctx);
    let mailbox: string;
    if (a.kind === "compose") {
      if (!a.mailbox) throw new Error("mailbox: required for a new conversation");
      if (a.threadId !== undefined || a.messageId !== undefined) throw new Error("a new conversation's draft has no thread");
      allowed(ctx, a.mailbox);
      mailbox = a.mailbox;
    } else {
      if (!a.threadId) throw new Error(`threadId: required for a ${a.kind} draft`);
      const { t } = threadOf(ctx, a.threadId);
      mailbox = t.thread.mailbox;
      if (a.kind === "forward") {
        const msg = a.messageId && (t.messages as Array<{ _id: string; direction: string }>).find((x) => x._id === a.messageId);
        if (!msg || msg.direction === "note") throw new Error("message not found in this thread");
      } else if (a.messageId !== undefined) throw new Error(`a ${a.kind} draft has no messageId`);
    }
    // Each file's size is the stored one (the client's, if sent, is ignored); unknown while still uploading.
    const attachments: DraftAttachment[] = (a.attachments ?? []).map(({ file, filename, contentType }) => {
      const meta = ctx.storage.getMetadata(file) as { size: number | null } | null;
      return { file: toFileId(file), filename, contentType, ...(meta?.size ? { size: meta.size } : {}) };
    });
    const doc = {
      userId: m.userId,
      kind: a.kind,
      ...(a.kind !== "compose" ? { threadId: a.threadId! } : {}),
      ...(a.kind === "forward" ? { messageId: a.messageId! } : {}),
      mailbox,
      to: a.to ?? [],
      cc: a.cc ?? [],
      bcc: a.bcc ?? [],
      subject: a.subject ?? "",
      text: a.text,
      ...(a.bodyHtml !== undefined && a.bodyHtml.trim() ? { bodyHtml: a.bodyHtml } : {}),
      attachments,
      updatedAt: ctx.now,
    };
    checkDraft(doc);
    for (const f of attachments) {
      // Only the member's own uploads, as when sending (a draft never holds another mailbox's file).
      const up = ctx.db.query("uploads").withIndex("by_file", (q) => q.eq("file", f.file)).first() as { userId: string } | null;
      if (!up || up.userId !== m.userId) throw new Error(`attachment ${f.filename}: not an upload of yours`);
      if (!ctx.storage.getMetadata(f.file)) throw new Error(`attachment ${f.filename}: file not found`);
    }
    let prev: DraftDoc | null = null;
    if (a.id !== undefined) {
      const id = ctx.db.normalizeId("drafts", a.id);
      prev = id ? (ctx.db.get(id) as DraftDoc | null) : null;
      if (!prev || prev.userId !== m.userId) throw new Error("draft not found");
    } else if (a.kind !== "compose") {
      prev = (ctx.db.query("drafts").withIndex("by_thread", (q) => q.eq("threadId", a.threadId!).eq("userId", m.userId)).collect() as DraftDoc[]).find((d) => d.userId === m.userId && d.kind === a.kind) ?? null;
    }
    if (prev) {
      ctx.db.replace(prev._id, doc);
      return { id: prev._id, updatedAt: ctx.now };
    }
    const mine = ctx.db.query("drafts").withIndex("by_user", (q) => q.eq("userId", m.userId)).take(L.draftsPerMember) as DraftDoc[];
    if (mine.length >= L.draftsPerMember) {
      // Drafts in mailboxes the member no longer sees are unreachable (`inbox:drafts` hides them): they give their
      // place back instead of counting against the cap.
      const personal = owners(ctx.db);
      const hidden = mine.filter((d) => !canSeeWith(personal, m, d.mailbox));
      for (const d of hidden) ctx.db.delete(d._id);
      if (mine.length - hidden.length >= L.draftsPerMember) throw new Error(`at most ${L.draftsPerMember} drafts: send or delete some`);
    }
    return { id: ctx.db.insert("drafts", doc) as string, updatedAt: ctx.now };
  },
});

/** Deletes one of the member's drafts: true when it was there (false when already gone). */
export const deleteDraft = mutation({
  args: { id: v.string() },
  handler: (ctx, a) => {
    const m = member(ctx);
    const id = ctx.db.normalizeId("drafts", a.id);
    const d = id ? (ctx.db.get(id) as DraftDoc | null) : null;
    if (!d) return false;
    if (d.userId !== m.userId) throw new Error("draft not found");
    ctx.db.delete(d._id);
    return true;
  },
});

/** Daily (ember/crons.ts): removes drafts untouched for 30 days, 500 per run, then runs again if there were more. */
export const pruneDrafts = internalMutation({
  args: {},
  handler: (ctx) => {
    const old = ctx.db.query("drafts").withIndex("by_updated", (q) => q.lt("updatedAt", ctx.now - DRAFT_TTL_MS)).take(500) as DraftDoc[];
    for (const d of old) ctx.db.delete(d._id);
    if (old.length === 500) ctx.scheduler.runAfter(0, internal.inbox.pruneDrafts, {});
    return old.length;
  },
});

/** Forgets send ids older than SEND_REQUEST_TTL_MS (daily, ember/crons.ts), 500 at a time. */
export const pruneSendRequests = internalMutation({
  args: {},
  handler: (ctx) => {
    const old = ctx.db.query("sendRequests").withIndex("by_at", (q) => q.lt("at", ctx.now - SEND_REQUEST_TTL_MS)).take(500);
    for (const r of old) ctx.db.delete(r._id);
    if (old.length === 500) ctx.scheduler.runAfter(0, internal.inbox.pruneSendRequests, {});
    return old.length;
  },
});

/** The stars and pins (with the subject they copy) of conversations a mailbox's retention deleted: the component purges
 * those by itself, without `deleteThread` (daily, ember/crons.ts), 50 at a time. Every mark is checked, also where the
 * retention was turned off since. */
export const pruneBookmarks = internalMutation({
  args: { cursor: v.optional(v.string()) },
  limits: { bytesRead: 64 * 1024 * 1024 },
  handler: (ctx, a): number => {
    const page = ctx.db.query("bookmarks").withIndex("by_thread_user").paginate({ numItems: 50, cursor: a.cursor ?? null });
    const gone = [...new Set(page.page.map((b) => b.threadId))].filter((threadId) => !ctx.runQuery(email.thread, { threadId: toThreadId(threadId) }));
    for (const threadId of gone) clearThreadState(ctx, threadId);
    if (!page.isDone) ctx.scheduler.runAfter(0, internal.inbox.pruneBookmarks, { cursor: page.continueCursor });
    return gone.length;
  },
});

/** Delivery markers are a cache: this long after a conversation's last provider event they go (daily), and with them the
 * ones of conversations the retention deleted. */
export const DELIVERY_MARKER_TTL_MS = 30 * 24 * 3600 * 1000;
export const pruneDeliveryMarkers = internalMutation({
  args: {},
  handler: (ctx) => {
    const old = ctx.db.query("deliveryMarkers").withIndex("by_at", (q) => q.lt("at", ctx.now - DELIVERY_MARKER_TTL_MS)).take(500);
    for (const r of old) ctx.db.delete(r._id);
    if (old.length === 500) ctx.scheduler.runAfter(0, internal.inbox.pruneDeliveryMarkers, {});
    return old.length;
  },
});

/** Push devices not registered this long are removed by the daily `inbox:prunePushDevices`. The app registers on every
 * launch and the push component refreshes `updatedAt` at most once a day, so 60 days is an app not opened in two months. */
export const PUSH_DEVICE_TTL_MS = 60 * 24 * 3600 * 1000;

/** Removes push devices that stopped registering (uninstalled, replaced): the push component's `pruneStale` (Ember
 * 0.10) deletes up to 500 now and continues in a job while more are left. Daily, ember/crons.ts. */
export const prunePushDevices = internalMutation({
  args: {},
  handler: (ctx) => push.pruneStale(ctx, PUSH_DEVICE_TTL_MS),
});

/**
 * A mailbox's saved replies, by title (complete documents, for offline replicas). Templates as written: the clients
 * fill their variables when inserting one (`fillSavedReply` and the variable set in
 * `@freecorps/mail-email-html/compose`: {nome}, {primeiro_nome}, {email}, {caixa}, {agente}, {numero}).
 * A member may change one when `createdBy` is them or they are an admin.
 */
export const savedReplies = query({
  args: { mailbox: v.string() },
  handler: (ctx, a) => {
    allowed(ctx, a.mailbox);
    return (ctx.db.query("savedReplies").withIndex("by_mailbox", (q) => q.eq("mailbox", a.mailbox)).collect() as SavedReplyDoc[]).sort(
      (x, y) => x.title.localeCompare(y.title, "pt-BR", { sensitivity: "base" }) || x._creationTime - y._creationTime,
    );
  },
});

function savedReplyOf(ctx: QueryCtx, id: string) {
  const nid = ctx.db.normalizeId("savedReplies", id);
  const r = nid ? (ctx.db.get(nid) as SavedReplyDoc | null) : null;
  if (!r) throw new Error("saved reply not found");
  const m = allowed(ctx, r.mailbox);
  if (r.createdBy !== m.userId && !m.admin) throw new Error("only its author or an admin changes a saved reply");
  return r;
}

/**
 * Creates a saved reply in `mailbox` (any member who sees it), or with `id` replaces one of that mailbox (its author
 * or an admin). `title` at most 200, `text` and `bodyHtml` at most 200k. Returns `{ id, updatedAt }`.
 */
export const saveSavedReply = mutation({
  args: { id: v.optional(v.string()), mailbox: v.string(), title: v.string(), text: v.string(), bodyHtml: v.optional(v.string()) },
  handler: (ctx, a) => {
    const m = allowed(ctx, a.mailbox);
    checkSavedReply(a);
    const body = { mailbox: a.mailbox, title: a.title.trim(), text: a.text, ...(a.bodyHtml !== undefined && a.bodyHtml.trim() ? { bodyHtml: a.bodyHtml } : {}), updatedAt: ctx.now };
    if (a.id !== undefined) {
      const prev = savedReplyOf(ctx, a.id);
      if (prev.mailbox !== a.mailbox) throw new Error("saved reply not found");
      ctx.db.replace(prev._id, { ...body, createdBy: prev.createdBy });
      return { id: prev._id, updatedAt: ctx.now };
    }
    if (ctx.db.query("savedReplies").withIndex("by_mailbox", (q) => q.eq("mailbox", a.mailbox)).take(L.savedRepliesPerMailbox).length >= L.savedRepliesPerMailbox) {
      throw new Error(`at most ${L.savedRepliesPerMailbox} saved replies per mailbox`);
    }
    return { id: ctx.db.insert("savedReplies", { ...body, createdBy: m.userId }) as string, updatedAt: ctx.now };
  },
});

/** Deletes a saved reply (its author or an admin). */
export const deleteSavedReply = mutation({
  args: { id: v.string() },
  handler: (ctx, a) => {
    ctx.db.delete(savedReplyOf(ctx, a.id)._id);
    return true;
  },
});

// ---------------------------------------------------------------------------------------------- conversation state
// Tags, the activity timeline, snooze, scheduled sends and presence: the email component's (Ember 0.7), behind the same
// rule as everything else here (a member sees only their mailboxes; a personal one only its owner). Every change is
// recorded on the thread's timeline with the member's user id as its author, so `activity` names who did it.

/**
 * The tags of `mailbox` (one the member sees), or with no `mailbox` those of every mailbox they see; each in its
 * mailbox's order. Complete documents (`_id`, `mailbox`, `name`, `color`, `order`, ...), for offline replicas.
 */
export const tags = query({
  args: { mailbox: v.optional(v.string()) },
  handler: (ctx, a) => {
    if (a.mailbox !== undefined) {
      allowed(ctx, a.mailbox);
      return tagsOf(ctx, [a.mailbox]);
    }
    return tagsOf(ctx, memberMailboxes(ctx, member(ctx)));
  },
});

/**
 * A new tag of `mailbox` (any member who sees it): `name` 1..40 characters, unique in the mailbox ignoring case;
 * `color` one of TAG_COLORS (`@freecorps/ember-email/schema`, gray by default); `order` last by default. At most 100
 * per mailbox. Returns the tag's id.
 */
export const createTag = mutation({
  args: { mailbox: v.string(), name: v.string(), color: v.optional(v.string()), order: v.optional(v.number()) },
  handler: (ctx, a) => {
    allowed(ctx, a.mailbox);
    return ctx.runMutation(email.createTag, a) as string;
  },
});

/** Renames, recolors or moves a tag of a mailbox the member sees (absent fields are kept). Returns its id. */
export const updateTag = mutation({
  args: { tagId: v.string(), name: v.optional(v.string()), color: v.optional(v.string()), order: v.optional(v.number()) },
  handler: (ctx, a) => {
    tagOf(ctx, member(ctx), a.tagId);
    return ctx.runMutation(email.updateTag, a) as string;
  },
});

/** Deletes a tag of a mailbox the member sees, and takes it off every thread. Returns `{ deleted: true }`. */
export const deleteTag = mutation({
  args: { tagId: v.string() },
  handler: (ctx, a) => {
    tagOf(ctx, member(ctx), a.tagId);
    return ctx.runMutation(email.deleteTag, a) as { deleted: boolean };
  },
});

/** Sets a thread's tags (ids of its mailbox's tags, at most 20). Returns the tag ids as written. */
export const setTags = mutation({
  args: { threadId: v.string(), tags: v.array(v.string()) },
  handler: (ctx, a) => {
    const { m } = threadOf(ctx, a.threadId);
    return ctx.runMutation(email.setTags, { ...a, author: m.userId }) as string[];
  },
});

/** Adds a tag (of the thread's mailbox) to a thread. Returns the thread's tag ids. */
export const addTag = mutation({
  args: { threadId: v.string(), tag: v.string() },
  handler: (ctx, a) => {
    const { m } = threadOf(ctx, a.threadId);
    return ctx.runMutation(email.addTag, { ...a, author: m.userId }) as string[];
  },
});

/** Takes a tag off a thread. Returns the thread's tag ids. */
export const removeTag = mutation({
  args: { threadId: v.string(), tag: v.string() },
  handler: (ctx, a) => {
    const { m } = threadOf(ctx, a.threadId);
    return ctx.runMutation(email.removeTag, { ...a, author: m.userId }) as string[];
  },
});

/** Who did something on the timeline: a member (`userId`), a name with no member (`userId: null`), or null (the system). */
export type Actor = { userId: string | null; name: string } | null;

/**
 * Resolves timeline authors to members. Changes made here carry the member's user id; a reply's or a new
 * conversation's carry the name it was sent with (the message's `author`), matched to a member when exactly one has it.
 */
function actorsOf(ctx: QueryCtx) {
  const all = ctx.db.query("members").collect() as Member[];
  const byId = new Map(all.map((x) => [x.userId, x]));
  const byName = new Map<string, Member | null>();
  for (const x of all) byName.set(displayName(x), byName.has(displayName(x)) ? null : x);
  return (author: string | undefined): Actor => {
    if (!author) return null;
    const x = byId.get(author) ?? byName.get(author);
    return x ? { userId: x.userId, name: displayName(x) } : { userId: null, name: author };
  };
}

/**
 * A thread's activity timeline, oldest first (the latest `limit`, default 200, at most 1000): the component's entries
 * `{ _id, kind, at, author?, data }` plus `actor` (who, resolved to the member). Kinds: `status` `{ from, to,
 * messageId? }`, `assigned` `{ from, fromName?, to, toName? }`, `tag_added` / `tag_removed` `{ tag, name, color }`,
 * `delivery` `{ emailId, status, previous, messageId?, recipient? }`, `snoozed` `{ until, previous? }`, `unsnoozed`
 * `{ reason: "time" | "inbound" | "manual", until }`, `scheduled` `{ emailId, messageId, sendAt }`,
 * `scheduled_canceled` `{ emailId, messageId? }`. Messages and notes are not in it: clients merge them by time.
 */
export const activity = query({
  args: { threadId: v.string(), limit: v.optional(v.number()) },
  handler: (ctx, a) => {
    threadOf(ctx, a.threadId);
    const actor = actorsOf(ctx);
    const rows = ctx.runQuery(email.activity, a) as Array<{ author?: string } & Record<string, unknown>>;
    return rows.map((r) => ({ ...r, actor: actor(r.author) }));
  },
});

/**
 * Snoozes a thread until `until` (ms, in the future, at most 366 days ahead), or wakes it now with `null`. Snoozed, it
 * leaves every view but `snoozed` (and their counts); at `until` it comes back on top, unread and open; an answer from
 * the contact wakes it at once. Returns `until`.
 */
export const snooze = mutation({
  args: { threadId: v.string(), until: v.union(v.number(), v.null()) },
  handler: (ctx, a) => {
    const { m } = threadOf(ctx, a.threadId);
    return ctx.runMutation(email.snooze, { ...a, author: m.userId }) as number | null;
  },
});

/** Wakes a snoozed thread now (`snooze` with `until: null`); nothing when it is not snoozed. */
export const unsnooze = mutation({
  args: { threadId: v.string() },
  handler: (ctx, a) => {
    const { m } = threadOf(ctx, a.threadId);
    ctx.runMutation(email.snooze, { threadId: a.threadId, until: null, author: m.userId });
    return null;
  },
});

/**
 * A thread's sends still waiting for their `sendAt` (`reply` / `compose` / `forward` with `sendAt`), soonest first:
 * `{ emailId, sendAt, subject, to, cc?, messageId?, author?, snippet? }`. The thread's message is there already, with
 * `scheduledFor`.
 */
export const scheduled = query({
  args: { threadId: v.string() },
  handler: (ctx, a) => {
    threadOf(ctx, a.threadId);
    return ctx.runQuery(email.scheduled, a) as Array<Record<string, unknown>>;
  },
});

/**
 * Cancels a scheduled send (or one still queued and not tried) of a thread the member sees, and removes its message
 * from the thread: `{ ok: true, status: "canceled", messageId?, threadDeleted? }` (a new conversation left with no
 * message is deleted, with every draft on it). An email already on its way: `{ ok: false, status }`.
 */
export const cancelScheduled = mutation({
  args: { emailId: v.string() },
  handler: (ctx, a) => {
    return cancelPending(ctx, a.emailId);
  },
});

function cancelPending(ctx: MutationCtx, emailId: string, mailbox?: string, replyTo?: string) {
  const m = member(ctx);
  const e = ctx.runQuery(email.get, { id: emailId }) as { threadId?: string } | null;
  const t = e?.threadId ? ctx.runQuery(email.thread, { threadId: e.threadId }) : null;
  // Only a thread's mail, of a mailbox the member sees (an API key's email, or another mailbox's, is not theirs).
  if (!t || (replyTo !== undefined && replyTo !== e?.threadId) || (mailbox !== undefined && t.thread.mailbox !== mailbox) || !canSee(ctx.db, m, t.thread.mailbox)) {
    if (mailbox !== undefined) throw notPending();
    throw new Error("email not found");
  }
  const r = ctx.runMutation(email.cancelScheduled, { emailId, author: m.userId }) as { ok: boolean; status: string; messageId?: string; threadDeleted?: boolean };
  if (r.threadDeleted && e?.threadId) clearThreadState(ctx, e.threadId);
  return r;
}

const notPending = () => new EmberError("ValidationError", "scheduled send is no longer pending");

/**
 * The files the send being replaced carries. They were authorized when it was made, by a colleague or by forwarding
 * them. Refused here when it is not a message of this mailbox that the member sees (canceled, say): the reason is that,
 * not its files.
 */
function filesOfReplaced(ctx: QueryCtx, m: Member, emailId: string | undefined, mailbox: string): ReadonlySet<string> | undefined {
  if (emailId === undefined) return undefined;
  const e = ctx.runQuery(email.get, { id: emailId });
  const t = e?.threadId ? ctx.runQuery(email.thread, { threadId: toThreadId(e.threadId) }) : null;
  if (!t || t.thread.mailbox !== mailbox || !canSee(ctx.db, m, mailbox)) throw notPending();
  const replaced = t.messages.find((x) => x.emailId === emailId);
  if (!replaced) throw notPending();
  return new Set(replaced.attachments.map((f) => f.file));
}

// Same transaction as the new delivery. A stale edit rolls back the new message and its job.
function replacePending(ctx: MutationCtx, emailId: string | undefined, mailbox: string, replyTo?: string) {
  if (emailId !== undefined && !cancelPending(ctx, emailId, mailbox, replyTo).ok) {
    throw notPending();
  }
}


/**
 * The member's presence on a thread ("Bia está respondendo"): a heartbeat, about every 10 s, with `viewing` or
 * `replying`; `null` leaves. It goes 30 s after the last heartbeat. Returns null.
 */
export const setPresence = mutation({
  args: { threadId: v.string(), state: v.union(v.literal("viewing"), v.literal("replying"), v.null()) },
  handler: (ctx, a) => {
    const { m } = threadOf(ctx, a.threadId);
    ctx.runMutation(email.setPresence, { threadId: a.threadId, userId: m.userId, name: displayName(m), state: a.state });
    return null;
  },
});

/** Who else is on a thread now (never the member themselves): `{ userId, name, state, since }`, oldest first. */
export const presence = query({
  args: { threadId: v.string() },
  handler: (ctx, a) => {
    const { m } = threadOf(ctx, a.threadId);
    return (ctx.runQuery(email.presence, a) as Array<{ userId: string; name: string; state: "viewing" | "replying"; since: number }>).filter((p) => p.userId !== m.userId);
  },
});

// ---------------------------------------------------------------------------------------------- senders
// Blocking and spam: the email component's sender rules (Ember 0.7.3) on an address or a domain (its subdomains too),
// for one mailbox or for every mailbox. `spam` files the sender's mail in Spam, `reject` refuses it at SMTP (nothing
// is stored), `allow` keeps it out of Spam and beats a broader block. A member manages the rules of the mailboxes
// they see (a personal one: its owner); the rules for every mailbox are the admins'.

const ruleActionArg = v.union(v.literal("reject"), v.literal("spam"), v.literal("allow"));
const RULE_PAGE = { numItems: 1000, cursor: null };

/** A rule as the component returns it: `mailbox` null means every mailbox. */
export type SenderRuleDoc = { _id: string; mailbox: string | null; pattern: string; kind: "address" | "domain"; action: "reject" | "spam" | "allow"; note?: string; author?: string; createdAt: number; updatedAt: number; hits: number; lastHitAt?: number };

export { SHARED_DOMAINS };

/**
 * Whether a conversation may block `domain` as a whole: a registrable domain (not `com.br`, not an IP), not free mail,
 * not a domain of one of this instance's mailboxes.
 */
function blockableDomain(ctx: QueryCtx, domain: string): boolean {
  if (SHARED_DOMAINS.has(domain) || !isRegistrable(domain)) return false;
  const own = (ctx.runQuery(email.mailboxes, {}) as Array<{ address: string }>).map((b) => hostOfAddress(b.address));
  return !own.some((d) => d === domain || d.endsWith(`.${domain}`) || domain.endsWith(`.${d}`));
}

/** Who may change rules of `mailbox` (null: every mailbox, admins only). */
function canRule(ctx: QueryCtx, mailbox: string | null): Member {
  const m = member(ctx);
  if (mailbox === null) {
    if (!m.admin) throw new Error("only an admin sets a rule for every mailbox");
  } else if (!canSee(ctx.db, m, mailbox)) throw new Error(`no access to mailbox ${mailbox}`);
  return m;
}

/**
 * The sender rules of `mailbox` (`rules`), and the rules for every mailbox that apply to it too (`global`, read-only
 * unless `canEditGlobal`), newest first. With no `mailbox` (admins): only the rules for every mailbox.
 */
export const senderRules = query({
  args: { mailbox: v.optional(v.string()) },
  handler: (ctx, a) => {
    const m = a.mailbox === undefined ? canRule(ctx, null) : allowed(ctx, a.mailbox);
    const page = (mailbox: string | null) => (ctx.runQuery(email.senderRules, { mailbox, paginationOpts: RULE_PAGE }) as { page: SenderRuleDoc[] }).page;
    return { rules: a.mailbox === undefined ? [] : page(a.mailbox), global: page(null), canEditGlobal: !!m.admin };
  },
});

// Record opaque ids only. Patterns, domains, freeform notes and message content stay out of the audit log.
function saveRule(ctx: MutationCtx, args: FunctionArgs<typeof email.setSenderRule> & { author: string }) {
  const rule = ctx.runMutation(email.setSenderRule, args);
  if (audited(ctx, args.mailbox)) audit.log(ctx, { actor: args.author, action: "senderRule." + args.action, target: rule._id });
  return rule;
}

/** The id of the rule on `input`, read before a removal (which only answers whether there was one). */
function ruleIdOf(ctx: MutationCtx, mailbox: string | null, input: string): string | undefined {
  let p: ReturnType<typeof senderPattern>;
  try {
    p = senderPattern(input);
  } catch {
    return undefined; // `removeSenderRule` refuses it, with its own error.
  }
  const match = ctx.runQuery(email.matchSender, { mailbox: mailbox ?? "", email: p.kind === "domain" ? `x@${p.pattern}` : p.pattern });
  return (match.rules as SenderRuleDoc[]).find((r) => r.mailbox === mailbox && r.pattern === p.pattern)?._id;
}

function deleteRule(ctx: MutationCtx, args: { mailbox: string | null; pattern: string }, actor: string) {
  const target = ruleIdOf(ctx, args.mailbox, args.pattern);
  const deleted = ctx.runMutation(email.removeSenderRule, args);
  if (deleted && audited(ctx, args.mailbox)) audit.log(ctx, { actor, action: "senderRule.delete", ...(target ? { target } : {}) });
  return deleted;
}

const scopeArg = { mailbox: v.union(v.string(), v.null()), pattern: v.string() };
export const keySetRule = internalMutation({
  args: { ...scopeArg, action: ruleActionArg, note: v.optional(v.union(v.string(), v.null())), author: v.string() },
  handler: (ctx, args) => {
    if (args.mailbox && ownerOf(ctx.db, args.mailbox) !== null) throw new Error("personal mailbox");
    return saveRule(ctx, args);
  },
});
export const keyRemoveRule = internalMutation({
  args: { ...scopeArg, actor: v.string() },
  handler: (ctx, { actor, ...args }) => {
    if (args.mailbox && ownerOf(ctx.db, args.mailbox) !== null) throw new Error("personal mailbox");
    return deleteRule(ctx, args, actor);
  },
});

/** Adds a rule, or changes the one on the same pattern and mailbox (`mailbox: null`: every mailbox, admins only). */
export const setSenderRule = mutation({
  args: { mailbox: v.union(v.string(), v.null()), pattern: v.string(), action: ruleActionArg, note: v.optional(v.union(v.string(), v.null())) },
  handler: (ctx, a) => {
    const m = canRule(ctx, a.mailbox);
    return saveRule(ctx, { ...a, author: m.userId });
  },
});

/** Removes the rule on `pattern` for `mailbox` (`null`: the rule for every mailbox, admins only). */
export const removeSenderRule = mutation({
  args: { mailbox: v.union(v.string(), v.null()), pattern: v.string() },
  handler: (ctx, a) => {
    const m = canRule(ctx, a.mailbox);
    return deleteRule(ctx, a, m.userId);
  },
});

/**
 * The conversation's sender (its contact) and the rules that apply to them in its mailbox, most specific first, for
 * the thread's "Block sender" / "Unblock" actions. `domainBlockable`: whether the clients offer blocking the domain.
 */
export const sender = query({
  args: { threadId: v.string() },
  handler: (ctx, a) => {
    const { t, m } = threadOf(ctx, a.threadId);
    const contact = t.thread.contact as string;
    // The registrable domain: a rule on it covers every subdomain (spammers rotate `loca30.`, `loca31.`...).
    const domain = orgDomain(contact);
    const r = ctx.runQuery(email.matchSender, { mailbox: t.thread.mailbox, email: contact }) as { effective: SenderRuleDoc | null; rules: SenderRuleDoc[] };
    return { email: contact, name: (t.thread.contactName as string | undefined) ?? null, domain, domainBlockable: blockableDomain(ctx, domain), canEditGlobal: !!m.admin, ...r };
  },
});

/**
 * Marks a conversation as spam. `block`: also files the sender's future mail in Spam (`action: "spam"`, default) or
 * refuses it (`"reject"`), by their address or their whole domain (not a free-mail domain or one of ours). The rule
 * is the mailbox's.
 */
export const reportSpam = mutation({
  args: { threadId: v.string(), block: v.optional(v.union(v.literal("address"), v.literal("domain"))), action: v.optional(v.union(v.literal("spam"), v.literal("reject"))) },
  handler: (ctx, a) => {
    const { t, m } = threadOf(ctx, a.threadId);
    const contact = t.thread.contact as string;
    const domain = orgDomain(contact);
    // Checked before anything is written: a refused domain block leaves the conversation as it was.
    if (a.block === "domain" && !blockableDomain(ctx, domain)) throw new EmberError("ValidationError", `${domain} is shared by many people (or is ours): block the address instead`, { reason: SHARED_DOMAIN_REFUSAL, domain });
    ctx.runMutation(email.setStatus, { threadId: toThreadId(a.threadId), status: "spam", author: m.userId });
    train(ctx, inboundOf(t), "spam");
    if (!a.block) return { status: "spam", rule: null };
    const rule = saveRule(ctx, { mailbox: t.thread.mailbox, pattern: a.block === "domain" ? domain : contact, action: a.action ?? "spam", author: m.userId }) as SenderRuleDoc;
    return { status: "spam", rule };
  },
});

/**
 * Takes a conversation out of Spam (back to open). `unblock`: also removes the rules that send its sender to Spam or
 * refuse them in this mailbox (the ones for every mailbox too, for an admin). Returns how many rules went and what they
 * were (`rules`: mailbox, pattern, action, note), so a client's Desfazer can set them again.
 */
export const notSpam = mutation({
  args: { threadId: v.string(), unblock: v.optional(v.boolean()) },
  handler: (ctx, a) => {
    const { t, m } = threadOf(ctx, a.threadId);
    if (t.thread.status === "spam") ctx.runMutation(email.setStatus, { threadId: toThreadId(a.threadId), status: "open", author: m.userId });
    // The filter (or a member) was wrong: it learns these as wanted mail.
    train(ctx, inboundOf(t), "ham");
    const rules: Array<Pick<SenderRuleDoc, "mailbox" | "pattern" | "action"> & { note?: string }> = [];
    if (a.unblock) {
      const r = ctx.runQuery(email.matchSender, { mailbox: t.thread.mailbox, email: t.thread.contact }) as { rules: SenderRuleDoc[] };
      for (const rule of r.rules) {
        if (rule.action === "allow" || (rule.mailbox === null && !m.admin)) continue;
        if (deleteRule(ctx, { mailbox: rule.mailbox, pattern: rule.pattern }, m.userId))
          rules.push({ mailbox: rule.mailbox, pattern: rule.pattern, action: rule.action, ...(rule.note ? { note: rule.note } : {}) });
      }
    }
    return { status: t.thread.status === "spam" ? "open" : t.thread.status, removed: rules.length, rules };
  },
});

/** Every conversation of the selection is read whole (its messages too). The clients send long selections in steps
 * (`inSteps` in packages/core). */
const BULK_LIMITS = { bytesRead: 64 * 1024 * 1024 };
// Nested mutations share the transaction and identity. Any denied thread rolls back the whole selection.
function selection(ids: string[]) {
  if (!ids.length || ids.length > VIEW_MAX) throw new EmberError("ValidationError", `select 1 to ${VIEW_MAX} conversations`);
  return new Set(ids);
}

export const bulkSetStatus = mutation({
  args: { threadIds: v.array(v.string()), status: threadStatus },
  limits: BULK_LIMITS,
  handler: (ctx, a): number => {
    const ids = selection(a.threadIds);
    for (const threadId of ids) ctx.runMutation(api.inbox.setStatus, { threadId, status: a.status });
    return ids.size;
  },
});

export const bulkAssign = mutation({
  args: { threadIds: v.array(v.string()), userId: v.union(v.string(), v.null()) },
  limits: BULK_LIMITS,
  handler: (ctx, a): number => {
    const ids = selection(a.threadIds);
    for (const threadId of ids) ctx.runMutation(api.inbox.assign, { threadId, userId: a.userId });
    return ids.size;
  },
});

export const bulkMarkRead = mutation({
  args: { threadIds: v.array(v.string()), read: v.boolean() },
  limits: BULK_LIMITS,
  handler: (ctx, a): number => {
    const ids = selection(a.threadIds);
    for (const threadId of ids) ctx.runMutation(a.read ? api.inbox.markRead : api.inbox.markUnread, { threadId });
    return ids.size;
  },
});

export const bulkTag = mutation({
  args: { threadIds: v.array(v.string()), tag: v.string(), add: v.boolean() },
  limits: BULK_LIMITS,
  handler: (ctx, a): number => {
    const ids = selection(a.threadIds);
    for (const threadId of ids) ctx.runMutation(a.add ? api.inbox.addTag : api.inbox.removeTag, { threadId, tag: a.tag });
    return ids.size;
  },
});

export const bulkSnooze = mutation({
  args: { threadIds: v.array(v.string()), until: v.union(v.number(), v.null()) },
  limits: BULK_LIMITS,
  handler: (ctx, a): number => {
    const ids = selection(a.threadIds);
    for (const threadId of ids) ctx.runMutation(api.inbox.snooze, { threadId, until: a.until });
    return ids.size;
  },
});

export const bulkDelete = mutation({
  args: { threadIds: v.array(v.string()) },
  limits: BULK_LIMITS,
  handler: (ctx, a): number => {
    const ids = selection(a.threadIds);
    for (const threadId of ids) ctx.runMutation(api.inbox.deleteThread, { threadId });
    return ids.size;
  },
});

/** Global folders, projected for both clients. A cursor never grants access to a mailbox. */
export const folder = query({
  args: {
    kind: v.union(markKind, v.literal("scheduled"), v.literal("sent"), v.literal("spam"), v.literal("unassigned")),
    limit: v.optional(v.number()),
    after: v.optional(v.object({ mailbox: v.string(), cursor: v.union(v.string(), v.null()),
      streams: v.optional(v.array(v.object({ mailbox: v.string(), status: v.string(), cursor: v.union(v.string(), v.null()) }))),
    })),
  },
  handler: (ctx, a): FolderResult => {
    const viewer = member(ctx);
    const boxes = memberMailboxes(ctx, viewer).sort();
    const want = Math.max(1, Math.min(VIEW_MAX, Math.trunc(a.limit ?? 30)));
    const rows: FolderRow[] = [];
    if (a.kind === "starred" || a.kind === "pinned") {
      const kind = a.kind;
      const accessible = new Set(boxes);
      let cursor = a.after?.cursor ?? null;
      for (let n = 0; n < 8 && rows.length < want; n++) {
        const page = ctx.db.query("bookmarks").withIndex("by_user_kind", (q) => q.eq("userId", viewer.userId).eq("kind", kind))
          .order("desc").paginate({ numItems: want - rows.length, cursor });
        for (const b of page.page) {
          if (b.userId === viewer.userId && b.kind === kind && accessible.has(b.mailbox)) {
            rows.push({ id: b.threadId, threadId: b.threadId, mailbox: b.mailbox, subject: b.subject, at: b.at });
          }
        }
        if (page.isDone) return { rows, more: false };
        cursor = page.continueCursor;
      }
      return { rows, more: true, after: { mailbox: "", cursor } };
    }
    if (a.kind === "scheduled") {
      // Includes sends created before this view existed. Scan bounded windows of the component's project index.
      let index = a.after ? boxes.indexOf(a.after.mailbox) : 0;
      if (index < 0) throw new EmberError("NotFound", "mailbox not found");
      let cursor = a.after?.cursor ?? null;
      for (let n = 0; n < 6 && rows.length < want && index < boxes.length; n++) {
        const mailbox = boxes[index]!;
        const project = "mailbox:" + mailbox;
        const page = ctx.runQuery(email.list, { project, paginationOpts: { numItems: Math.min(50, want - rows.length), cursor } });
        for (const e of page.page) {
          if (e.project !== project || !e.threadId || e.status !== "scheduled" || !e.sendAt) continue;
          rows.push({ id: e._id, threadId: e.threadId, mailbox, subject: e.subject, at: e.sendAt });
        }
        if (page.isDone) { index++; cursor = null; }
        else cursor = page.continueCursor;
      }
      const mailbox = boxes[index];
      return { rows: rows.sort((x, y) => x.at - y.at), more: !!mailbox, ...(mailbox ? { after: { mailbox, cursor } } : {}) };
    }
    // Merge the independently indexed ranges. Only advance past rows actually shown. A cursor can narrow
    // the caller's current set of ranges, never select another mailbox or change the folder's filters.
    const kind = a.kind;
    const pageSize = Math.min(100, want);
    const key = (mailbox: string, status: string) => JSON.stringify([mailbox, status]);
    const positions = a.after?.streams && new Map(a.after.streams.map((s) => [key(s.mailbox,s.status), s.cursor]));
    function read({ mailbox, status, cursor }: FolderStream, count: number) {
      if (kind === "sent") {
        const result = ctx.runQuery(email.sent, { mailbox, limit: count, ...(cursor ? { before: cursor } : {}) });
        return {
          items: result.page.map((t) => ({ id: t._id, threadId: t._id, mailbox, subject: t.subject, at: t.lastSentAt })),
          next: result.next,
        };
      }
      const result: ThreadPage = ctx.runQuery(email.threads, {
        mailbox, status, ...(kind === "unassigned" ? { assignee: null } : {}),
        paginationOpts: { numItems: count, cursor },
      });
      return {
        items: result.page.map((t) => ({ id: t._id, threadId: t._id, mailbox, subject: t.subject, at: t.lastMessageAt })),
        next: result.isDone ? null : result.continueCursor,
      };
    }
    const sources = [];
    for (const mailbox of boxes) {
      if (kind === "unassigned" && ownerOf(ctx.db, mailbox) !== null) continue;
      for (const status of kind === "unassigned" ? ACTIVE : [kind]) {
        const id = key(mailbox,status);
        if (positions && !positions.has(id)) continue;
        const stream = { mailbox, status, cursor: positions?.get(id) ?? null };
        const result = read(stream, pageSize);
        sources.push({ stream, ...result, used: 0 });
      }
    }
    const merged = sources.flatMap((source) => source.items.map((item) => ({ item, source })));
    // A stable sort keeps equal timestamps in component order inside each stream.
    for (const { item, source } of merged.sort((x,y) => y.item.at - x.item.at).slice(0,pageSize)) {
      source.used++;
      rows.push(item);
    }
    const streams: FolderStream[] = [];
    for (const { stream, items, next, used } of sources) {
      if (used === items.length) {
        if (next) streams.push({ ...stream, cursor: next });
      } else if (!used) streams.push(stream);
      else {
        const partial = read(stream, used);
        if (partial.next) streams.push({ ...stream, cursor: partial.next });
      }
    }
    return { rows, more: streams.length > 0, ...(streams.length ? { after: { mailbox: "", cursor: null, streams } } : {}) };
  },
});
