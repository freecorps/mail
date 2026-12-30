// The offline story of the mobile inbox, against the real mail service on the server engine and the app's real
// client stack (expo-sqlite storage over node:sqlite, local twins, optimistic updates by name):
//
// online: sign in, open the mailbox and a thread (rows replicated, `inbox:recent` keeps the rest) →
// cold start offline: thread list and thread from the device, FTS5 search (accents folded) →
// reply offline: shown at once (optimistic), queued in SQLite → restart offline: still shown →
// back online: sent once, server state converges, queue empty.
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import type { ConnectivityEvent, EmberClient } from "@freecorps/ember-react-native";
import { EmberProvider, useMutation, useQuery } from "@freecorps/ember-react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { useEffect, useMemo } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, type Draft, type Message, type SaveDraftArgs } from "../src/api";
import { createMailClient, type MailClientOptions } from "../src/client";
import { createDraftSaver, type DraftSaver } from "../src/model/draft-saver";
import { restoredResult, returned } from "../src/model/returned";
import { keepingFrom } from "../src/model/sent-from";
import { useThreadList } from "../src/model/threads";
import { setReplicaUser } from "../src/offline/replica";
import { useThread } from "../src/model/thread";
import { mailServer, tempDir } from "./mailServer";

const cleanups: Array<() => void> = [];
afterEach(() => {
  cleanup();
  for (const c of cleanups.splice(0)) c();
});

function makeClient(srv: ReturnType<typeof mailServer>, db: ReturnType<typeof tempDir>, online: boolean, more: Partial<MailClientOptions> = {}) {
  let emit: (e: ConnectivityEvent) => void = () => {};
  let isOnline = online;
  const client = createMailClient({
    url: "https://mail.test",
    WebSocket: srv.fake.WebSocket,
    fetch: srv.fake.fetch,
    auth: async () => "user:agent-1",
    heartbeat: false,
    backoff: { initialMs: 5, maxMs: 20 },
    connectivity: { isOnline: () => isOnline, subscribe: (e) => ((emit = e), () => {}) },
    openDatabaseSync: db.open,
    ...more,
  });
  cleanups.push(() => client.close());
  return {
    client,
    goOnline: () => {
      isOnline = true;
      emit("online");
    },
    goOffline: () => {
      isOnline = false;
      emit("offline");
    },
  };
}

function List({ query = "" }: { query?: string }) {
  const vm = useThreadList({ mailbox: "support", filter: "all", query });
  return <div data-testid={query ? "search" : "list"}>{vm.status === "ready" ? `${vm.source}|${vm.rows.map((r) => `${r.title}:${r.subject}`).join(",")}` : vm.status}</div>;
}

function ThreadView({ threadId, onVm }: { threadId: string; onVm?: (vm: ReturnType<typeof useThread>) => void }) {
  const vm = useThread(threadId);
  onVm?.(vm);
  return (
    <div data-testid="thread">
      {vm.status === "ready" ? `${vm.source}|${vm.thread?.status}|${vm.items.map((i) => `${i.message.direction}${i.pending ? "*" : ""}:${i.message.text}`).join(",")}` : vm.status}
    </div>
  );
}

const text = (id: string) => screen.getByTestId(id).textContent ?? "";

function ViewList({ view }: { view: "all" | "assigned" | "unread" | "waiting" }) {
  const vm = useThreadList({ view, filter: "all", query: "" });
  return <div data-testid={`view-${view}`}>{vm.status === "ready" ? `${vm.source}|${vm.rows.map((r) => r.title).join(",")}` : vm.status}</div>;
}

/** A reply's draft as the composers keep it: saved as it is typed, and taken from the lists. */
function DraftOf({ threadId, onSaver }: { threadId: string; onSaver(s: DraftSaver): void }) {
  const save = useMutation(api.inbox.saveDraft);
  const remove = useMutation(api.inbox.deleteDraft);
  const saver = useMemo(() => createDraftSaver({ save, remove: (id) => remove({ id }), delay: 0 }), [save, remove]);
  const drafts = useQuery(api.inbox.drafts, { threadId }) as Draft[] | undefined;
  const draft = drafts?.[0];
  useEffect(() => {
    if (draft) saver.adopt(draft._id, draft);
  }, [draft, saver]);
  onSaver(saver);
  return <div data-testid="draft">{drafts ? drafts.map((d) => `${d._id.startsWith("optimistic:") ? "*" : ""}${d.text}`).join(",") : "loading"}</div>;
}

