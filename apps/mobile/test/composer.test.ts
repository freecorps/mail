// The composer (C-mobile): undo send, draft autosave, recipients, suggestions, the reply's attribution line, saved
// reply variables, and the drafts' optimistic updates.
import type { PendingMutationRecord } from "@freecorps/ember-client";
import type { OptimisticLocalStore } from "@freecorps/ember-react-native";
import { fillSavedReply } from "@freecorps/mail-email-html/compose";
import { describe, expect, it, vi } from "vitest";
import type { Draft, SaveDraftArgs } from "../src/api";
import { addTokens, backspaceToken, contactsFrom, createBlurCommit, draftReplyMode, insertText, quoteHeader, quotedMessage, replyState, replySubject, replyVars, splitTyped, suggest, suggestedSignature, validToken, withTyped } from "../src/model/compose";
import { createDraftSaver, draftHasContent, replyDraftArgs } from "../src/model/draft-saver";
import { createOutbox, parseUndoDelay, scheduleWithUndo } from "../src/model/outbox";
import { createSignatureSaver } from "../src/model/signature-saver";
import { createUndoStore } from "../src/model/undo";
import { inboxOptimisticUpdates } from "../src/offline/optimistic";

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("undo send (outbox)", () => {
  it("waits, then sends; Desfazer cancels before; 0 sends at once; leaving the app sends what waits", () => {
    vi.useFakeTimers();
    const box = createOutbox({ now: () => 1000 });
    const run = vi.fn();
    const back = vi.fn();
    const id = box.schedule({ kind: "reply", threadId: "t1", text: "oi" }, 5000, run, back)!;
    expect(box.get()).toMatchObject([{ id, threadId: "t1", text: "oi", sendsAt: 6000 }]);
    vi.advanceTimersByTime(4999);
    expect(run).not.toHaveBeenCalled();
    expect(box.cancel(id)).toBe(true);
    expect(back).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(10_000);
    expect(run).not.toHaveBeenCalled();
    expect(box.get()).toEqual([]);

    const id2 = box.schedule({ kind: "reply", threadId: "t1", text: "de novo" }, 5000, run)!;
    vi.advanceTimersByTime(5000);
    expect(run).toHaveBeenCalledOnce();
    expect(box.cancel(id2)).toBe(false);

    const now = vi.fn();
    expect(box.schedule({ kind: "compose", text: "x" }, 0, now)).toBeNull();
    expect(now).toHaveBeenCalledOnce();

    const later = vi.fn();
    box.schedule({ kind: "compose", text: "y" }, 20_000, later);
    box.flushAll();
    expect(later).toHaveBeenCalledOnce();
    expect(box.get()).toEqual([]);
    vi.useRealTimers();
  });

  it("the undo banner goes once the send went out (also when leaving the app sent it early)", () => {
    vi.useFakeTimers();
    const box = createOutbox();
    const undo = createUndoStore();
    const run = vi.fn();
    const back = vi.fn();
    scheduleWithUndo({ outbox: box, undo, message: "Enviando", entry: { kind: "reply", threadId: "t1", text: "oi" }, delayMs: 5000, run, restore: back });
    expect(undo.get()?.message).toBe("Enviando");
    box.flushAll();
    expect(run).toHaveBeenCalledOnce();
    expect(undo.get()).toBeNull();
    undo.undo();
    expect(back).not.toHaveBeenCalled();

    // Desfazer before it went: cancelled, the text comes back, nothing sent.
    const run2 = vi.fn();
    scheduleWithUndo({ outbox: box, undo, message: "Enviando", entry: { kind: "reply", threadId: "t1", text: "de novo" }, delayMs: 5000, run: run2, restore: back });
    undo.undo();
    expect(back).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(10_000);
    expect(run2).not.toHaveBeenCalled();

    // Another notice takes the slot (an archive): the send can no longer be undone, so it goes out at once, and the
    // archive keeps its own "Desfazer".
    const run3 = vi.fn();
    const back3 = vi.fn();
    scheduleWithUndo({ outbox: box, undo, message: "Enviando", entry: { kind: "reply", threadId: "t1", text: "x" }, delayMs: 5000, run: run3, restore: back3 });
    const unarchive = vi.fn();
    undo.show("Arquivada", unarchive);
    expect(run3).toHaveBeenCalledOnce();
    expect(box.get()).toEqual([]);
    expect(undo.get()?.message).toBe("Arquivada");
    undo.undo();
    expect(unarchive).toHaveBeenCalledOnce();
    expect(back3).not.toHaveBeenCalled();
    vi.advanceTimersByTime(10_000);
    expect(run3).toHaveBeenCalledOnce();

    // A second send takes the slot: the first goes out now, the second waits with its own "Desfazer".
    const first = vi.fn();
    const second = vi.fn();
    scheduleWithUndo({ outbox: box, undo, message: "Enviando 1", entry: { kind: "compose", text: "a" }, delayMs: 5000, run: first });
    scheduleWithUndo({ outbox: box, undo, message: "Enviando 2", entry: { kind: "compose", text: "b" }, delayMs: 5000, run: second });
    expect(first).toHaveBeenCalledOnce();
    expect(second).not.toHaveBeenCalled();
    expect(undo.get()?.message).toBe("Enviando 2");
    vi.advanceTimersByTime(5000);
    expect(second).toHaveBeenCalledOnce();
    expect(undo.get()).toBeNull();

    // Undone, timed out or dismissed: nothing extra goes out when the next notice shows.
    const later = vi.fn();
    scheduleWithUndo({ outbox: box, undo, message: "Enviando", entry: { kind: "compose", text: "c" }, delayMs: 5000, run: later });
    undo.undo();
    undo.show("Link copiado", undefined);
    expect(later).not.toHaveBeenCalled();

    // Undo send off: sent at once, no banner.
    undo.dismiss();
    const now = vi.fn();
    expect(scheduleWithUndo({ outbox: box, undo, message: "Enviando", entry: { kind: "compose", text: "y" }, delayMs: 0, run: now })).toBeNull();
    expect(now).toHaveBeenCalledOnce();
    expect(undo.get()).toBeNull();
    vi.useRealTimers();
  });

  it("a plain notice (no undo) never sends a waiting message early: it shows after the send's banner, or is dropped", () => {
    vi.useFakeTimers();
    const box = createOutbox();
    const undo = createUndoStore();
    const run = vi.fn();
    scheduleWithUndo({ outbox: box, undo, message: "Enviando", entry: { kind: "reply", threadId: "t1", text: "oi" }, delayMs: 5000, run });
    // "Link copiado" while it waits: the send keeps its banner and its delay.
    undo.show("Link copiado", undefined, 2500);
    expect(run).not.toHaveBeenCalled();
    expect(box.get()).toHaveLength(1);
    expect(undo.get()?.message).toBe("Enviando");
    vi.advanceTimersByTime(1000);
    // Still within its moment when the send goes out: it shows then (a newer notice replaces an older one in line).
    undo.show("Texto copiado", undefined, 2500);
    vi.advanceTimersByTime(1000);
    box.flushAll();
    expect(run).toHaveBeenCalledOnce();
    expect(undo.get()?.message).toBe("Texto copiado");
    vi.advanceTimersByTime(2500);
    expect(undo.get()).toBeNull();

    // Its moment passed while the send waited: dropped. Desfazer still works meanwhile.
    const run2 = vi.fn();
    const back = vi.fn();
    scheduleWithUndo({ outbox: box, undo, message: "Enviando", entry: { kind: "reply", threadId: "t1", text: "de novo" }, delayMs: 5000, run: run2, restore: back });
    undo.show("Link copiado", undefined, 2500);
    vi.advanceTimersByTime(3000);
    undo.undo();
    expect(back).toHaveBeenCalledOnce();
    expect(run2).not.toHaveBeenCalled();
    expect(undo.get()).toBeNull();

    // With no send waiting, a notice shows at once as before.
    undo.show("Link copiado", undefined, 2500);
    expect(undo.get()?.message).toBe("Link copiado");
    // An action with its own undo (an archive) over a waiting send still sends it at once.
    undo.dismiss();
    const run3 = vi.fn();
    scheduleWithUndo({ outbox: box, undo, message: "Enviando", entry: { kind: "reply", threadId: "t1", text: "x" }, delayMs: 5000, run: run3 });
    undo.show("Arquivada", vi.fn());
    expect(run3).toHaveBeenCalledOnce();
    expect(undo.get()?.message).toBe("Arquivada");
    vi.useRealTimers();
  });

  it("the delay pref: 0/5/10/20, default 5", () => {
    expect(parseUndoDelay("10")).toBe(10);
    expect(parseUndoDelay("0")).toBe(0);
    expect(parseUndoDelay(null)).toBe(5);
    expect(parseUndoDelay("7")).toBe(5);
    expect(parseUndoDelay("")).toBe(5);
  });
});

