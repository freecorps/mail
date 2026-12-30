// Typed references to the mail service's inbox API (apps/api/ember/inbox.ts), the same functions the mobile app
// calls (apps/mobile/src/api.ts). Hand-written so the app type-checks without codegen against apps/api.
import { makeFunctionReference } from "@freecorps/ember-client";

import type { Address, PageOpts, ThreadsArgs, ContactData, FolderArgs, FolderResult } from "@freecorps/mail-core";
export type { Address, PageOpts, ThreadsArgs } from "@freecorps/mail-core";
import type {
  ThreadStatus,
  Thread,
  Message,
  SenderAction,
  SenderRule,
  NotSpamResult,
  SenderInfo,
  Mailbox,
  Me,
  Page,
  SearchHit,
  ThreadDetail,
  Member,
  SentThread,
  SentArgs,
  ViewArgs,
  ViewPage,
  ViewCounts,
} from "@freecorps/mail-core/inbox";
export {
  SENDER_ACTIONS,
  VIEWS,
  type ThreadStatus,
  type Direction,
  type Attachment,
  type Thread,
  type Message,
  type SenderAction,
  type SenderRule,
  type NotSpamResult,
  type SenderInfo,
  type Mailbox,
  type Me,
  type Page,
  type SearchHit,
  type ThreadDetail,
  type Member,
  type SentThread,
  type SentArgs,
  type View,
  type ViewArgs,
  type ViewPage,
  type ViewCount,
  type ViewCounts,
} from "@freecorps/mail-core/inbox";

/** Tag colors (`TAG_COLORS` of `@freecorps/ember-email/schema`). */
export const TAG_COLORS = ["gray", "red", "orange", "yellow", "green", "teal", "blue", "indigo", "purple", "pink"] as const;
export type TagColor = (typeof TAG_COLORS)[number];

/** A mailbox's tag (`inbox:tags`): per mailbox, in its order. */
export interface TagDoc {
  _id: string;
  _creationTime: number;
  mailbox: string;
  name: string;
  nameKey: string;
  color: string;
  order: number;
  createdAt: number;
}

/** Who did something on the timeline: a member, a name with no member (`userId: null`), or null (the system). */
export type Actor = { userId: string | null; name: string } | null;

type Entry<K extends string, D> = {
  _id: string;
  _creationTime: number;
  threadId: string;
  mailbox: string;
  kind: K;
  at: number;
  author?: string;
  data: D;
  actor: Actor;
};
/** One entry of a thread's timeline (`inbox:activity`), oldest first. */
export type ActivityEntry =
  | Entry<"status", { from: ThreadStatus; to: ThreadStatus; messageId?: string }>
  | Entry<"assigned", { from: string | null; fromName?: string; to: string | null; toName?: string }>
  | Entry<"tag_added" | "tag_removed", { tag: string; name: string; color: string }>
  | Entry<"delivery", { emailId: string; status: string; previous: string; messageId?: string; recipient?: string }>
  | Entry<"snoozed", { until: number; previous?: number }>
  | Entry<"unsnoozed", { reason: "time" | "inbound" | "manual"; until: number }>
  | Entry<"scheduled", { emailId: string; messageId: string; sendAt: number }>
  | Entry<"scheduled_canceled", { emailId: string; messageId?: string }>;
export type ActivityKind = ActivityEntry["kind"];

/** A send waiting for its `sendAt` (`inbox:scheduled`), soonest first. */
export interface ScheduledEmail {
  emailId: string;
  sendAt: number;
  subject: string;
  to: string[];
  cc?: string[];
  messageId?: string;
  author?: string;
  snippet?: string;
}

export type PresenceState = "viewing" | "replying";
/** Someone else on the thread now (`inbox:presence`), oldest first. */
export interface PresenceRow {
  userId: string;
  name: string;
  state: PresenceState;
  since: number;
}

/** What a send takes on top of the composer's: when it goes (`sendAt`, ms, ≤ 366 days) and its blind copies. */
export type SendExtras = { replaceEmailId?: string; requestId?: string; sendAt?: number; bcc?: string[] };

// ---------------------------------------------------------------------------------------------- composer (#38)

