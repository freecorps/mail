// "Enviar" on an edited scheduled message, once its undo delay ran out and the composer is closed: the new version has
// no draft, so every way it can fail must bring the text back. Pure: tested in vitest.

/**
 * Why the server did not take the new version:
 * - `gone`: the original went out or was canceled meanwhile. It can never be replaced, so the text goes on as a message
 *   of its own.
 * - `dropped`: this device gave the send up (sign-out, another account). Nothing of it may come back.
 * - `failed`: anything else. The original is still pending: trying again replaces it.
 */
export function replaceFailure(e: unknown): "gone" | "dropped" | "failed" {
  const code = (e as { code?: unknown } | null)?.code;
  if (code === "discarded" || code === "identity_changed" || code === "closed") return "dropped";
  return /scheduled send is no longer pending/i.test(e instanceof Error ? e.message : String(e ?? "")) ? "gone" : "failed";
}

/**
 * Sends it, unless the connection dropped since the tap: queued, it could reach the server after the original went out
 * with the old text, and nobody would be told. Offline the composer comes back instead (`offline`).
 */
export async function sendReplacement(o: { connected(): boolean; send(): Promise<unknown>; offline(): void; gone(): void; failed(e: unknown): void }): Promise<void> {
  if (!o.connected()) return o.offline();
  try {
    await o.send();
  } catch (e) {
    const why = replaceFailure(e);
    if (why === "gone") o.gone();
    else if (why === "failed") o.failed(e);
  }
}

export interface FailureNotice {
  title: "compose.notSent" | "compose.unsure";
  body: "compose.sendFailed" | "compose.scheduleFailed" | "compose.scheduleRefused" | "compose.threadGoneTo" | "compose.unsureBody" | "compose.replaceGone" | "compose.replaceGoneFiles" | "compose.threadGone" | "compose.threadGoneFiles";
}

/** What to say of a send that failed for no known reason. Its answer may be what was lost: then it may have gone out. */
export const sendFailure = (e: unknown): FailureNotice =>
  (e as { outcome?: unknown } | null)?.outcome === "unknown" ? { title: "compose.unsure", body: "compose.unsureBody" } : { title: "compose.notSent", body: "compose.sendFailed" };

/** The conversation a send answers, or forwards from, was deleted (its draft too): the text has to go on as a new message. */
export const threadGone = (e: unknown): boolean => /thread not found/i.test(e instanceof Error ? e.message : String(e ?? ""));