describe("draft autosave", () => {
  const args = (text: string, o: Partial<SaveDraftArgs> = {}): SaveDraftArgs => ({ kind: "compose", mailbox: "support", text, ...o });

  it("debounces, writes one at a time, carries the id, deletes when emptied", async () => {
    vi.useFakeTimers();
    let n = 0;
    const answers: Array<() => void> = [];
    const save = vi.fn((a: SaveDraftArgs) => new Promise<{ id: string }>((resolve) => answers.push(() => resolve({ id: a.id ?? `d${++n}` }))));
    const remove = vi.fn(async () => true);
    const s = createDraftSaver({ save, remove, delay: 800 });
    s.update(args("O"));
    s.update(args("Ol"));
    vi.advanceTimersByTime(799);
    expect(save).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0]![0]).toEqual(args("Ol"));
    // A second edit while the first save is on its way waits for its id (no second new draft).
    s.update(args("Olá"));
    vi.advanceTimersByTime(800);
    expect(save).toHaveBeenCalledTimes(1);
    answers.shift()!();
    await vi.runAllTimersAsync();
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1]![0]).toEqual({ ...args("Olá"), id: "d1" });
    answers.shift()!();
    await vi.runAllTimersAsync();
    expect(s.id()).toBe("d1");
    s.update(args(""));
    await vi.runAllTimersAsync();
    expect(remove).toHaveBeenCalledWith("d1");
    expect(s.id()).toBeNull();
    vi.useRealTimers();
  });

  it("send: pause keeps the draft; sent() forgets it; a save still on its way when sent without an id is deleted", async () => {
    let resolveSave!: (v: { id: string }) => void;
    const save = vi.fn(() => new Promise<{ id: string }>((r) => (resolveSave = r)));
    const remove = vi.fn(async () => true);
    const s = createDraftSaver({ save, remove, delay: 0 });
    s.update(args("Oi"));
    void s.flush();
    s.pause();
    s.sent(null);
    resolveSave({ id: "d9" });
    await flush();
    await flush();
    expect(remove).toHaveBeenCalledWith("d9");
    expect(s.id()).toBeNull();
  });

  it("discard deletes it, also one whose first save is still on its way; close keeps it", async () => {
    let resolveSave!: (v: { id: string }) => void;
    const save = vi.fn(() => new Promise<{ id: string }>((r) => (resolveSave = r)));
    const remove = vi.fn(async () => true);
    const s = createDraftSaver({ save, remove, delay: 0 });
    s.update(args("Oi"));
    void s.flush();
    const d = s.discard();
    resolveSave({ id: "d2" });
    await d;
    await flush();
    expect(remove).toHaveBeenCalledWith("d2");

    const kept = createDraftSaver({ save: async () => ({ id: "d3" }), remove, delay: 10_000 });
    kept.adopt("d3");
    kept.update(args("Até"));
    await kept.close();
    expect(remove).not.toHaveBeenCalledWith("d3");
  });

  it("text typed while a save is on its way is written after it, also when sending (pause) or closing", async () => {
    for (const end of ["pause", "close"] as const) {
      const answers: Array<() => void> = [];
      const save = vi.fn((a: SaveDraftArgs) => new Promise<{ id: string }>((resolve) => answers.push(() => resolve({ id: a.id ?? "d1" }))));
      const s = createDraftSaver({ save, remove: async () => true, delay: 0 });
      s.update(args("Ol"));
      void s.flush();
      s.update(args("Olá, Marina"));
      const closed = end === "pause" ? (s.pause(), Promise.resolve()) : s.close();
      expect(save).toHaveBeenCalledTimes(1);
      answers.shift()!();
      await flush();
      await flush();
      expect(save).toHaveBeenCalledTimes(2);
      expect(save.mock.calls[1]![0]).toEqual({ ...args("Olá, Marina"), id: "d1" });
      answers.shift()!();
      await closed;
      expect(s.id()).toBe("d1");
    }
  });

  it("offline (the save on its way gets no answer): what was typed since still goes to the known draft, before the send", async () => {
    for (const end of ["pause", "flush", "close"] as const) {
      const save = vi.fn((_: SaveDraftArgs) => new Promise<{ id: string }>(() => {}));
      const s = createDraftSaver({ save, remove: async () => true, delay: 0 });
      s.adopt("d1");
      s.update(args("Antes"));
      void s.flush();
      s.update(args("Antes um dois"));
      void s[end]();
      expect(save.mock.lastCall![0]).toEqual({ ...args("Antes um dois"), id: "d1" });
      expect(s.detach()).toMatchObject({ id: "d1", written: args("Antes um dois") });
    }
    // With no id yet it cannot: the draft holds the older text, and who takes it is told.
    const save = vi.fn((_: SaveDraftArgs) => new Promise<{ id: string }>(() => {}));
    const s = createDraftSaver({ save, remove: async () => true, delay: 0 });
    s.update(args("Antes"));
    void s.flush();
    s.update(args("Antes um dois"));
    s.pause();
    expect(save).toHaveBeenCalledTimes(1);
    expect(s.detach()).toMatchObject({ id: null, written: args("Antes") });
  });

  it("a draft not on the server yet: saved without its temporary id, and that row leaves the lists when discarded", async () => {
    // (A send takes its row off by itself.)
    for (const end of ["sent", "detach", "discard", "emptied"] as const) {
      const save = vi.fn(async (_: SaveDraftArgs) => ({ id: "d1" }));
      const remove = vi.fn(async () => true);
      const s = createDraftSaver({ save, remove, delay: 0 });
      s.adopt("optimistic:m1");
      expect(s.id()).toBeNull();
      if (end === "emptied") {
        s.update(args(""));
        await s.flush();
        expect(save).not.toHaveBeenCalled();
      } else await s[end]();
      expect(remove.mock.calls).toEqual(end === "discard" || end === "emptied" ? [["optimistic:m1"]] : []);
    }
    const save = vi.fn(async (_: SaveDraftArgs) => ({ id: "d1" }));
    const s = createDraftSaver({ save, remove: async () => true, delay: 0 });
    s.adopt("optimistic:m1");
    s.update(args("Oi"));
    await s.flush();
    expect(save.mock.calls[0]![0]).toEqual(args("Oi"));
    expect(s.id()).toBe("d1");
  });

  describe("another message in the same conversation while the first save has no answer", () => {
    let threadId = 0;
    const args = (text: string): SaveDraftArgs => ({ kind: "reply", threadId: `t${threadId}`, text });
    /** One draft per conversation, as on the server; each save is answered when told. */
    const open = () => {
      threadId++;
      const answers: Array<(refused?: Error) => void> = [];
      const save = vi.fn((_: SaveDraftArgs) => new Promise<{ id: string }>((resolve, reject) => answers.push((no) => (no ? reject(no) : resolve({ id: "d1" })))));
      const remove = vi.fn(async (_: string) => true);
      const composer = () => createDraftSaver({ save, remove, delay: 10_000 });
      const answer = async (refused?: Error) => {
        answers.shift()!(refused);
        for (let i = 0; i < 5; i++) await flush();
      };
      const saved = () => save.mock.calls.map(([a]) => a.text);
      return { composer, answer, saved, remove };
    };

    it("in the same composer: it waits until the draft of the one sent is gone", async () => {
      const { composer, answer, saved, remove } = open();
      const s = composer();
      s.update(args("Primeira"));
      void s.flush();
      s.sent(s.id());
      s.update(args("Segunda"));
      void s.close();
      expect(saved()).toEqual(["Primeira"]);
      await answer();
      expect(remove.mock.calls).toEqual([["d1"]]);
      expect(saved()).toEqual(["Primeira", "Segunda"]);
      await answer();
      expect(s.id()).toBe("d1");
      expect(remove).toHaveBeenCalledTimes(1);
    });

    it("both sent before the answer: the first one's draft still goes", async () => {
      const { composer, answer, remove } = open();
      const s = composer();
      s.update(args("Primeira"));
      void s.flush();
      s.sent(s.id());
      s.update(args("Segunda"));
      s.pause();
      s.sent(s.id());
      await answer();
      expect(remove.mock.calls).toEqual([["d1"]]);
    });

    it("both scheduled: each one lets go of its own draft only", async () => {
      const { composer, answer, saved, remove } = open();
      const s = composer();
      s.update(args("Primeira"));
      void s.flush();
      const first = s.detach();
      s.update(args("Segunda"));
      const second = s.detach();
      expect([first.written, second.written]).toEqual([args("Primeira"), null]);
      second.release();
      s.update(args("Terceira"));
      void s.flush();
      await answer();
      expect(saved()).toEqual(["Primeira", "Terceira"]);
      // Its draft holds the third message by now.
      first.release();
      await answer();
      expect(remove).not.toHaveBeenCalled();
    });

    it("sent while the next one is being written over the same draft: it does not take that one along", async () => {
      const { composer, answer, saved } = open();
      const s = composer();
      s.update(args("Primeira"));
      void s.flush();
      await answer();
      s.pause();
      // (Waiting for "Desfazer".)
      expect(s.id()).toBe("d1");
      const next = composer();
      next.adopt("d1", args(""));
      expect(s.id()).toBe("d1");
      next.update(args("Segunda"));
      void next.flush();
      expect(s.id()).toBeNull();
      expect(next.id()).toBe("d1");
      // Undone and written in again: it is this one's.
      s.update(args("Primeira, de novo"));
      void s.flush();
      expect(s.id()).toBe("d1");
      expect(saved()).toEqual(["Primeira", "Segunda", "Primeira, de novo"]);
    });

    it("a save right behind another that gave no id (a delete, a refusal): its draft goes with the message too", async () => {
      for (const first of ["delete", "refusal"] as const) {
        const { composer, answer, saved, remove } = open();
        const s = composer();
        if (first === "delete") s.adopt("d1", args(""));
        s.update(args(first === "delete" ? "" : "Velho"));
        void s.flush();
        s.update(args("Novo"));
        void s.flush();
        expect(saved().at(-1)).toBe("Novo");
        if (first === "refusal") await answer(new Error("too many"));
        remove.mockClear();
        s.sent(s.id());
        await answer();
        expect(remove.mock.calls).toEqual([["d1"]]);
      }
    });

    it("from a reply to a note in the same bar, closed while it waits: a reply written after it does not replace it", async () => {
      const { composer, answer, saved } = open();
      const s = composer();
      s.update(args("Resposta"));
      void s.flush();
      s.sent();
      s.update({ ...args("Nota"), kind: "note" });
      void s.close();
      const next = composer();
      next.update(args("Outra resposta"));
      void next.flush();
      await answer();
      expect(saved()).toEqual(["Resposta", "Outra resposta", "Nota"]);
    });

    it("sent before its row had an id, with the next one already in it: that one stays", async () => {
      const { composer, answer, remove } = open();
      const bar = composer();
      bar.update(args("Primeira"));
      void bar.flush();
      const sheet = composer();
      sheet.adopt("optimistic:m1", args(""));
      sheet.pause();
      const next = composer();
      next.adopt("optimistic:m1", args(""));
      next.update(args("Segunda"));
      void next.flush();
      sheet.sent(sheet.id());
      await answer();
      await answer();
      expect(remove).not.toHaveBeenCalled();
    });

    it("sent as it was opened, with the next one already over it: it does not take that one along", () => {
      const { composer } = open();
      const s = composer();
      s.adopt("d1", args(""));
      s.pause();
      const next = composer();
      next.adopt("d1", args(""));
      next.update(args("Segunda"));
      void next.flush();
      expect(s.id()).toBeNull();
    });

    it("discarded in a composer that did not write it: a third one's draft stays", async () => {
      const { composer, answer, remove } = open();
      const bar = composer();
      bar.update(args("Primeira"));
      void bar.flush();
      const sheet = composer();
      sheet.adopt("optimistic:m1", args("Primeira"));
      void sheet.discard();
      expect(remove.mock.calls).toEqual([["optimistic:m1"]]);
      const next = composer();
      next.update(args("Segunda"));
      void next.flush();
      await answer();
      await answer();
      expect(remove).toHaveBeenCalledTimes(1);
    });
  });

  it("a draft that is gone by the time it is saved: the text starts a new one at once", async () => {
    const save = vi.fn(async (a: SaveDraftArgs) => {
      if (a.id) throw new Error("draft not found");
      return { id: "d2" };
    });
    const s = createDraftSaver({ save, remove: async () => true, delay: 0 });
    s.adopt("d1");
    s.update(args("Oi"));
    await s.flush();
    await flush();
    await flush();
    expect(save).toHaveBeenCalledTimes(2);
    expect(s.id()).toBe("d2");

    // Words written behind the save that is refused: the new draft has them too.
    const answers: Array<() => void> = [];
    const late = vi.fn((a: SaveDraftArgs) =>
      a.id ? new Promise<{ id: string }>((_, reject) => answers.push(() => reject(new Error("draft not found")))) : Promise.resolve({ id: "d3" }),
    );
    const l = createDraftSaver({ save: late, remove: async () => true, delay: 0 });
    l.adopt("d1");
    l.update(args("Antes um"));
    void l.flush();
    l.update(args("Antes um dois"));
    l.pause();
    for (const a of answers) a();
    await flush();
    await flush();
    expect(late.mock.lastCall![0]).toEqual(args("Antes um dois"));
    expect(l.id()).toBe("d3");

    // Deleted between two saves: the one behind is refused, and its text starts a new draft (also once closed).
    const replies: Array<() => void> = [];
    const between = vi.fn((a: SaveDraftArgs) =>
      a.id
        ? new Promise<{ id: string }>((resolve, reject) => replies.push(replies.length ? () => reject(new Error("draft not found")) : () => resolve({ id: "d1" })))
        : Promise.resolve({ id: "d4" }),
    );
    const b = createDraftSaver({ save: between, remove: async () => true, delay: 0 });
    b.adopt("d1");
    b.update(args("Antes um"));
    void b.flush();
    b.update(args("Antes um dois"));
    void b.close();
    for (const a of replies) a();
    await flush();
    await flush();
    expect(between.mock.lastCall![0]).toEqual(args("Antes um dois"));
    expect(b.id()).toBe("d4");

    // Refused for another reason: not tried again by itself.
    const no = vi.fn(async (_: SaveDraftArgs): Promise<{ id: string }> => Promise.reject(new Error("too many")));
    const t = createDraftSaver({ save: no, remove: async () => true, delay: 0 });
    t.adopt("d1");
    t.update(args("Oi"));
    await t.flush();
    await flush();
    await flush();
    expect(no).toHaveBeenCalledTimes(1);
  });

  it("a reply draft: reply all's Cc and a kept Bcc are not content of their own; a Cc the member changed is", () => {
    const base = { kind: "reply" as const, threadId: "t1", autoCc: ["bia@y.com"], attachments: [] };
    expect(replyDraftArgs({ ...base, text: "Oi", cc: ["bia@y.com"], bcc: ["chefe@x.com"] })).toEqual({ kind: "reply", threadId: "t1", text: "Oi", cc: ["bia@y.com"], bcc: ["chefe@x.com"], attachments: [] });
    // Emptied: nothing left, so the saver deletes it.
    const empty = replyDraftArgs({ ...base, text: "  ", cc: ["Bia <BIA@y.com>"], bcc: ["chefe@x.com"] });
    expect(empty).toEqual({ kind: "reply", threadId: "t1", text: "  ", cc: [], attachments: [] });
    expect(draftHasContent(empty)).toBe(false);
    expect(draftHasContent(replyDraftArgs({ ...base, text: "", cc: ["bia@y.com", "caio@z.com"] }))).toBe(true);
    // A Bcc the member wrote in the full composer is content of its own (kept, not deleted).
    const bccOnly = replyDraftArgs({ ...base, text: "", cc: ["bia@y.com"], bcc: ["chefe@x.com"], bccShown: true });
    expect(bccOnly).toEqual({ kind: "reply", threadId: "t1", text: "", cc: ["bia@y.com"], bcc: ["chefe@x.com"], attachments: [] });
    expect(draftHasContent(bccOnly)).toBe(true);
    expect(replyDraftArgs({ ...base, kind: "note", text: "interno", cc: ["bia@y.com"], attachments: [{ file: "f", filename: "a.pdf", contentType: "application/pdf" }] })).toEqual({ kind: "note", threadId: "t1", text: "interno", cc: [], attachments: [] });
  });

  it("preserves a custom subset of participants after clearing a quick reply", () => {
    const others = ["bia@y.com", "caio@z.com"];
    const { cc } = replyState("all", others, ["bia@y.com"]);
    const draft = replyDraftArgs({ kind: "reply", threadId: "t1", text: "", cc, autoCc: others, bccShown: true, attachments: [] });
    expect(draftHasContent(draft)).toBe(true);
    expect(draft.cc).toEqual(["bia@y.com"]);
  });

  it("emptying a reply all draft deletes it", async () => {
    const remove = vi.fn(async () => true);
    const s = createDraftSaver({ save: async () => ({ id: "d1" }), remove, delay: 0 });
    s.adopt("d1");
    s.update(replyDraftArgs({ kind: "reply", threadId: "t1", text: "", cc: ["bia@y.com"], autoCc: ["bia@y.com"], attachments: [] }));
    await s.flush();
    expect(remove).toHaveBeenCalledWith("d1");
  });

  it("what counts as content", () => {
    expect(draftHasContent({ text: "  " })).toBe(false);
    expect(draftHasContent({ text: "", to: ["a@b.co"] })).toBe(true);
    expect(draftHasContent({ text: "", subject: "Oi" })).toBe(true);
    expect(draftHasContent({ text: "", attachments: [{ file: "f", filename: "a.pdf", contentType: "application/pdf" }] })).toBe(true);
  });
});