/** A file the member uploaded (`inbox:generateUploadUrl`), sent with a reply, a new conversation or a forward. */
/** A file of a send or draft. `size`: its bytes when known (a draft's files carry the server's; the server ignores a client's). */
export type AttachmentArg = { file: string; filename: string; contentType: string; size?: number };
/** What every send takes from the composer: the HTML body (sanitized by Ember; `text` stays the text/plain part), the
 * signature (default on), and the draft the send consumes. */
export type ComposerArgs = { bodyHtml?: string; signature?: boolean; draftId?: string; attachments?: AttachmentArg[] };

export interface SignatureDoc {
  _id: string;
  _creationTime: number;
  userId: string;
  /** Absent: the member's default for every mailbox. */
  mailbox?: string;
  text: string;
  html?: string;
  updatedAt: number;
}
/** The signature a send from `mailbox` would use: the mailbox's own, else the default (`from: null`). */
export type EffectiveSignature = { text: string; html: string | null; from: string | null } | null;

export type DraftKind = "reply" | "note" | "compose" | "forward";
export interface DraftDoc {
  _id: string;
  _creationTime: number;
  userId: string;
  kind: DraftKind;
  threadId?: string;
  messageId?: string;
  mailbox: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  text: string;
  bodyHtml?: string;
  attachments: AttachmentArg[];
  updatedAt: number;
}
export type SaveDraftArgs = {
  id?: string;
  kind: DraftKind;
  threadId?: string;
  messageId?: string;
  mailbox?: string;
  to?: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  text: string;
  bodyHtml?: string;
  attachments?: AttachmentArg[];
};

export interface SavedReply {
  _id: string;
  _creationTime: number;
  mailbox: string;
  title: string;
  text: string;
  bodyHtml?: string;
  createdBy: string;
  updatedAt: number;
}

type SendResult = { emailId: string; messageId: string; status: string };
type CancelResult = { ok: true; status: "canceled"; messageId?: string; threadDeleted?: boolean } | { ok: false; status: string };
type NewThreadResult = SendResult & { threadId: string; number: number };

// ---------------------------------------------------------------------------------------------- admin (console:*)

export interface ServerInfo {
  project: string | null;
  env: string | null;
  /** The Ember release the Worker runs (EMBER_RUNTIME_VERSION, set by `ember deploy`). */
  ember: string | null;
  worker: { id: string; tag: string | null; deployedAt: string | null } | null;
  /** The Worker holds a Cloudflare token: domains can be added and re-checked from here. */
  manageDomains: boolean;
  files: boolean;
}

export interface Overview {
  domains: number;
  domainsVerified: number;
  mailboxes: number;
  personalMailboxes: number;
  threads: number;
  unread: number;
  keys: number;
  members: number;
  requests: number;
}

export interface DnsRecord {
  type: string;
  name: string;
  value: string;
  priority?: number;
  ttl?: number;
  purpose: string;
}

export interface DomainRow {
  id: string;
  name: string;
  status: string;
  sending: boolean;
  receiving: boolean;
  routingStatus: string | null;
  records: DnsRecord[];
  notes: string[];
  rules: number;
  events: boolean;
  catchAll: boolean;
  createdAt: number;
  checkedAt: number | null;
}

export type Permission = "full_access" | "sending_access" | "inbox" | "ephemeral";

export interface KeyRow {
  id: string;
  name: string;
  prefix: string;
  permission: Permission;
  project: string;
  domain: string | null;
  createdAt: number;
}

export interface Retention {
  closedDays?: number;
  spamDays?: number;
}

export interface MailboxRow {
  name: string;
  address: string;
  displayName: string | null;
  owner: string | null;
  ownerName: string | null;
  catchAll: boolean;
  autoReply: { subject: string; text: string } | null;
  retention: Retention | null;
  granted: Array<{ userId: string; name: string | null }>;
  /** Null for a personal mailbox (its counts are its owner's business). */
  counts: { unread: number; threads: number } | null;
}

export interface MemberRow {
  userId: string;
  name: string | null;
  mailboxes: string[];
  admin: boolean;
  personalMailbox: string | null;
}

export interface AccessRequest {
  userId: string;
  email: string | null;
  name: string | null;
  requestedAt: number;
}

export interface EmailRow {
  id: string;
  createdAt: number;
  from: Address;
  to: string[];
  cc: string[];
  subject: string;
  status: string;
  sentAt: number | null;
  error: { code: string; message: string } | null;
  tags: Record<string, string>;
  threadId: string | null;
}

export interface EmailEvent {
  type: string;
  recipient: string | null;
  at: number;
  reason: string | null;
  bounceType: string | null;
}

