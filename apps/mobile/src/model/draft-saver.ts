// Draft autosave, pure: what the member types is saved (debounced) through `inbox:saveDraft`, one write at a time.
// The server keys a reply/note/forward draft by thread and kind, so two devices write the same one; a new conversation
// gets an id from its first save, and later saves carry it (a second write never starts before the first answered,
// or a slow first save would create two drafts). Emptying the composer deletes the draft. Drafts live on the server
// (they follow the member across devices); mutations queue offline like every other one.
import type { SaveDraftArgs } from "../api";
import { isOptimisticId } from "../offline/optimistic";
import { addressOf } from "./compose";

type Timer = ReturnType<typeof setTimeout>;

export interface DraftSaverOptions {
  save(args: SaveDraftArgs): Promise<{ id: string }>;
  remove(id: string): Promise<unknown>;
  /** Debounce, ms (default 800). */
  delay?: number;
  setTimeout?: (fn: () => void, ms: number) => Timer;
  clearTimeout?: (t: Timer) => void;
}

/** Whether a draft has anything worth keeping (text, recipients, a subject or a file). */
export function draftHasContent(d: Omit<SaveDraftArgs, "kind">): boolean {
  return !!(d.text.trim() || d.to?.length || d.cc?.length || d.bcc?.length || d.subject?.trim() || d.attachments?.length);
}

const sameAddresses = (a: readonly string[], b: readonly string[]) => {
  const key = (x: readonly string[]) => x.map((t) => addressOf(t).toLowerCase()).sort().join(",");
  return key(a) === key(b);
};

/**
 * Only an automatically filled Cc can disappear with an empty reply. Both mobile composers display
 * blind copies and pass bccShown so that explicit recipients count as draft content.
 */
export function replyDraftArgs(a: { kind: "reply" | "note"; threadId: string; text: string; cc: readonly string[]; autoCc: readonly string[]; bcc?: readonly string[]; bccShown?: boolean; attachments: NonNullable<SaveDraftArgs["attachments"]> }): SaveDraftArgs {
  if (a.kind === "note") return { kind: "note", threadId: a.threadId, text: a.text, cc: [], attachments: [] };
  const written = !!a.text.trim() || a.attachments.length > 0 || (a.cc.length > 0 && !sameAddresses(a.cc, a.autoCc)) || (!!a.bccShown && (a.bcc?.length ?? 0) > 0);
  return {
    kind: "reply",
    threadId: a.threadId,
    text: a.text,
    cc: written ? [...a.cc] : [],
    ...(written && a.bcc?.length ? { bcc: [...a.bcc] } : {}),
    attachments: a.attachments,
  };
}