describe("recipients", () => {
  it("separators make tokens; a space after an address too; names with brackets stay whole", () => {
    expect(splitTyped("ana@x.com, bia@y.com")).toEqual({ tokens: ["ana@x.com"], rest: " bia@y.com" });
    expect(splitTyped("ana@x.com ")).toEqual({ tokens: ["ana@x.com"], rest: "" });
    expect(splitTyped("Ana Lima <ana@x.com>;")).toEqual({ tokens: ["Ana Lima <ana@x.com>"], rest: "" });
    expect(splitTyped("Ana Lima")).toEqual({ tokens: [], rest: "Ana Lima" });
    expect(addTokens(["Ana <ana@x.com>"], ["ANA@x.com", "bia@y.com", " "])).toEqual(["Ana <ana@x.com>", "bia@y.com"]);
    expect(validToken("Ana <ana@x.com>")).toBe(true);
    expect(validToken("ana@")).toBe(false);
  });

  it("what is still typed counts as a token (sending, saving); Backspace removes the selected token", () => {
    expect(withTyped(["ana@x.com"], " bia@y.com")).toEqual(["ana@x.com", "bia@y.com"]);
    expect(withTyped(["ana@x.com"], "bia@y.com, caio@z.com")).toEqual(["ana@x.com", "bia@y.com", "caio@z.com"]);
    expect(withTyped([], "bia@")).toEqual(["bia@"]);
    expect(withTyped(["ana@x.com"], "ANA@x.com")).toEqual(["ana@x.com"]);
    expect(withTyped(["ana@x.com"], "  ")).toEqual(["ana@x.com"]);
    expect(backspaceToken(3, 0)).toEqual({ remove: 0 });
    expect(backspaceToken(3, 2)).toEqual({ remove: 2 });
    expect(backspaceToken(3, null)).toEqual({ select: 2 });
    expect(backspaceToken(0, null)).toBeNull();
  });

  it("leaving the field commits what is typed, but not when focus went to a suggestion (the pick replaces it)", () => {
    vi.useFakeTimers();
    const commit = vi.fn();
    const b = createBlurCommit({ commit, delay: 150 });
    b.blur();
    vi.advanceTimersByTime(150);
    expect(commit).toHaveBeenCalledOnce();
    // Tapping a suggestion: the field blurs, then the press starts; nothing is committed, before or after the pick.
    b.blur();
    b.pickStart();
    vi.advanceTimersByTime(1000);
    b.pickEnd();
    vi.advanceTimersByTime(1000);
    expect(commit).toHaveBeenCalledOnce();
    // A slow press still holds it; focus coming back keeps the text as text.
    b.pickStart();
    b.blur();
    vi.advanceTimersByTime(1000);
    b.pickEnd();
    b.blur();
    b.focus();
    vi.advanceTimersByTime(1000);
    expect(commit).toHaveBeenCalledOnce();
    vi.useRealTimers();
  });

  it("contacts from the mail on the device, newest first, never the member's own mailboxes; suggestions fold accents", () => {
    const contacts = contactsFrom(
      [{ contact: "marina@cliente.test", contactName: "Marina Costa", lastMessageAt: 10 }],
      [
        { from: { email: "joao@pessoa.test", name: "João Pereira" }, to: [{ email: "support@acme.test" }], cc: [{ email: "support+t1@acme.test" }], at: 20 },
        { from: { email: "support@acme.test" }, to: [{ email: "MARINA@cliente.test" }], cc: [], at: 5 },
      ],
      ["support@acme.test"],
    );
    expect(contacts).toEqual([
      { email: "joao@pessoa.test", name: "João Pereira" },
      { email: "marina@cliente.test", name: "Marina Costa" },
    ]);
    expect(suggest(contacts, "joa", []).map((c) => c.email)).toEqual(["joao@pessoa.test"]);
    expect(suggest(contacts, "cos", []).map((c) => c.email)).toEqual(["marina@cliente.test"]);
    expect(suggest(contacts, "mar", ["Marina <marina@cliente.test>"])).toEqual([]);
    expect(suggest(contacts, " ", [])).toEqual([]);
  });
});

