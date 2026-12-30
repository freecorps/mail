// "Desfazer" on a new message: what was written comes back in the composer even when its draft has no id yet (its first
// save still on its way, or queued offline). Kept in memory for the undo window only; one entry per undo, read once.
import type { Draft, SaveDraftArgs } from "../api";
import type { AttachmentArg } from "../lib/uploads";

export interface UndoneCompose {
  mailbox: string;
  /** "Editar" on a scheduled message: the send this one replaces, and when that one goes. */
  replaceEmailId?: string;
  replaceAt?: number;
  /** The files that one carries (absent: `attachments`), apart from those added while editing it. */
  replaceFiles?: string[];
  /** An edited scheduled message whose original is gone: a message of its own now, apart from the thread's drafts. */
  apart?: boolean;
  /** Sent and refused: it takes its draft back only if that still holds this same text (`sameDraft`). */
  refused?: boolean;
  /** What its draft holds, when that is older than this text (`PreparedDraft.written`). */
  was?: SaveDraftArgs;
  /** Whether the signature goes along (absent: yes). */
  signature?: boolean;
  /** A reply's thread ("Editar" on a scheduled reply reopens the reply); none for a new message. */
  threadId?: string;
  to: string[];
  cc: string[];
  bcc?: string[];
  subject: string;
  text: string;
  bodyHtml?: string;
  attachments: AttachmentArg[];
}

/**
 * Whether a draft is still the one this was sent from. There is one per conversation and kind: another message may have
 * been started in it since, and taking that one over would delete it.
 */
export function sameDraft(d: Draft, c: UndoneCompose, messageId?: string): boolean {
  const content = (x: SaveDraftArgs | UndoneCompose | Draft) =>
    JSON.stringify([x.text.trim(), x.cc ?? [], x.bcc ?? [], (x.attachments ?? []).map((a) => a.file), ...(d.kind === "reply" ? [] : [x.to ?? [], (x.subject ?? "").trim()])]);
  return d.messageId === messageId && (content(d) === content(c) || (!!c.was && content(d) === content(c.was)));
}

const kept = new Map<string, UndoneCompose>();
let seq = 0;
export const clearUndoneCompose = () => kept.clear();

/** Keeps what an undone new message had; the key goes in the composer's params (`restore`). */
export function keepUndoneCompose(c: UndoneCompose): string {
  const key = `u${++seq}`;
  kept.set(key, c);
  return key;
}

/** What was kept under `key`, once (later reads get nothing: the draft has it by then). */
export function takeUndoneCompose(key: string | undefined): UndoneCompose | null {
  if (!key) return null;
  const c = kept.get(key) ?? null;
  kept.delete(key);
  return c;
}
