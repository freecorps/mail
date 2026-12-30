// Undo send: a send waits a few seconds (Ajustes → Desfazer envio: 0, 5, 10 or 20 s) before its mutation runs. Until
// then the conversation shows it as scheduled and "Desfazer" takes it back into the composer; nothing has reached the
// server (the optimistic update only starts when the mutation does). Module-level so a scheduled send survives the
// composer closing or the member opening another conversation.
import { createSendQueue } from "@freecorps/mail-core/outbox";
import { useSyncExternalStore } from "react";

export interface Scheduled {
  id: string;
  /** The conversation it goes to (null: a new conversation). */
  threadId: string | null;
  kind: "reply" | "note" | "compose" | "forward";
  text: string;
  sendAt: number;
}

const queue = createSendQueue<Scheduled>("send-");
export const { cancel: undoSend, get: scheduledSends, flushAll, cancelAll } = queue;

/**
 * Runs `run` after `delayMs` (at once when 0) unless undone first; `undo` gives the content back. Returns the id (null
 * when it ran at once).
 */
export function schedule(
  o: Omit<Scheduled, "id" | "sendAt">,
  delayMs: number,
  run: () => void,
  undo: () => void,
  now: () => number = Date.now,
): string | null {
  return queue.schedule((id) => ({ ...o, id, sendAt: now() + delayMs }), delayMs, run, undo);
}

export function useScheduled(threadId?: string): Scheduled[] {
  const all = useSyncExternalStore(queue.subscribe, queue.get);
  return threadId === undefined ? all : all.filter((s) => s.threadId === threadId);
}