describe("reply", () => {
  it("the attribution line in the app's language, from the latest message received", () => {
    const at = new Date(2026, 10, 5, 14, 3).getTime();
    const pt = quoteHeader({ from: { email: "marina@cliente.test", name: "Marina Costa" }, at }, "pt-BR");
    expect(pt.startsWith("Em ")).toBe(true);
    expect(pt).toContain("2026");
    expect(pt).toContain("14:03");
    expect(pt.endsWith("Marina Costa <marina@cliente.test> escreveu:")).toBe(true);
    const en = quoteHeader({ from: { email: "x@y.co" }, at }, "en");
    expect(en.startsWith("On ")).toBe(true);
    expect(en.endsWith("x@y.co wrote:")).toBe(true);
    expect(quotedMessage([{ direction: "inbound" as const, n: 1 }, { direction: "outbound" as const, n: 2 }, { direction: "note" as const, n: 3 }])).toMatchObject({ n: 1 });
    expect(quotedMessage([{ direction: "outbound" as const }])).toBeNull();
    expect(replySubject("Fatura")).toBe("Re: Fatura");
    expect(replySubject("RE: Fatura")).toBe("RE: Fatura");
  });

  it("a restored draft keeps its mode while the mailboxes load: a note stays a note, reply all keeps its Cc", () => {
    expect(draftReplyMode({ kind: "note", cc: [] })).toBe("note");
    expect(draftReplyMode({ kind: "reply", cc: ["bia@y.com"] })).toBe("all");
    expect(draftReplyMode({ kind: "reply", cc: [] })).toBe("reply");
    // Notes unknown or not offered: still a note (never emailed).
    expect(replyState("note", [], [])).toEqual({ mode: "note", cc: [] });
    // Loading a new participant cannot expand the saved recipient list.
    expect(replyState("all", [], ["bia@y.com"])).toEqual({ mode: "all", cc: ["bia@y.com"] });
    expect(replyState("all", ["bia@y.com", "caio@z.com"], ["bia@y.com"])).toEqual({ mode: "all", cc: ["bia@y.com"] });
    expect(replyState("all", ["caio@z.com"], [])).toEqual({ mode: "all", cc: ["caio@z.com"] });
    expect(replyState("all", [], [])).toEqual({ mode: "reply", cc: [] });
    expect(replyState("reply", ["bia@y.com"], [])).toEqual({ mode: "reply", cc: [] });
  });

  it("saved reply variables and insertion", () => {
    const vars = replyVars({ contact: { email: "marina@cliente.test", name: "Marina Costa" }, mailbox: { name: "support", displayName: "Atendimento" }, agent: "Bia Santos", number: 9 });
    expect(fillSavedReply("Olá, {primeiro_nome}! Aqui é {agente}, da {caixa} (#{numero}). {pedido}", vars)).toBe("Olá, Marina! Aqui é Bia Santos, da Atendimento (#9). {pedido}");
    expect(insertText("", "Oi")).toBe("Oi");
    expect(insertText("Linha\n\n", "Oi")).toBe("Linha\n\nOi");
  });

  it("the signature's suggested start: name, and the mailbox's name for its own", () => {
    expect(suggestedSignature("Bia Santos")).toBe("Bia Santos");
    expect(suggestedSignature("Bia Santos", { name: "support", displayName: "Atendimento" })).toBe("Bia Santos\nAtendimento");
    expect(suggestedSignature(null, { name: "support", displayName: null })).toBe("support");
  });
});

