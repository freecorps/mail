// Typed references to the mail service's inbox API (apps/api/ember/inbox.ts). Hand-written so the app type-checks
// without running codegen against apps/api; the shapes are the email component's documents (packages/email).
import { makeFunctionReference } from "@freecorps/ember-react-native";
import type { AttachmentArg } from "./lib/uploads";

import type { ThreadsArgs, ContactData, FolderArgs, FolderResult } from "@freecorps/mail-core";
export type { Address, PageOpts, ThreadsArgs } from "@freecorps/mail-core";
import type { ThreadStatus, Thread, Message, SenderAction, SenderRule, NotSpamResult, SenderInfo, Mailbox, Me, Page, SearchHit, ThreadDetail, Member, SentThread, SentArgs, ViewArgs, ViewPage, ViewCounts } from "@freecorps/mail-core/inbox";
export { SENDER_ACTIONS, VIEWS as INBOX_VIEWS, type ThreadStatus, type Direction, type Attachment, type Thread, type Message, type SenderAction, type SenderRule, type NotSpamResult, type SenderInfo, type Mailbox, type Me, type Page, type SearchHit, type ThreadDetail, type Member, type SentThread, type SentArgs, type View as InboxView, type ViewArgs, type ViewPage, type ViewCount, type ViewCounts } from "@freecorps/mail-core/inbox";

/** Tag colors (`TAG_COLORS` of `@freecorps/ember-email/schema`). */
export const TAG_COLORS = ["gray", "red", "orange", "yellow", "green", "teal", "blue", "indigo", "purple", "pink"] as const;
export type TagColor = (typeof TAG_COLORS)[number];

/** `email$tags` document: one tag of a mailbox, in the mailbox's `order`. */
export interface Tag {
  _id: string;
  _creationTime: number;
  mailbox: string;
  name: string;
  nameKey: string;
  color: string;
  order: number;
  createdAt: number;
}

export type ActivityKind = "status" | "assigned" | "tag_added" | "tag_removed" | "delivery" | "snoozed" | "unsnoozed" | "scheduled" | "scheduled_canceled";
/** Who did it: a member, a name with no member (`userId: null`), or null (the system). */
export type Actor = { userId: string | null; name: string } | null;
/** One entry of a thread's timeline (`inbox:activity`, oldest first). Messages and notes are not in it. */
export interface ActivityEntry {
  _id: string;
  _creationTime: number;
  threadId: string;
  mailbox: string;
  kind: ActivityKind;
  at: number;
  author?: string;
  data?: Record<string, any>;
  actor: Actor;
}

/** A send waiting for its `sendAt` (`inbox:scheduled`, soonest first). */
export interface ScheduledSend {
  emailId: string;
  sendAt: number;
  subject: string;
  to: string[] | string;
  cc?: string[];
  messageId?: string;
  author?: string;
  snippet?: string;
}

export type PresenceState = "viewing" | "replying";
/** Someone else on the thread now (`inbox:presence`; never the member themselves). */
export interface Presence {
  userId: string;
  name: string;
  state: PresenceState;
  since: number;
}

/** What every send takes from the composer (apps/api `composerArgs`). */
export type ComposerArgs = {
  /** Composer HTML; `text` stays the plain part. Optional on formatted messages. */
  bodyHtml?: string;
  /** false: no signature on this message (default: the member's effective signature for the mailbox). */
  signature?: boolean;
  /** The member's draft of this message, deleted with the send. */
  draftId?: string;
  /** This send's id (`newRequestId`): every retry of it carries the same one, so the server sends it once. */
  requestId?: string;
  /** Send at this time (ms, at most 366 days ahead) instead of now. Up to 6 days ahead for downloaded links. */
  sendAt?: number;
  replaceEmailId?: string;
  /** Blind copies (at most 50): in the envelope only. */
  bcc?: string[];
};