export interface SuppressionRow {
  email: string;
  reason: string;
  at: number;
}

export const WEBHOOK_EVENTS = [
  "email.received",
  "email.delivered",
  "email.delivery_delayed",
  "email.bounced",
  "email.complained",
  "email.failed",
] as const;
export type WebhookEventType = (typeof WEBHOOK_EVENTS)[number];

export interface WebhookRow {
  id: string;
  endpoint: string;
  events: WebhookEventType[];
  project: string | null;
  mailboxes: string[];
  description: string | null;
  enabled: boolean;
  created_at: string;
  failures: number;
  last_success_at: string | null;
  last_failure_at: string | null;
}

export interface WebhookDelivery {
  id: string;
  type: string;
  status: "pending" | "succeeded" | "failed";
  attempts: number;
  created_at: string;
  next_attempt_at: string | null;
  last_attempt_at: string | null;
  last_status: number | null;
  last_error: string | null;
  duration_ms: number | null;
}

type WebhookFields = {
  endpoint: string;
  events: WebhookEventType[];
  project?: string | null;
  mailboxes?: string[] | null;
  description?: string | null;
};

type Paged<T> = { page: T[]; isDone: boolean; continueCursor: string };
type ProjectPage = { project: string; paginationOpts: PageOpts };

const q = makeFunctionReference;
export const api = {
  inbox: {
    me: q<"query", Record<string, never>, Me | null>("inbox:me"),
    setDisplayName: q<"mutation", { name: string }, null>("inbox:setDisplayName"),
    notifications: q<"query", Record<string, never>, { muted: string[]; preview: boolean }>("inbox:notifications"),
    setNotifications: q<"mutation", { mailbox?: string; enabled?: boolean; preview?: boolean }, { muted: string[]; preview: boolean }>(
      "inbox:setNotifications",
    ),
    requestAccess: q<"mutation", Record<string, never>, null>("inbox:requestAccess"),
    mailboxes: q<"query", Record<string, never>, Mailbox[]>("inbox:mailboxes"),
    threads: q<"query", ThreadsArgs, Page<Thread>>("inbox:threads"),
    sent: q<"query", SentArgs, { page: SentThread[]; isDone: boolean }>("inbox:sent"),
    view: q<"query", ViewArgs, ViewPage>("inbox:view"),
    views: q<"query", Record<string, never>, ViewCounts>("inbox:views"),
    thread: q<"query", { threadId: string }, ThreadDetail>("inbox:thread"),
    searchPage: q<"query", import("@freecorps/mail-core").SearchPageArgs, import("@freecorps/mail-core").SearchPage<SearchHit>>(
      "inbox:searchPage",
    ),
    search: q<"query", { query: string; mailbox?: string }, SearchHit[]>("inbox:search"),
    folder: q<"query", FolderArgs, FolderResult>("inbox:folder"),
    contacts: q<"query", Record<string, never>, ContactData>("inbox:contacts"),
    recent: q<"query", { threads?: number }, { threads: Thread[]; messages: Message[] }>("inbox:recent"),
    members: q<"query", { mailbox: string }, Member[]>("inbox:members"),
    setMark: q<"mutation", import("@freecorps/mail-core").MarkArgs, null>("inbox:setMark"),
    original: q<"query", { threadId: string; messageId: string }, string | null>("inbox:original"),
    attachments: q<"query", { threadId: string }, Record<string, string | null>>("inbox:attachments"),
    reply: q<"mutation", { threadId: string; text: string; cc?: string[]; quoteHeader?: string } & ComposerArgs & SendExtras, SendResult>(
      "inbox:reply",
    ),
    forward: q<
      "mutation",
      { threadId: string; messageId: string; to: string[]; cc?: string[]; subject: string; text: string } & ComposerArgs & SendExtras,
      NewThreadResult
    >("inbox:forward"),
    note: q<"mutation", { threadId: string; text: string; draftId?: string }, string>("inbox:note"),
    bulkMarkRead: q<"mutation", { threadIds: string[]; read: boolean }, number>("inbox:bulkMarkRead"),
    bulkSetStatus: q<"mutation", { threadIds: string[]; status: ThreadStatus }, number>("inbox:bulkSetStatus"),
    bulkAssign: q<"mutation", { threadIds: string[]; userId: string | null }, number>("inbox:bulkAssign"),
    bulkTag: q<"mutation", { threadIds: string[]; tag: string; add: boolean }, number>("inbox:bulkTag"),
    bulkSnooze: q<"mutation", { threadIds: string[]; until: number | null }, number>("inbox:bulkSnooze"),
    bulkDelete: q<"mutation", { threadIds: string[] }, number>("inbox:bulkDelete"),
    markRead: q<"mutation", { threadId: string }, boolean>("inbox:markRead"),
    markUnread: q<"mutation", { threadId: string }, boolean>("inbox:markUnread"),
    setStatus: q<"mutation", { threadId: string; status: ThreadStatus }, ThreadStatus>("inbox:setStatus"),
    deleteThread: q<"mutation", { threadId: string }, { deleted: boolean; canceled?: number }>("inbox:deleteThread"),
    reportSpam: q<
      "mutation",
      { threadId: string; block?: "address" | "domain"; action?: "spam" | "reject" },
      { status: "spam"; rule: SenderRule | null }
    >("inbox:reportSpam"),
    notSpam: q<"mutation", { threadId: string; unblock?: boolean }, NotSpamResult>("inbox:notSpam"),
    sender: q<"query", { threadId: string }, SenderInfo>("inbox:sender"),
    senderRules: q<"query", { mailbox?: string }, { rules: SenderRule[]; global: SenderRule[]; canEditGlobal: boolean }>(
      "inbox:senderRules",
    ),
    setSenderRule: q<"mutation", { mailbox: string | null; pattern: string; action: SenderAction; note?: string | null }, SenderRule>(
      "inbox:setSenderRule",
    ),
    removeSenderRule: q<"mutation", { mailbox: string | null; pattern: string }, boolean>("inbox:removeSenderRule"),
    assign: q<"mutation", { threadId: string; userId: string | null }, string | null>("inbox:assign"),
    compose: q<
      "mutation",
      { mailbox: string; to: string[]; cc?: string[]; subject: string; text: string } & ComposerArgs & SendExtras,
      NewThreadResult
    >("inbox:compose"),
    tags: q<"query", { mailbox?: string }, TagDoc[]>("inbox:tags"),
    createTag: q<"mutation", { mailbox: string; name: string; color?: string; order?: number }, string>("inbox:createTag"),
    updateTag: q<"mutation", { tagId: string; name?: string; color?: string; order?: number }, string>("inbox:updateTag"),
    deleteTag: q<"mutation", { tagId: string }, { deleted: boolean }>("inbox:deleteTag"),
    setTags: q<"mutation", { threadId: string; tags: string[] }, string[]>("inbox:setTags"),
    addTag: q<"mutation", { threadId: string; tag: string }, string[]>("inbox:addTag"),
    removeTag: q<"mutation", { threadId: string; tag: string }, string[]>("inbox:removeTag"),
    activity: q<"query", { threadId: string; limit?: number }, ActivityEntry[]>("inbox:activity"),
    snooze: q<"mutation", { threadId: string; until: number | null }, number | null>("inbox:snooze"),
    unsnooze: q<"mutation", { threadId: string }, null>("inbox:unsnooze"),
    scheduled: q<"query", { threadId: string }, ScheduledEmail[]>("inbox:scheduled"),
    cancelScheduled: q<"mutation", { emailId: string }, CancelResult>("inbox:cancelScheduled"),
    setPresence: q<"mutation", { threadId: string; state: PresenceState | null }, null>("inbox:setPresence"),
    presence: q<"query", { threadId: string }, PresenceRow[]>("inbox:presence"),
    generateUploadUrl: q<"mutation", { contentType?: string; size: number; sha256?: string; multipart?: boolean }, unknown>(
      "inbox:generateUploadUrl",
    ),
    signatures: q<"query", Record<string, never>, SignatureDoc[]>("inbox:signatures"),
    signature: q<"query", { mailbox: string }, EffectiveSignature>("inbox:signature"),
    setSignature: q<"mutation", { mailbox?: string | null; text: string; html?: string }, string>("inbox:setSignature"),
    deleteSignature: q<"mutation", { mailbox?: string | null }, boolean>("inbox:deleteSignature"),
    drafts: q<"query", { threadId?: string }, DraftDoc[]>("inbox:drafts"),
    saveDraft: q<"mutation", SaveDraftArgs, { id: string; updatedAt: number }>("inbox:saveDraft"),
    deleteDraft: q<"mutation", { id: string }, boolean>("inbox:deleteDraft"),
    savedReplies: q<"query", { mailbox: string }, SavedReply[]>("inbox:savedReplies"),
    saveSavedReply: q<
      "mutation",
      { id?: string; mailbox: string; title: string; text: string; bodyHtml?: string },
      { id: string; updatedAt: number }
    >("inbox:saveSavedReply"),
    deleteSavedReply: q<"mutation", { id: string }, true>("inbox:deleteSavedReply"),
    registerDevice: q<
      "mutation",
      { token: string; provider?: string; platform?: string; deviceName?: string; environment?: string; publicKey?: string },
      string
    >("inbox:registerDevice"),
    unregisterDevice: q<"mutation", { token: string }, boolean>("inbox:unregisterDevice"),
  },
  console: {
    auditLog: q<
      "query",
      { cursor: string | null },
      {
        page: Array<{
          _id: string;
          at: number;
          actor: string;
          op: "insert" | "update" | "delete" | "log";
          table: string;
          docId: string;
          fields: string[];
        }>;
        next: string | null;
      }
    >("console:auditLog"),
    server: q<"action", Record<string, never>, ServerInfo>("console:server"),
    overview: q<"query", Record<string, never>, Overview>("console:overview"),
    domains: q<"query", Record<string, never>, DomainRow[]>("console:domains"),
    syncDomain: q<
      "action",
      { name: string; sending?: boolean; receiving?: boolean; enableRouting?: boolean },
      { name: string; status: string; notes: string[] }
    >("console:syncDomain"),
    keys: q<"query", Record<string, never>, KeyRow[]>("console:keys"),
    createKey: q<
      "action",
      { name: string; permission: Permission; project: string; domain?: string },
      { id: string; token: string; prefix: string }
    >("console:createKey"),
    revokeKey: q<"mutation", { id: string }, boolean>("console:revokeKey"),
    mailboxes: q<"query", Record<string, never>, MailboxRow[]>("console:mailboxes"),
    saveMailbox: q<
      "mutation",
      {
        name: string;
        address: string;
        displayName?: string | null;
        autoReply?: { subject: string; text: string } | null;
        retention?: Retention | null;
      },
      string
    >("console:saveMailbox"),
    members: q<"query", Record<string, never>, { me: string; members: MemberRow[]; requests: AccessRequest[] }>("console:members"),
    saveMember: q<
      "mutation",
      { userId: string; name?: string | null; mailboxes?: string[]; admin?: boolean; personalAddress?: string },
      string
    >("console:saveMember"),
    removeMember: q<"mutation", { userId: string }, boolean>("console:removeMember"),
    dismissRequest: q<"mutation", { userId: string }, boolean>("console:dismissRequest"),
    projects: q<"query", Record<string, never>, string[]>("console:projects"),
    emails: q<"query", ProjectPage, Paged<EmailRow>>("console:emails"),
    emailEvents: q<"query", { id: string }, EmailEvent[]>("console:emailEvents"),
    suppressions: q<"query", ProjectPage, Paged<SuppressionRow>>("console:suppressions"),
    suppress: q<"mutation", { project: string; email: string }, string>("console:suppress"),
    unsuppress: q<"mutation", { project: string; email: string }, boolean>("console:unsuppress"),
    webhooks: q<"query", Record<string, never>, WebhookRow[]>("console:webhooks"),
    webhookDeliveries: q<"query", { id: string }, WebhookDelivery[]>("console:webhookDeliveries"),
    webhookSecret: q<"query", { id: string }, string>("console:webhookSecret"),
    createWebhook: q<"action", WebhookFields, { id: string; secret: string }>("console:createWebhook"),
    updateWebhook: q<"mutation", { id: string; enabled?: boolean } & Partial<WebhookFields>, WebhookRow>("console:updateWebhook"),
    deleteWebhook: q<"mutation", { id: string }, boolean>("console:deleteWebhook"),
    rotateWebhookSecret: q<"action", { id: string }, { secret: string }>("console:rotateWebhookSecret"),
    testWebhook: q<"mutation", { id: string }, string>("console:testWebhook"),
    redeliverWebhook: q<"mutation", { id: string }, boolean>("console:redeliverWebhook"),
  },
};

/** All of the email component's state lives in this shard (apps/api: `config.shard` default). */
export const SHARD = "global:main";