describe("signature autosave", () => {
  it("saves after the pause; leaving or the background save what waits; blank waits, and left blank deletes", () => {
    vi.useFakeTimers();
    const save = vi.fn(async () => {});
    const remove = vi.fn(async () => {});
    const s = createSignatureSaver({ save, remove, delay: 700 });
    s.edit("Bia");
    vi.advanceTimersByTime(699);
    expect(save).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(save).toHaveBeenLastCalledWith("Bia");

    // Left before the pause ran out: saved then.
    s.edit("Bia Santos");
    s.leave();
    expect(save).toHaveBeenLastCalledWith("Bia Santos");
    vi.advanceTimersByTime(1000);
    expect(save).toHaveBeenCalledTimes(2);

    // Blank: the background does not delete it (being retyped), leaving does.
    s.edit("");
    s.flush();
    expect(remove).not.toHaveBeenCalled();
    s.leave();
    expect(remove).toHaveBeenCalledOnce();

    // Turned off: nothing typed before is saved afterwards.
    s.edit("Bia S.");
    s.cancel();
    vi.advanceTimersByTime(1000);
    s.leave();
    expect(save).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });
});

describe("drafts offline (optimistic)", () => {
  function store(init: Array<[Record<string, unknown>, Draft[]]>) {
    const key = (fn: string, a: unknown) => `${fn}|${JSON.stringify(a ?? {})}`;
    const m = new Map(init.map(([a, v]) => [key("inbox:drafts", a), { fn: "inbox:drafts", args: a, v: v as unknown }]));
    const s: OptimisticLocalStore = {
      getQuery: (fn: any, ...rest: any[]) => m.get(key(fn, rest[0]))?.v as any,
      setQuery: (fn: any, a: any, v: any) => void m.set(key(fn, a), { fn, args: a, v }),
      updateQuery: (fn: any, a: any, f: (cur: any) => any) => {
        const e = m.get(key(fn, a));
        if (e && e.v !== undefined) m.set(key(fn, a), { fn, args: a, v: f(e.v) });
      },
      getAllQueries: (fn: any) => [...m.values()].filter((e) => e.fn === fn).map((e) => ({ args: e.args as any, value: e.v as any })),
    };
    return { s, get: (a: Record<string, unknown>) => m.get(key("inbox:drafts", a))!.v as Draft[] };
  }
  const up = inboxOptimisticUpdates(() => 50);
  let calls = 0;
  const rec = () => ({ mid: `m${++calls}` }) as PendingMutationRecord;

  it("a save shows in the thread's and the member's drafts (upsert by thread and kind); a send with draftId drops it", () => {
    const st = store([
      [{ threadId: "t1" }, []],
      [{}, []],
      [{ threadId: "t2" }, []],
    ]);
    up["inbox:saveDraft"]!(st.s, { kind: "reply", threadId: "t1", text: "Oi" }, rec());
    up["inbox:saveDraft"]!(st.s, { kind: "reply", threadId: "t1", text: "Oi, Marina" }, rec());
    expect(st.get({ threadId: "t1" })).toMatchObject([{ kind: "reply", text: "Oi, Marina", updatedAt: 50 }]);
    expect(st.get({})).toHaveLength(1);
    expect(st.get({ threadId: "t2" })).toEqual([]);
    const id = st.get({ threadId: "t1" })[0]!._id;
    up["inbox:note"]!(st.s, { threadId: "t1", text: "nota", draftId: id }, rec());
    expect(st.get({ threadId: "t1" })).toEqual([]);
    expect(st.get({})).toEqual([]);
    up["inbox:saveDraft"]!(st.s, { kind: "compose", mailbox: "support", text: "a" }, rec());
    up["inbox:saveDraft"]!(st.s, { kind: "compose", mailbox: "support", text: "b" }, rec());
    expect(st.get({})).toHaveLength(2);
    up["inbox:deleteDraft"]!(st.s, { id: st.get({})[0]!._id }, rec());
    expect(st.get({})).toHaveLength(1);
  });

  it("a send before the first save was answered takes that row, not another message's", () => {
    const st = store([[{}, []]]);
    const rows = () => st.get({}).map((d) => `${d.mailbox || d.kind}:${d.text}`).sort();
    for (const [mailbox, text] of [["support", "a"], ["support", "b"], ["privacy", "a"]]) up["inbox:saveDraft"]!(st.s, { kind: "compose", mailbox, text }, rec());
    for (const kind of ["note", "reply"] as const) up["inbox:saveDraft"]!(st.s, { kind, threadId: "t1", text: "a" }, rec());
    up["inbox:saveDraft"]!(st.s, { id: "d9", kind: "compose", mailbox: "vendas", text: "a" }, rec());
    up["inbox:compose"]!(st.s, { mailbox: "support", to: ["ana@x.com"], subject: "", text: "a " }, rec());
    expect(rows()).toEqual(["note:a", "privacy:a", "reply:a", "support:b", "vendas:a"]);
    // A saved one goes by its id only.
    up["inbox:compose"]!(st.s, { mailbox: "vendas", to: ["ana@x.com"], subject: "", text: "a" }, rec());
    expect(rows()).toContain("vendas:a");
    up["inbox:note"]!(st.s, { threadId: "t2", text: "a" }, rec());
    expect(rows()).toContain("note:a");
    up["inbox:note"]!(st.s, { threadId: "t1", text: "a" }, rec());
    expect(rows()).toEqual(["privacy:a", "reply:a", "support:b", "vendas:a"]);
  });

  it("the first save's temporary row is replaced, not duplicated, once later saves and sends carry the real id", () => {
    const st = store([
      [{ threadId: "t1" }, []],
      [{}, []],
    ]);
    // Reply: the first save shows under a temporary id; the next one carries the server's id.
    up["inbox:saveDraft"]!(st.s, { kind: "reply", threadId: "t1", text: "Oi" }, rec());
    expect(st.get({ threadId: "t1" })[0]!._id.startsWith("optimistic:")).toBe(true);
    up["inbox:saveDraft"]!(st.s, { id: "d1", kind: "reply", threadId: "t1", text: "Oi, Marina" }, rec());
    expect(st.get({ threadId: "t1" })).toMatchObject([{ _id: "d1", text: "Oi, Marina" }]);
    expect(st.get({})).toHaveLength(1);
    // A note of the same thread is another draft.
    up["inbox:saveDraft"]!(st.s, { kind: "note", threadId: "t1", text: "interno" }, rec());
    expect(st.get({ threadId: "t1" })).toHaveLength(2);
    // Sent with the real id right after the first answer: the temporary row goes too.
    up["inbox:note"]!(st.s, { threadId: "t1", text: "interno", draftId: "d2" }, rec());
    expect(st.get({ threadId: "t1" }).map((d) => d.kind)).toEqual(["reply"]);

    // A new message: the save with its id replaces the newest temporary row of that mailbox, not another one.
    up["inbox:saveDraft"]!(st.s, { kind: "compose", mailbox: "privacy", text: "outro" }, rec());
    up["inbox:saveDraft"]!(st.s, { kind: "compose", mailbox: "support", text: "a" }, rec());
    up["inbox:saveDraft"]!(st.s, { id: "c1", kind: "compose", mailbox: "support", text: "ab" }, rec());
    const compose = () => st.get({}).filter((d) => d.kind === "compose");
    expect(compose().map((d) => [d._id.startsWith("optimistic:") ? "temp" : d._id, d.text])).toEqual([
      ["c1", "ab"],
      ["temp", "outro"],
    ]);
    up["inbox:saveDraft"]!(st.s, { id: "c1", kind: "compose", mailbox: "support", text: "abc" }, rec());
    expect(compose()).toHaveLength(2);
    // Sent with an id the cache does not know (its first save still under a temporary id): that row goes.
    up["inbox:saveDraft"]!(st.s, { kind: "compose", mailbox: "support", text: "novo" }, rec());
    up["inbox:compose"]!(st.s, { mailbox: "support", to: ["a@b.co"], subject: "", text: "novo", draftId: "c2" }, rec());
    expect(compose().map((d) => d.text)).toEqual(["abc", "outro"]);
  });
});

it("cancels queued sends without restoring another account's drafts", () => {
  const box = createOutbox();
  const fail = () => { throw new Error("old account callback"); };
  box.schedule({ kind: "compose", text: "draft" }, 5000, fail, fail);
  box.cancelAll();
  box.flushAll();
  expect(box.get()).toEqual([]);
});