export type DraftKind = "reply" | "note" | "compose" | "forward";
/** `drafts` document (private to the member; synced across their devices). */
export interface Draft {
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

/** `signatures` document: the member's default (no `mailbox`) or one mailbox's. */
export interface Signature {
  _id: string;
  _creationTime: number;
  userId: string;
  mailbox?: string;
  text: string;
  html?: string;
  updatedAt: number;
}

/** `savedReplies` document (per mailbox; `{nome}`-style variables filled by the client). */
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

/** The member's push preferences (`inbox:notifications`): mailboxes turned off, and whether pushes show the subject. */
export interface NotificationPrefs {
  muted: string[];
  preview: boolean;
}
export type SetNotificationsArgs = { mailbox?: string; enabled?: boolean; preview?: boolean };


const q = makeFunctionReference;
export type AccessRequest = { id: string; userId: string; name: string | null; email: string | null };
export const api = {
  console: {
    pendingAccess: q<"query", Record<string, never>, AccessRequest[]>("console:pendingAccess"),
    decideAccess: q<"mutation", { id: string; email: string | null; mailboxes: string[] | null }, boolean>("console:decideAccess"),
  },
  inbox: {
    me: q<"query", Record<string, never>, Me | null>("inbox:me"),
    requestAccess: q<"mutation", Record<string, never>, null>("inbox:requestAccess"),
    mailboxes: q<"query", Record<string, never>, Mailbox[]>("inbox:mailboxes"),
    threads: q<"query", ThreadsArgs, Page<Thread>>("inbox:threads"),
    sent: q<"query", SentArgs, { page: SentThread[]; isDone: boolean }>("inbox:sent"),
    view: q<"query", ViewArgs, ViewPage>("inbox:view"),
    views: q<"query", Record<string, never>, ViewCounts>("inbox:views"),
    thread: q<"query", { threadId: string }, ThreadDetail>("inbox:thread"),
    searchPage: q<"query", import("@freecorps/mail-core").SearchPageArgs, import("@freecorps/mail-core").SearchPage<SearchHit>>("inbox:searchPage"),
    search: q<"query", { query: string; mailbox?: string }, SearchHit[]>("inbox:search"),
    folder: q<"query", FolderArgs, FolderResult>("inbox:folder"),
    contacts: q<"query", Record<string, never>, ContactData>("inbox:contacts"),
    recent: q<"query", { threads?: number }, { threads: Thread[]; messages: Message[] }>("inbox:recent"),
    members: q<"query", { mailbox: string }, Member[]>("inbox:members"),
    setMark: q<"mutation", import("@freecorps/mail-core").MarkArgs, null>("inbox:setMark"),
    original: q<"query", { threadId: string; messageId: string }, string | null>("inbox:original"),
    attachments: q<"query", { threadId: string }, Record<string, string | null>>("inbox:attachments"),
    reply: q<
      "mutation",
      { threadId: string; text: string; cc?: string[]; attachments?: AttachmentArg[]; quoteHeader?: string } & ComposerArgs,
      { emailId: string; messageId: string; status: string }
    >("inbox:reply"),
    forward: q<
      "mutation",
      { threadId: string; messageId: string; to: string[]; cc?: string[]; subject: string; text: string; attachments?: AttachmentArg[] } & ComposerArgs,
      { threadId: string; emailId: string; messageId: string; status: string; number: number }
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
    assign: q<"mutation", { threadId: string; userId: string | null }, string | null>("inbox:assign"),
    /** For good (messages, notes, files): admins in a shared mailbox, the owner in a personal one. */
    deleteThread: q<"mutation", { threadId: string }, { deleted: boolean; canceled?: number }>("inbox:deleteThread"),
    /** To Spam; `block`: the sender's address or whole domain too (their next mail goes to Spam, or bounces with `reject`). */
    reportSpam: q<"mutation", { threadId: string; block?: "address" | "domain"; action?: "spam" | "reject" }, { status: "spam"; rule: SenderRule | null }>("inbox:reportSpam"),
    /** Out of Spam (open); `unblock`: the sender's blocking rules in this mailbox go too. */
    notSpam: q<"mutation", { threadId: string; unblock?: boolean }, NotSpamResult>("inbox:notSpam"),
    sender: q<"query", { threadId: string }, SenderInfo>("inbox:sender"),
    senderRules: q<"query", { mailbox?: string }, { rules: SenderRule[]; global: SenderRule[]; canEditGlobal: boolean }>("inbox:senderRules"),
    setSenderRule: q<"mutation", { mailbox: string | null; pattern: string; action: SenderAction; note?: string | null }, SenderRule>("inbox:setSenderRule"),
    removeSenderRule: q<"mutation", { mailbox: string | null; pattern: string }, boolean>("inbox:removeSenderRule"),
    compose: q<
      "mutation",
      { mailbox: string; to: string[]; cc?: string[]; subject: string; text: string; attachments?: AttachmentArg[] } & ComposerArgs,
      { threadId: string; emailId: string; messageId: string; status: string; number: number }
    >("inbox:compose"),
    signatures: q<"query", Record<string, never>, Signature[]>("inbox:signatures"),
    signature: q<"query", { mailbox: string }, { text: string; html: string | null; from: string | null } | null>("inbox:signature"),
    setSignature: q<"mutation", { mobileEditor?: boolean; plainOnly?: boolean; mailbox?: string | null; text: string; html?: string }, string>("inbox:setSignature"),
    deleteSignature: q<"mutation", { mobileEditor?: boolean; plainOnly?: boolean; mailbox?: string | null }, boolean>("inbox:deleteSignature"),
    drafts: q<"query", { threadId?: string }, Draft[]>("inbox:drafts"),
    saveDraft: q<"mutation", SaveDraftArgs, { id: string; updatedAt: number }>("inbox:saveDraft"),
    deleteDraft: q<"mutation", { id: string }, boolean>("inbox:deleteDraft"),
    saveSavedReply: q<"mutation", { id?: string; mailbox: string; title: string; text: string }, { id: string; updatedAt: number }>("inbox:saveSavedReply"),
    deleteSavedReply: q<"mutation", { id: string }, boolean>("inbox:deleteSavedReply"),
    savedReplies: q<"query", { mailbox: string }, SavedReply[]>("inbox:savedReplies"),
    registerDevice: q<
      "mutation",
      { token: string; provider?: string; platform?: string; deviceName?: string; environment?: string; publicKey?: string },
      string
    >("inbox:registerDevice"),
    unregisterDevice: q<"mutation", { token: string }, boolean>("inbox:unregisterDevice"),
    notifications: q<"query", Record<string, never>, NotificationPrefs>("inbox:notifications"),
    setNotifications: q<"mutation", SetNotificationsArgs, NotificationPrefs>("inbox:setNotifications"),
    tags: q<"query", { mailbox?: string }, Tag[]>("inbox:tags"),
    createTag: q<"mutation", { mailbox: string; name: string; color?: string; order?: number }, string>("inbox:createTag"),
    updateTag: q<"mutation", { tagId: string; name?: string; color?: string; order?: number }, string>("inbox:updateTag"),
    deleteTag: q<"mutation", { tagId: string }, { deleted: boolean }>("inbox:deleteTag"),
    setTags: q<"mutation", { threadId: string; tags: string[] }, string[]>("inbox:setTags"),
    addTag: q<"mutation", { threadId: string; tag: string }, string[]>("inbox:addTag"),
    removeTag: q<"mutation", { threadId: string; tag: string }, string[]>("inbox:removeTag"),
    activity: q<"query", { threadId: string; limit?: number }, ActivityEntry[]>("inbox:activity"),
    snooze: q<"mutation", { threadId: string; until: number | null }, number | null>("inbox:snooze"),
    unsnooze: q<"mutation", { threadId: string }, null>("inbox:unsnooze"),
    scheduled: q<"query", { threadId: string }, ScheduledSend[]>("inbox:scheduled"),
    cancelScheduled: q<"mutation", { emailId: string }, { ok: boolean; status: string; messageId?: string; threadDeleted?: boolean }>("inbox:cancelScheduled"),
    setPresence: q<"mutation", { threadId: string; state: PresenceState | null }, null>("inbox:setPresence"),
    presence: q<"query", { threadId: string }, Presence[]>("inbox:presence"),
    generateUploadUrl: q<"mutation", { contentType?: string; size: number; sha256?: string; multipart?: boolean }, unknown>("inbox:generateUploadUrl"),
  },
};

/** All of the email component's state lives in this shard (apps/api: `config.shard` default). */
export const SHARD = "global:main";
