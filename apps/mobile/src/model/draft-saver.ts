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

type DraftKey = Pick<SaveDraftArgs, "kind" | "threadId">;
const keyOf = (d: DraftKey) => (d.kind === "compose" ? null : `${d.kind}:${d.threadId}`);
/**
 * The last save of each conversation's draft, from any composer, and which message it was for. The server keeps one per
 * conversation and kind: a draft whose id comes in after its message went is deleted only if no other message is in it.
 */
const lastSaves = new Map<string, { by: object; id: Promise<string | null> }>();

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
  let inflightDrop: ((id: string) => void) | null = null;
  let closed = false;
  /** Bumped by `sent` and `discard`: a save that answers afterwards belongs to a draft that is gone. */
  let generation = 0;
  /** The generation the save on its way belongs to. */
  let inflightOf = -1;
  let discarding = false;
  /** A save that was on its way when the message went out without its id: its draft is deleted when it answers. */
  let orphaned: number | null = null;
  /** What was last given to a save of this message, for `detach`. */
  let written: SaveDraftArgs | null = null;
  /** The row of a save with no answer yet, in the lists of this device only: the server knows no such id. */
  let temp: { id: string; key: string | null } | null = null;
  /** This message, for `lastSaves`: another one starts at `sent` and `detach`. */
  let message = {};
  /** The `lastSaves` key of its draft. */
  let place: string | null = null;
  /** Its last save when it stopped being written in (`pause`, `close`): one after it is another message's. */
  let left: { save: object | undefined } | null = null;
  const stopHere = () => void (left = { save: place ? lastSaves.get(place) : undefined });
  const overtaken = () => !!left && !!place && lastSaves.get(place) !== left.save;
  const removeQuietly = (gone: string) => o.remove(gone).then(
    () => {},
    () => {},
  );

  const saveIt = (args: SaveDraftArgs, withId: string | null) => {
    written = args;
    const req = o.save({ ...args, ...(withId ? { id: withId } : {}) });
    const answered = req.then(
      (r) => r.id,
      () => null,
    );
    const key = keyOf(args);
    place = key;
    if (key) lastSaves.set(key, { by: message, id: answered });
    if (left) stopHere();
    const by = message;
    return { req, answered, drop: (gone: string) => void (!key || lastSaves.get(key)?.by === by ? removeQuietly(gone) : undefined) };
  };
  /**
   * Its draft goes away with no id known: `drop` deletes it once its save answers, whichever composer wrote it, and takes
   * its row off the lists now (`sent`: the send does that itself).
   */
  const leaveTemp = (o: { sent?: boolean } = {}): { drop(): void } => {
    const t = temp;
    temp = null;
    if (t && !o.sent) void removeQuietly(t.id);
    const save = t?.key && !overtaken() ? lastSaves.get(t.key) : undefined;
    return { drop: () => void (save ? save.id.then((x) => (x && lastSaves.get(t!.key!)?.by === save.by ? removeQuietly(x) : undefined)) : undefined) };
  };

  const landed = (saved: string, gen: number, drop: (id: string) => void) => {
    if (discarding || gen === orphaned) drop(saved);
    else if (gen === generation) id = saved;
  };
  const refused = (e: unknown, withId: string | null, gen: number) => {
    if (!withId || id !== withId) return;
    // A draft deleted elsewhere (sent or discarded on another device): the latest text starts a new one.
    id = null;
    if (gen === generation && !discarding && /draft not found/i.test(e instanceof Error ? e.message : "")) pending ??= written;
  };
  const settled = (p: Promise<void>): Promise<void> =>
    p.finally(() => {
      // Another one went right behind it.
      if (inflight !== p) return;
      inflight = null;
      inflightId = inflightDrop = null;
      // What was typed while that save was on its way goes next (also after pause or close).
      if (pending) void write();
    });

  const write = (): Promise<void> => {
    // `closed` stops new edits, not the ones already pending: they are the latest text.
    if (inflight || !pending) return inflight ?? Promise.resolve();
    const args = pending;
    pending = null;
    // It waited, and another message is in the draft by now: that one is newer.
    if (overtaken()) return Promise.resolve();
    const gen = (inflightOf = generation);
    if (!draftHasContent(args)) {
      // Emptied: the draft goes away (nothing to do if it never existed).
      const gone = id;
      id = null;
      if (!gone) leaveTemp().drop();
      inflight = gone ? removeQuietly(gone) : Promise.resolve();
    } else {
      const withId = id;
      const { req, answered, drop } = saveIt(args, withId);
      inflightId = answered;
      inflightDrop = drop;
      inflight = req.then(
        (r) => landed(r.id, gen, drop),
        (e: unknown) => refused(e, withId, gen),
      );
    }
    return settled(inflight);
  };
  /** Whether it can be saved right behind the save on its way: into the same draft (not the one of a message already sent). */
  const canFollow = (a: SaveDraftArgs) => draftHasContent(a) && (!!id || (a.kind !== "compose" && inflightOf === generation));
  /**
   * Sending or closing: the latest text goes out now, right behind a save on its way (offline that one stays so, and the
   * app may be gone before it is answered). Only a new message with no id yet has to wait for it: the server finds the
   * draft of a conversation by its kind.
   */
  const writeNow = (): Promise<void> => {
    if (!inflight || !pending || !canFollow(pending)) return write();
    const args = pending;
    pending = null;
    const gen = generation;
    const { req, answered, drop } = saveIt(args, id);
    const withId = id;
    if (!withId) {
      // The one before may give no id (refused, or a delete): this one does.
      inflightId = answered;
      inflightDrop = drop;
    }
    const behind = req.then(
      (r) => (withId ? undefined : landed(r.id, gen, drop)),
      (e: unknown) => refused(e, withId, gen),
    );
    inflight = Promise.all([inflight, behind]).then(() => {});
    return settled(inflight);
  };
  const stopTimer = () => {
    if (timer !== null) clear(timer);
    timer = null;
  };

  return {
    /** The composer changed: save it after the debounce (the whole draft each time). */
    update(args: SaveDraftArgs) {
      if (closed) return;
      left = null;
      // (The bar goes from a reply to a note: another draft.)
      place = keyOf(args);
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
      stopHere();
      // Anything still pending is the latest text: write it (now, or after the save on its way).
      if (pending) void writeNow();
    },
    /**
     * The draft's id, once the server answered (a reply's draft is also found by thread and kind). None once the next
     * message is in it (written while this one waited to go out): the send must not delete that.
     */
    id: () => (overtaken() ? null : id),
    /** Starts from a draft of the lists (`of`: its kind and conversation). One not on the server yet has no id to use. */
    adopt(existing: string, of?: DraftKey) {
      if (of) place = keyOf(of);
      if (id) return;
      if (isOptimisticId(existing)) temp = { id: existing, key: of ? keyOf(of) : null };
      else id = existing;
    },
    /**
     * The send went out (with `usedId`, it deleted the draft): the next message starts a new one. Sent without an id
     * while the first save was still on its way: that draft is deleted once the save answers.
     */
    sent(usedId?: string | null) {
      pending = null;
      stopTimer();
      if (!usedId && inflight && inflightOf === generation) orphaned = generation;
      if (usedId) temp = null;
      else leaveTemp({ sent: true }).drop();
      id = null;
      generation++;
      message = {};
      written = null;
    },
    /**
     * A send takes this draft with it (a scheduled one, which may wait offline): it gets the draft's id now, or the id
     * the save on its way will give it, and the saver starts a new draft for whatever is typed next. `release()` deletes
     * the taken draft once the send went through without carrying its id; on a refusal it is simply kept.
     */
    detach(): { id: string | null; written: SaveDraftArgs | null; release(): void } {
      const mine = id;
      const saving = mine || inflightOf !== generation ? null : inflightId;
      const dropSaved = inflightDrop;
      const other = mine ? null : leaveTemp({ sent: true });
      const last = written;
      pending = null;
      stopTimer();
      id = null;
      // The save on its way belongs to the taken draft: its answer no longer sets this saver's id.
      generation++;
      message = {};
      written = null;
      let done = false;
      return {
        id: mine,
        written: last,
        release() {
          if (done) return;
          done = true;
          if (mine) void removeQuietly(mine);
          else if (saving) void saving.then((x) => (x ? dropSaved?.(x) : undefined));
          else other?.drop();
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
      if (!gone) leaveTemp().drop();
      return Promise.all([inflight ?? Promise.resolve(), gone ? removeQuietly(gone) : Promise.resolve()]).then(() => {});
    },
    /** The composer closed: a pending save still goes out (the draft is kept). */
    close(): Promise<void> {
      stopTimer();
      closed = true;
      if (!left) stopHere();
      if (!pending) return inflight ?? Promise.resolve();
      if (inflight && canFollow(pending)) return writeNow();
      // Resolves once the last pending text is written (after the save on its way, if any).
      const last = pending;
      return (inflight ?? Promise.resolve()).then(() => (pending === last ? write() : inflight ?? undefined));
    },
  };
}

export type DraftSaver = ReturnType<typeof createDraftSaver>;