export function createDraftSaver(o: DraftSaverOptions) {
  const delay = o.delay ?? 800;
  const set = o.setTimeout ?? setTimeout;
  const clear = o.clearTimeout ?? clearTimeout;
  let id: string | null = null;
  let timer: Timer | null = null;
  let pending: SaveDraftArgs | null = null;
  let inflight: Promise<void> | null = null;
  /** The id the save on its way will give its draft (null if it fails), for `detach`. */
  let inflightId: Promise<string | null> | null = null;
  let closed = false;
  /** Bumped by `sent` and `discard`: a save that answers afterwards belongs to a draft that is gone. */
  let generation = 0;
  let discarding = false;
  /** A save that was on its way when the message went out without its id: its draft is deleted when it answers. */
  let orphaned: number | null = null;
  /** What was last given to a save, for `detach`. */
  let written: SaveDraftArgs | null = null;
  /** The row of a save with no answer yet, in the lists of this device only: the server knows no such id. */
  let temp: string | null = null;
  const removeQuietly = (gone: string) => o.remove(gone).then(
    () => {},
    () => {},
  );

  /** Its draft went away: that row leaves the lists now (the draft itself goes when the save answers). */
  const hideTemp = () => {
    if (temp) void removeQuietly(temp);
    temp = null;
  };

  const write = (): Promise<void> => {
    // `closed` stops new edits, not the ones already pending: they are the latest text.
    if (inflight || !pending) return inflight ?? Promise.resolve();
    const args = pending;
    pending = null;
    const gen = generation;
    if (!draftHasContent(args)) {
      // Emptied: the draft goes away (nothing to do if it never existed).
      const gone = id;
      id = null;
      if (!gone) hideTemp();
      inflight = gone ? removeQuietly(gone) : Promise.resolve();
    } else {
      const withId = id;
      written = args;
      const req = o.save({ ...args, ...(withId ? { id: withId } : {}) });
      inflightId = req.then(
        (r) => r.id,
        () => null,
      );
      inflight = req.then(
        (r) => {
          if (discarding || gen === orphaned) void removeQuietly(r.id);
          else if (gen === generation) id = r.id;
        },
        (e: unknown) => {
          if (!withId || id !== withId) return;
          // A draft deleted elsewhere (sent or discarded on another device): the latest text starts a new one.
          id = null;
          if (gen === generation && !discarding && /draft not found/i.test(e instanceof Error ? e.message : "")) pending ??= written;
        },
      );
    }
    return inflight.finally(() => {
      inflight = null;
      inflightId = null;
      // What was typed while that save was on its way goes next (also after pause or close).
      if (pending) void write();
    });
  };
  /**
   * Sending: the latest text is in the draft before the send goes. With a save on its way (offline it stays so) and the
   * id known, it goes right behind that one; without an id it has to wait for it.
   */
  const writeNow = (): Promise<void> => {
    if (!inflight || !pending || !id || !draftHasContent(pending)) return write();
    const args = pending;
    pending = null;
    written = args;
    return Promise.all([inflight, o.save({ ...args, id }).then(() => {}, () => {})]).then(() => {});
  };
  const stopTimer = () => {
    if (timer !== null) clear(timer);
    timer = null;
  };

  return {
    /** The composer changed: save it after the debounce (the whole draft each time). */
    update(args: SaveDraftArgs) {
      if (closed) return;
      pending = args;
      stopTimer();
      timer = set(() => {
        timer = null;
        void write();
      }, delay);
    },
    /** Saves what is pending now. */
    flush(): Promise<void> {
      stopTimer();
      return writeNow();
    },
    /**
     * Sending: the latest text is written, then no more saves (the composer is about to clear) until `update` is called
     * again (an undone send). The draft stays, so "Desfazer" can give the text back; the send deletes it (`draftId`).
     */
    pause() {
      stopTimer();
      // Anything still pending is the latest text: write it (now, or after the save on its way).
      if (pending) void writeNow();
    },
    /** The draft's id, once the server answered (a reply's draft is also found by thread and kind). */
    id: () => id,
    /** Starts from a draft of the lists. One not on the server yet gets its id from the save on its way. */
    adopt(existing: string) {
      if (id) return;
      if (isOptimisticId(existing)) temp = existing;
      else id = existing;
    },
    /**
     * The send went out (with `usedId`, it deleted the draft): the next message starts a new one. Sent without an id
     * while the first save was still on its way: that draft is deleted once the save answers.
     */
    sent(usedId?: string | null) {
      pending = null;
      stopTimer();
      if (!usedId && inflight) orphaned = generation;
      if (usedId) temp = null;
      else hideTemp();
      id = null;
      generation++;
    },
    /**
     * A send takes this draft with it (a scheduled one, which may wait offline): it gets the draft's id now, or the id
     * the save on its way will give it, and the saver starts a new draft for whatever is typed next. `release()` deletes
     * the taken draft once the send went through without carrying its id; on a refusal it is simply kept.
     */
    detach(): { id: string | null; written: SaveDraftArgs | null; release(): void } {
      const mine = id;
      const saving = mine ? null : inflightId;
      if (!mine) hideTemp();
      pending = null;
      stopTimer();
      id = null;
      // The save on its way belongs to the taken draft: its answer no longer sets this saver's id.
      generation++;
      let done = false;
      return {
        id: mine,
        written,
        release() {
          if (done) return;
          done = true;
          if (mine) void removeQuietly(mine);
          else if (saving) void saving.then((x) => (x ? removeQuietly(x) : undefined));
        },
      };
    },
    /** "Descartar rascunho": deletes it, now and for good (also one whose first save is still on its way). */
    discard(): Promise<void> {
      pending = null;
      stopTimer();
      closed = true;
      discarding = true;
      generation++;
      const gone = id;
      id = null;
      if (!gone) hideTemp();
      return Promise.all([inflight ?? Promise.resolve(), gone ? removeQuietly(gone) : Promise.resolve()]).then(() => {});
    },
    /** The composer closed: a pending save still goes out (the draft is kept). */
    close(): Promise<void> {
      stopTimer();
      closed = true;
      if (!pending) return inflight ?? Promise.resolve();
      // Offline the save on its way gets no answer, and the app may be gone before it does: the text goes out now.
      if (inflight && id && draftHasContent(pending)) return writeNow();
      // Resolves once the last pending text is written (after the save on its way, if any).
      const last = pending;
      return (inflight ?? Promise.resolve()).then(() => (pending === last ? write() : inflight ?? undefined));
    },
  };
}

export type DraftSaver = ReturnType<typeof createDraftSaver>;
