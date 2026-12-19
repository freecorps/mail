export interface Address { email: string; name?: string }
export type PageOpts = { numItems: number; cursor: string | null };
export type ThreadsArgs = { mailbox: string; status?: string; assignee?: string | null; unread?: boolean; tag?: string; snoozed?: boolean; paginationOpts?: PageOpts };
export type ContactData = {
  threads: { contact: string; contactName?: string; lastMessageAt: number }[];
  messages: { from: Address; to: Address[]; cc: Address[]; at: number }[];
};

export const TONIGHT = 19;
export const ATTACH_LIMIT = 10 * 1024 * 1024;
export const LINK_TTL_S = 7 * 86_400;
export const LINK_SEND_AHEAD_MS = (LINK_TTL_S - 86_400) * 1000;