describe("offline inbox (expo-sqlite + FTS5, real mail service)", () => {
  it("lists, opens and searches offline; a reply queued offline survives a restart and is sent once online", async () => {
    const srv = mailServer();
    srv.seed();
    const a = srv.inbound({ from: "ana@user.test", name: "Ana", subject: "Fatura errada", text: "O valor da fatura de março está errado." });
    srv.inbound({ from: "caio@user.test", name: "Caio", subject: "Pedido 42", text: "Meu pedido não chegou." });
    srv.inbound({ from: "eve@privacy.test", subject: "LGPD", text: "Quero meus dados.", mailbox: "privacy" });
    const db = tempDir();
    cleanups.push(db.cleanup);

    // 1. Online: the list and a thread from the server; their rows (and inbox:recent) go to the device.
    const c1 = makeClient(srv, db, true);
    render(
      <EmberProvider client={c1.client}>
        <List />
        <ThreadView threadId={a.threadId} />
      </EmberProvider>,
    );
    await waitFor(() => expect(text("list")).toBe("server|Caio:Pedido 42,Ana:Fatura errada"));
    await waitFor(() => expect(text("thread")).toMatch(/^server\|open\|inbound:O valor/));
    await waitFor(() => expect(srv.q("inbox:thread", { threadId: a.threadId }, "agent-1").thread.unreadCount).toBe(0)); // opened → read
    await waitFor(async () => expect((await c1.client.query(api.inbox.recent, { threads: 50 })).messages).toHaveLength(2));
    await c1.client.flushStorage();
    cleanup();
    c1.client.close();

    // 2. Cold start without a network: everything from the device's SQLite, search on FTS5 ("marco" finds "março").
    const c2 = makeClient(srv, db, false);
    let vm2: ReturnType<typeof useThread> | null = null;
    render(
      <EmberProvider client={c2.client}>
        <List />
        <List query="fatura marco" />
        <ThreadView threadId={a.threadId} onVm={(v) => (vm2 = v)} />
      </EmberProvider>,
    );
    await waitFor(() => expect(text("list")).toBe("local|Caio:Pedido 42,Ana:Fatura errada"));
    await waitFor(() => expect(text("search")).toBe("local|Ana:Fatura errada"));
    await waitFor(() => expect(text("thread")).toMatch(/^local\|open\|inbound:O valor/));

    // 3. Reply offline: visible at once (pending), thread "waiting", queued in SQLite.
    void vm2!.reply("Já corrigimos, desculpe!").catch(() => {});
    await waitFor(() => expect(text("thread")).toMatch(/^local\|waiting\|inbound:O valor.*,outbound\*:Já corrigimos, desculpe!$/));
    expect(c2.client.connectionState().pendingMutations).toBe(1);
    await c2.client.flushStorage();
    cleanup();
    c2.client.close();

    // 4. Restart, still offline: the queued reply is restored with its optimistic update (registered by name).
    const c3 = makeClient(srv, db, false);
    render(
      <EmberProvider client={c3.client}>
        <ThreadView threadId={a.threadId} />
      </EmberProvider>,
    );
    await waitFor(() => expect(text("thread")).toMatch(/outbound\*:Já corrigimos, desculpe!$/));
    expect(srv.q("inbox:thread", { threadId: a.threadId }, "agent-1").messages).toHaveLength(1); // nothing sent yet

    // 5. Back online: sent once, the server's thread replaces the optimistic one, the queue drains.
    c3.goOnline();
    await waitFor(() => expect(text("thread")).toMatch(/^server\|waiting\|inbound:O valor.*,outbound:Já corrigimos, desculpe!$/));
    await waitFor(() => expect(c3.client.connectionState().pendingMutations).toBe(0));
    const server = srv.q("inbox:thread", { threadId: a.threadId }, "agent-1");
    expect(server.messages.map((m: Message) => m.direction)).toEqual(["inbound", "outbound"]);
    expect(server.thread.status).toBe("waiting");
  });

  it("a reply queued offline, refused after a restart: its text comes back from the queue", async () => {
    const srv = mailServer();
    srv.seed();
    const { threadId } = srv.inbound({ from: "ana@user.test", subject: "Fatura", text: "Oi" });
    const db = tempDir();
    cleanups.push(db.cleanup);
    const c0 = makeClient(srv, db, true);
    await c0.client.query(api.inbox.thread, { threadId });
    await c0.client.flushStorage();
    c0.client.close();
    const c1 = makeClient(srv, db, false);
    const args = { threadId, text: "Até amanhã", cc: ["rui@user.test"], sendAt: Date.now() + 3_600_000, requestId: "r1" };
    void keepingFrom("r1", { mailbox: "support", contact: "ana@user.test", subject: "Fatura" }, () => c1.client.mutation(api.inbox.reply, args)).catch(() => {});
    await c1.client.flushStorage();
    // Queued is not answered: where it was written from is still kept.
    expect(c1.client.connectionState().pendingMutations).toBe(1);
    expect((await AsyncStorage.getAllKeys()).filter((k) => k.includes("sent-from"))).toHaveLength(1);
    // Closed by the system: nothing of that process runs any more.
    vi.spyOn(AsyncStorage, "removeItem").mockResolvedValueOnce();
    c1.client.close();

    // Meanwhile a colleague deletes the conversation.
    srv.m("@email/lib:deleteThread", { threadId });
    const c2 = makeClient(srv, db, false, {
      // (The real token is a JWT, whose subject the client records; this one is not.)
      onRestoredMutationResult: (m, r) => void restoredResult({ ...m, identity: { subject: "agent-1" } }, r),
    });
    c2.goOnline();
    await waitFor(() => expect(returned.get()).toHaveLength(1));
    expect(returned.get()[0]).toMatchObject({
      owner: "agent-1",
      notice: { body: "compose.threadGone" },
      compose: { refused: true, mailbox: "support", to: ["ana@user.test"], cc: ["rui@user.test"], subject: "Re: Fatura", text: "Até amanhã" },
    });
    expect(returned.get()[0]!.params).toEqual({ mailbox: "support" });
    returned.clear();
  });

  const ends = {
    "Manter rascunho": (s: DraftSaver) => void s.close(),
    Desfazer: (s: DraftSaver) => (void s.flush(), s.pause()),
    send: (s: DraftSaver, reply: () => Promise<unknown>) => (void s.flush(), s.pause(), void reply().catch(() => {}), s.sent(s.id())),
    schedule: (s: DraftSaver, reply: (sendAt: number) => Promise<unknown>) => {
      void s.flush();
      const { release } = s.detach();
      void reply(Date.now() + 3_600_000).then(release, () => {});
    },
    Descartar: (s: DraftSaver) => void s.discard(),
  };
  /** A conversation with no draft, offline from here on. `composer` opens one over it (closing the one before). */
  async function draftOffline(before?: string) {
    const srv = mailServer();
    srv.seed();
    const { threadId } = srv.inbound({ from: "ana@user.test", subject: "Fatura", text: "Oi" });
    const db = tempDir();
    cleanups.push(db.cleanup);
    const c = makeClient(srv, db, true);
    let saver!: DraftSaver;
    let last = "";
    let sends = 0;
    const update = (t: string) => saver.update({ kind: "reply", threadId, text: (last = t), cc: [], attachments: [] });
    const reply = (sendAt?: number) => c.client.mutation(api.inbox.reply, { threadId, text: last, requestId: `r${++sends}`, ...(sendAt ? { sendAt } : {}) });
    const composer = () => {
      cleanup();
      render(
        <EmberProvider client={c.client}>
          <DraftOf threadId={threadId} onSaver={(s) => (saver = s)} />
        </EmberProvider>,
      );
    };
    composer();
    await waitFor(() => expect(text("draft")).toBe(""));
    if (before) {
      update(before);
      await waitFor(() => expect(text("draft")).toBe(before));
    }
    act(() => c.goOffline());
    await waitFor(() => expect(c.client.connectionState().connected).toBe(false));
    return {
      composer,
      type: async (t: string) => {
        update(t);
        await waitFor(() => expect(text("draft")).toBe(`*${t}`));
      },
      emptied: async () => {
        update("");
        await waitFor(() => expect(text("draft")).toBe(""));
      },
      /** Typed and not saved yet. */
      typing: update,
      send: (t: string) => ((last = t), reply()),
      end: (how: keyof typeof ends) => act(async () => ends[how](saver, reply)),
      /** Back online: what the server, then this device, has. */
      reconnected: async (expected: string) => {
        c.goOnline();
        await waitFor(() => expect(c.client.connectionState().pendingMutations).toBe(0));
        await new Promise((r) => setTimeout(r, 20));
        await waitFor(() => expect(c.client.connectionState().pendingMutations).toBe(0));
        const d = srv.q("inbox:drafts", { threadId }, "agent-1") as Draft[];
        expect(d.map((x) => x.text).join(",")).toBe(expected);
        await waitFor(() => expect(text("draft")).toBe(expected));
      },
    };
  }

  it.each(["Manter rascunho", "Desfazer"] as const)("a first draft with no answer yet, then more words, %s: kept whole, at once", async (how) => {
    const d = await draftOffline();
    await d.type("Antes um");
    d.typing("Antes um dois");
    await d.end(how);
    await waitFor(() => expect(text("draft")).toBe("*Antes um dois"));
    await d.reconnected("Antes um dois");
  });

  it.each(["send", "schedule", "Descartar"] as const)("a first draft with no answer yet, then more words, %s: nothing left, now or later", async (how) => {
    const d = await draftOffline();
    await d.type("Antes um");
    d.typing("Antes um dois");
    await d.end(how);
    await waitFor(() => expect(text("draft")).toBe(""));
    await d.reconnected("");
  });

  it.each(["send", "schedule", "Descartar"] as const)("written in one composer, reopened in another, %s: nothing left", async (how) => {
    const d = await draftOffline();
    await d.type("Oi");
    await d.end("Manter rascunho");
    d.composer();
    await waitFor(() => expect(text("draft")).toBe("*Oi"));
    await d.end(how);
    await waitFor(() => expect(text("draft")).toBe(""));
    await d.reconnected("");
  });

  it.each(["send", "schedule", "Descartar"] as const)("%s, then a second reply in the same conversation: its draft stays", async (how) => {
    for (const other of [true, false]) {
      const d = await draftOffline();
      await d.type("Primeira");
      await d.end(how);
      if (other) d.composer();
      // The same bar goes on after a send; a discarded composer does not.
      else if (how === "Descartar") continue;
      await waitFor(() => expect(text("draft")).toBe(""));
      if (other) await d.type("Segunda");
      else d.typing("Segunda");
      await d.end("Manter rascunho");
      await d.reconnected("Segunda");
    }
  });

  it.each(["send", "schedule", "Descartar"] as const)("emptied, then written again, %s: nothing left", async (how) => {
    const d = await draftOffline("Velho");
    await d.emptied();
    d.typing("Novo");
    await d.end(how);
    await d.reconnected("");
  });

  it("what a closed composer still had to save or delete never touches a newer message", async () => {
    const d = await draftOffline();
    await d.type("Primeira");
    await d.end("send");
    d.typing("Segunda");
    await d.end("Manter rascunho");
    d.composer();
    await d.type("Terceira");
    await d.reconnected("Terceira");

    const e = await draftOffline();
    await e.type("Oi");
    e.typing("");
    await e.end("Manter rascunho");
    e.composer();
    await e.type("Nova");
    await e.reconnected("Nova");
  });

  it("the next reply is already written when the one before goes out: it stays in the lists", async () => {
    const d = await draftOffline();
    await d.type("Segunda");
    await act(async () => void d.send("Primeira").catch(() => {}));
    expect(text("draft")).toBe("*Segunda");
    await act(async () => void d.send("Segunda").catch(() => {}));
    expect(text("draft")).toBe("");
  });

  it("views offline: the cross-mailbox lists come from the replica, assigned to the signed-in member", async () => {
    const srv = mailServer();
    srv.seed();
    const a = srv.inbound({ from: "ana@user.test", name: "Ana", subject: "Fatura errada", text: "O valor está errado." });
    srv.inbound({ from: "eve@privacy.test", name: "Eve", subject: "LGPD", text: "Quero meus dados.", mailbox: "privacy" });
    srv.m("admin:upsertMember", { userId: "agent-1", name: "Bia", mailboxes: ["support", "privacy"] });
    srv.m("@email/lib:assign", { threadId: a.threadId, assignee: "agent-1", assigneeName: "Agent One" });
    const db = tempDir();
    cleanups.push(db.cleanup, () => setReplicaUser(null));

    // Online: the views from the server; inbox:recent replicates the threads.
    const c1 = makeClient(srv, db, true);
    render(
      <EmberProvider client={c1.client}>
        <ViewList view="all" />
      </EmberProvider>,
    );
    await waitFor(() => expect(text("view-all")).toBe("server|Eve,Ana"));
    await waitFor(async () => expect((await c1.client.query(api.inbox.recent, { threads: 50 })).threads).toHaveLength(2));
    await c1.client.flushStorage();
    cleanup();
    c1.client.close();

    // Cold start offline: the same views from the device; "assigned" knows who is signed in from the session.
    setReplicaUser("agent-1");
    const c2 = makeClient(srv, db, false);
    render(
      <EmberProvider client={c2.client}>
        <ViewList view="all" />
        <ViewList view="assigned" />
        <ViewList view="unread" />
      </EmberProvider>,
    );
    await waitFor(() => expect(text("view-all")).toBe("local|Eve,Ana"));
    await waitFor(() => expect(text("view-assigned")).toBe("local|Ana"));
    await waitFor(() => expect(text("view-unread")).toBe("local|Eve,Ana"));
  });
});
