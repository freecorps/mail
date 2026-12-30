export type ThreadStatus = "open" | "waiting" | "closed" | "spam";
export type Direction = "inbound" | "outbound" | "note";

import type { Address, Mark } from "./index";

export interface Attachment {
  filename: string;
  contentType: string;
  /** Storage id (`_storage_…`): `inbox:attachments` maps it to a signed download URL. */
  file: string;
  size?: number;
  contentId?: string;
  inline?: boolean;
  /** Too large for the email: it went as a download link in the body. */
  link?: boolean;
}

/** `email$threads` document. */
export interface Thread {
  _id: string;
  _creationTime: number;
  mailbox: string;
  number: number;
  subject: string;
  subjectKey: string;
  contact: string;
  contactName?: string;
  status: ThreadStatus;
  token: string;
  messageCount: number;
  unreadCount: number;
  lastMessageAt: number;
  lastInboundAt?: number;
  snippet: string;
  assignee?: string;
  assigneeName?: string;
  /** Ember 0.7: whether any message is unread (the `unread` index). */
  hasUnread?: boolean;
  /** Ids of its mailbox's tags (`inbox:tags`), at most 20. */
  tags?: string[];
  /** Snoozed until `snoozedUntil` (ms): out of every list and count but "Adiadas" until then. */
  snoozed?: boolean;
  snoozedUntil?: number;
  /** Addresses this thread only ever blind-copied. */
  blind?: string[];
}

/** `email$messages` document. */
export interface Message {
  _id: string;
  _creationTime: number;
  threadId: string;
  mailbox: string;
  direction: Direction;
  messageIdHeader?: string;
  inReplyTo?: string;
  references: string[];
  from: Address;
  fromEmail: string;
  to: Address[];
  cc: Address[];
  /** Outbound only: blind copies (kept for the mailbox, never a header). */
  bcc?: Address[];
  subject: string;
  text: string;
  html?: string;
  snippet: string;
  searchText: string;
  truncated?: boolean;
  raw?: string;
  attachments: Attachment[];
  droppedAttachments?: number;
  auth?: { spf: string; dkim: string; dmarc: string };
  autoSubmitted: boolean;
  emailId?: string;
  author?: string;
  /** A pending scheduled send (`sendAt`): when it goes. Cleared once it is on its way. */
  scheduledFor?: number;
  /** A pending scheduled send (`inbox:thread`): whether it carries a signature. */
  signed?: boolean;
  /** An outbound message whose email never went out (canceled or suppressed before its time). */
  unsent?: true;
  at: number;
  /** Outbound only: the status of the email it sent (`inbox:thread`), and why it was not delivered. */
  delivery?: { status: string; reason: string | null };
  /** Inbound filed as spam by a filter: a sender rule (its pattern then), or too many messages in an hour. */
  /** Why it was filed as spam: a sender rule, the per-hour limit, or the content filter (`category`, `signals`). */
  spam?: {
    reason: "rule" | "rate" | "filter";
    rule?: string;
    pattern?: string;
    action?: SenderAction;
    category?: "phishing" | "malware" | "spam";
    score?: number;
    signals?: string[];
  };
}

/** What a sender rule does: file in Spam, refuse at SMTP (nothing kept), or keep out of Spam. */
export type SenderAction = "spam" | "reject" | "allow";
export const SENDER_ACTIONS: SenderAction[] = ["spam", "reject", "allow"];

/** A sender rule (`inbox:senderRules`): on an address or a domain (its subdomains too). `mailbox` null: every mailbox. */
export interface SenderRule {
  _id: string;
  mailbox: string | null;
  pattern: string;
  kind: "address" | "domain";
  action: SenderAction;
  note?: string;
  author?: string;
  createdAt: number;
  updatedAt: number;
  hits: number;
  lastHitAt?: number;
}

/** `inbox:notSpam`: the rules it removed (`unblock`), to set again on Desfazer. */
export interface NotSpamResult {
  status: ThreadStatus;
  removed: number;
  rules: Array<{ mailbox: string | null; pattern: string; action: SenderAction; note?: string }>;
}

/** A conversation's sender and the rules that apply to them in its mailbox (`inbox:sender`), most specific first. */
export interface SenderInfo {
  email: string;
  name: string | null;
  domain: string;
  /** Whether a conversation offers blocking the whole domain (not free mail, not ours). */
  domainBlockable: boolean;
  canEditGlobal: boolean;
  effective: SenderRule | null;
  rules: SenderRule[];
}

export interface Mailbox {
  name: string;
  address: string;
  displayName: string | null;
  /** The signed-in person's own mailbox (`heitor@`): no one else sees it, so no assignment or internal notes. */
  personal?: boolean;
  unread: number;
  threads: number;
  /** Snoozed threads (out of `threads` and `unread` until they wake). */
  snoozed?: number;
}

export type Me =
  | { userId: string; member: true; name: string | null; admin: boolean; mailboxes: string[] }
  | { userId: string; member: false; name: null; admin: false; mailboxes: string[] };

export interface Page<T> {
  page: T[];
  isDone: boolean;
  continueCursor: string | null;
}

export interface SearchHit {
  messageId: string;
  threadId: string;
  mailbox: string;
  direction: Direction;
  subject: string;
  from: Address;
  snippet: string;
  at: number;
  /** The thread's state (Ember 0.7.1): a hit can be acted on (archive or reopen, read or unread) as a list row. */
  status?: ThreadStatus;
  unreadCount?: number;
  assignee?: string;
  assigneeName?: string;
  snoozedUntil?: number;
  /** The thread's tags (Ember 0.7.2): the tag menu and chips of a search row. */
  tags?: string[];
}

export interface ThreadDetail {
  marks?: Mark[];
  thread: Thread;
  messages: Message[];
}

export interface Member {
  userId: string;
  name: string;
}

/** A thread of the mailbox's Sent view: `lastSentAt`, when the mailbox last wrote in it. */
export type SentThread = Thread & { lastSentAt: number };
export type SentArgs = { mailbox: string; limit?: number };

/** Lists across every mailbox the member sees (`inbox:view`), the home screen's views. `snoozed`: "Adiadas". */
export const VIEWS = ["all", "assigned", "unread", "waiting", "snoozed"] as const;
export type View = (typeof VIEWS)[number];
/** `tag`: only that tag's threads (in its mailbox). */
export type ViewArgs = { view: View; status?: ThreadStatus; tag?: string; limit?: number };
/** `partial`: some mailbox had more open/waiting threads than `assigned`/`unread` scan, so older matches may be missing. */
export type ViewPage = { page: Thread[]; isDone: boolean; partial: boolean };
/** A view's count (`inbox:views`); `capped` when a mailbox had more threads than the server counts. */
export type ViewCount = { threads: number; unread: number; capped: boolean };
/** `inbox:views`: one count per view, and per tag (its threads that are not snoozed; absent before Ember 0.7). */
export type ViewCounts = Record<View, ViewCount> & { tags?: Record<string, ViewCount> };
