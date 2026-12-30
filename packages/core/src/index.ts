export interface Address { email: string; name?: string }
export type PageOpts = { numItems: number; cursor: string | null };
export type ThreadsArgs = { mailbox: string; status?: string; assignee?: string | null; unread?: boolean; tag?: string; snoozed?: boolean; paginationOpts?: PageOpts };
export type ContactData = {
  threads: { contact: string; contactName?: string; lastMessageAt: number }[];
  messages: { from: Address; to: Address[]; cc: Address[]; at: number }[];
};

/** Conversations per bulk mutation: each is one transaction, and it reads the messages of every one of them. */
export const BULK_STEP = 50;
/** A bulk mutation over any selection, in steps of BULK_STEP sent together. Each step is all or nothing by itself. */
export const inSteps = async (threadIds: readonly string[], run: (threadIds: string[]) => Promise<number>): Promise<number> => {
  const steps: Promise<number>[] = [];
  for (let i = 0; i < threadIds.length; i += BULK_STEP) steps.push(run(threadIds.slice(i, i + BULK_STEP)));
  return (await Promise.all(steps)).reduce((a, b) => a + b, 0);
};

export const TONIGHT = 19;
export const ATTACH_LIMIT = 10 * 1024 * 1024;
export const LINK_TTL_S = 7 * 86_400;
export const LINK_SEND_AHEAD_MS = (LINK_TTL_S - 86_400) * 1000;

export type Mark = "starred" | "pinned";
export type MarkArgs = { threadId: string; kind: Mark; enabled: boolean };
export const FOLDERS = ["starred", "pinned", "drafts", "scheduled", "unassigned", "sent", "spam"] as const;
export type MailFolder = (typeof FOLDERS)[number];
export type FolderStream = { mailbox: string; status: string; cursor: string | null };
export type FolderCursor = { mailbox: string; cursor: string | null; streams?: FolderStream[] };
export type FolderArgs = { kind: Exclude<MailFolder, "drafts">; limit?: number; after?: FolderCursor };
export type FolderRow = { id: string; threadId: string; mailbox: string; subject: string; at: number };
export type FolderResult = { rows: FolderRow[]; more: boolean; after?: FolderCursor };

export interface FolderDraft {
  _id: string;
  mailbox: string;
  subject: string;
  to: string[];
  text: string;
  updatedAt: number;
}

export function draftRows<D extends FolderDraft>(drafts: readonly D[]) {
  return drafts.map(draft => ({
    id: draft._id, draft, mailbox: draft.mailbox,
    subject: draft.subject.trim() || draft.to.join(", ") || draft.text.trim().slice(0, 100), at: draft.updatedAt,
  }));
}
export { searchFilters, foldSearch, type SearchPage, type SearchCursor, type SearchPageArgs } from "./search";


type Teammate = { userId: string; name: string };

/** The picker and the server agree on exact tokens. A duplicate name never chooses an arbitrary recipient. */
export function mentionChoices(team: readonly Teammate[], author: string) {
  const counts = new Map<string, number>();
  for (const { name } of team) counts.set(name, (counts.get(name) ?? 0) + 1);
  return team.filter(({ name, userId }) => userId !== author && name.trim() && name.length <= 200 &&
    !/[\[\]\r\n]/.test(name) && counts.get(name) === 1);
}

export function noteMentions(text: string, team: readonly Teammate[], author: string) {
  const names = new Set(Array.from(text.matchAll(/@\[([^\[\]\r\n]{1,200})\]/g), (m) => m[1]));
  return mentionChoices(team, author).filter(({ name }) => names.has(name));
}
