// The mail app on workerd (Miniflare): the SDK against the HTTP API (keys, idempotency, sends through the simulated
// send_email binding), Email Service events through the component's real local queue, inbound mail through the
// Worker's email() handler (postal-mime, attachments in R2, threads, auto-reply, push hook), the inbox API and the
// members-only reactive queries.
import { createExecutionContext, createMessageBatch, env, getQueueResult, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { composeApp, EmberError } from "@freecorps/ember-server";
import { noteMentions } from "@freecorps/mail-core";
import { withoutFileLinks } from "@freecorps/mail-email-html/compose";
import { EmberMail, verifyWebhook } from "@freecorps/mail-sdk";
import worker from "./worker.ts";
import { errorResponse } from "../src/api.ts";
import { addDomain, removeDomain, resolveAccountId } from "../src/operator.ts";
import { app, functions, http, schema } from "../src/app.ts";

const BASE = "http://mail.test";
const f = ((url: string, init?: RequestInit) => SELF.fetch(url, init)) as typeof fetch;
const admin = new EmberMail("admin-secret", { baseUrl: BASE, fetch: f });

async function until<T>(get: () => Promise<T>, ok: (v: T) => boolean, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await get();
    if (ok(v) || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** The HTTP API with the admin token: status and JSON body. */
const fetch_ = async (path: string, method: string, body?: unknown) => {
  const r = await SELF.fetch(`${BASE}${path}`, { method, headers: { authorization: "Bearer admin-secret", ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: r.status, body: (await r.json()) as any };
};

const call = async (kind: "query" | "mutation" | "action", fn: string, args: unknown, token?: string) => {
  const r = await SELF.fetch(`${BASE}/api/${kind}`, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify({ fn, args, shard: "global:main" }) });
  return (await r.json()) as any;
};

const event = (type: string, messageId: string, eventId: string, payload: Record<string, unknown> = {}) => ({
  type: `cf.email.sending.message.${type}`,
  source: { type: "email.sending", zoneId: "z", domain: "acme.test" },
  payload: { eventId, messageId, sender: "hello@acme.test", recipient: "ana@user.test", terminal: type !== "deferred", ...payload },
  metadata: { accountId: "acc", eventSubscriptionId: "s", eventSchemaVersion: 1, eventTimestamp: new Date().toISOString() },
});

function inbound(from: string, to: string, raw: string) {
  const bytes = new TextEncoder().encode(raw);
  const out = { rejected: null as string | null };
  const msg = {
    from,
    to,
    headers: new Headers(),
    raw: new Response(bytes).body!,
    rawSize: bytes.length,
    setReject: (r: string) => void (out.rejected = r),
    forward: async () => ({}),
    reply: async () => ({}),
  };
  return { msg, out };
}

const mime = (o: { from: string; to: string; subject: string; text: string; id: string; extra?: string[] }) =>
  [
    "Authentication-Results: mx.cloudflare.net; dkim=pass header.d=user.test; dmarc=pass header.from=user.test; spf=pass",
    `From: ${o.from}`,
    `To: ${o.to}`,
    `Subject: ${o.subject}`,
    `Message-ID: <${o.id}>`,
    ...(o.extra ?? []),
    "MIME-Version: 1.0",
    'Content-Type: multipart/mixed; boundary="xx"',
    "",
    "--xx",
    "Content-Type: text/plain; charset=utf-8",
    "",
    o.text,
    "--xx",
    'Content-Type: application/pdf; name="invoice.pdf"',
    'Content-Disposition: attachment; filename="invoice.pdf"',
    "Content-Transfer-Encoding: base64",
    "",
    btoa("%PDF-1.4 fake"),
    "--xx--",
    "",
  ].join("\r\n");

describe("mail app", () => {
  it("returns the shard's retry delay during a deploy without exposing the function name", async () => {
    const r = errorResponse(new EmberError("Unavailable", "Function admin:writeMailbox is not in this version", { reason: "deploying", retryAfterMs: 2500 }));
    expect(r.status).toBe(503);
    expect(r.headers.get("retry-after")).toBe("3");
    expect(await r.json()).toEqual({ statusCode: 503, name: "service_unavailable", message: "Deployment in progress. Try again later." });
  });

  let sender: EmberMail;

  it("bootstrap: admin token creates keys; keys are hashed and scoped", async () => {
    expect((await call("mutation", "testing:seedDomain", { name: "acme.test" })).ok).toBe(true);
    const k = await admin.apiKeys.create({ name: "app", permission: "sending_access", project: "acme" });
    expect(k.error).toBeNull();
    expect(k.data!.token).toMatch(/^em_[0-9a-f]{8}_/);
    sender = new EmberMail(k.data!.token, { baseUrl: BASE, fetch: f });
    const list = await admin.apiKeys.list();
    expect(JSON.stringify(list.data)).not.toContain(k.data!.token); // only the prefix is ever shown
    expect((await sender.domains.list()).error).toMatchObject({ statusCode: 403, name: "restricted_api_key" });
    // A malformed domain is a validation error (422), not a 500.
    for (const name of ["not a domain!", "nodot", "-bad-.test"]) expect((await admin.domains.create({ name })).error).toMatchObject({ statusCode: 422, name: "validation_error" });
    expect((await new EmberMail("em_nope_x", { baseUrl: BASE, fetch: f }).emails.get("x")).error).toMatchObject({ statusCode: 401 });
  });

  it("invalid keys are limited per address: past the limit a 429 with retry-after, on a route and on /mcp; valid keys and other addresses go on", async () => {
    const from = (ip: string, path: string, token: string) => SELF.fetch(`${BASE}${path}`, { method: path === "/mcp" ? "POST" : "GET", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "cf-connecting-ip": ip }, ...(path === "/mcp" ? { body: "{}" } : {}) });
    for (const [path, ip, other] of [["/api-keys", "192.0.2.1", "192.0.2.2"], ["/mcp", "192.0.2.3", "192.0.2.4"]] as const) {
      // 30 a minute (ember/limits.ts), one more every 2 s: 60 at once are past it on a slow machine too.
      const statuses = (await Promise.all(Array.from({ length: 60 }, () => from(ip, path, "em_nope_x")))).map((r) => r.status);
      expect(statuses.filter((s) => s === 401).length).toBeGreaterThanOrEqual(30);
      expect(new Set(statuses)).toEqual(new Set([401, 429]));
      let r = await from(ip, path, "em_nope_x");
      for (let i = 0; r.status === 401 && i < 30; i++) r = await from(ip, path, "em_nope_x"); // a token that came back since
      expect(r.status).toBe(429);
      const wait = Number(r.headers.get("retry-after"));
      expect(Number.isInteger(wait) && wait >= 1 && wait <= 2).toBe(true);
      expect(await r.json()).toMatchObject({ statusCode: 429, name: "rate_limit_exceeded" });
      // The same address with a valid key is served ("{}" is no MCP message, so /mcp answers it 400).
      expect((await from(ip, path, "admin-secret")).status).toBe(path === "/mcp" ? 400 : 200);
      expect((await from(other, path, "em_nope_x")).status).toBe(401);
    }
  });

  it("emails.send → Email Service (simulated binding) → sent; Idempotency-Key replays; unknown domains refused", async () => {
    const r = await sender.emails.send({ from: "Acme <hello@acme.test>", to: "ana@user.test", subject: "Hi", html: "<p>Hello</p>", tags: [{ name: "kind", value: "welcome" }] }, { idempotencyKey: "welcome-ana" });
    expect(r.error).toBeNull();
    const again = await sender.emails.send({ from: "Acme <hello@acme.test>", to: "someone-else@user.test", subject: "x", text: "x" }, { idempotencyKey: "welcome-ana" });
    expect(again.data!.id).toBe(r.data!.id);
    const sent = await until(() => sender.emails.get(r.data!.id), (x) => x.data?.last_event === "sent");
    expect(sent.data).toMatchObject({ object: "email", from: "Acme <hello@acme.test>", to: ["ana@user.test"], subject: "Hi", html: "<p>Hello</p>", last_event: "sent", tags: [{ name: "kind", value: "welcome" }] });
    expect((await sender.emails.send({ from: "x@other.test", to: "a@b.test", subject: "s", text: "t" })).error).toMatchObject({ statusCode: 403, name: "invalid_from_address" });
    expect((await sender.emails.send({ from: "x@acme.test", to: "not-an-address", subject: "s", text: "t" })).error).toMatchObject({ statusCode: 422 });
  });

  it("bodies are read up to a limit: 1 MiB, 40 MiB for a send; past it a 413 before anything runs", async () => {
    const post = (path: string, raw: string) => SELF.fetch(`${BASE}${path}`, { method: "POST", headers: { authorization: "Bearer admin-secret", "content-type": "application/json" }, body: raw });
    const big = JSON.stringify({ name: "x".repeat(1024 * 1024), permission: "full_access" });
    const r = await post("/api-keys", big);
    expect(r.status).toBe(413);
    expect(await r.json()).toMatchObject({ statusCode: 413, name: "payload_too_large" });
    expect((await admin.apiKeys.list()).data!.data.some((k) => k.name.length > 1000)).toBe(false);
    // A send takes more than 1 MiB (a 2 MiB attachment, base64).
    const content = btoa(Array.from({ length: 2 * 1024 * 1024 }, (_, i) => String.fromCharCode(i % 251)).join(""));
    const sent = await sender.emails.send({ from: "hello@acme.test", to: "big@user.test", subject: "Big", text: "x", attachments: [{ filename: "big.bin", content }] });
    expect(sent.error).toBeNull();
    // Past 40 MiB it is refused unread (content-length).
    const huge = await SELF.fetch(`${BASE}/emails`, { method: "POST", headers: { authorization: "Bearer admin-secret", "content-type": "application/json", "content-length": String(41 * 1024 * 1024) }, body: "{}" });
    expect(huge.status).toBe(413);
  });

  it("batch, scheduled + cancel, templates", async () => {
    const b = await sender.batch.send([
      { from: "hello@acme.test", to: "a1@user.test", subject: "1", text: "1" },
      { from: "hello@acme.test", to: "a2@user.test", subject: "2", text: "2" },
    ]);
    expect(b.data!.data).toHaveLength(2);
    const later = await sender.emails.send({ from: "hello@acme.test", to: "a3@user.test", subject: "later", text: "x", scheduled_at: new Date(Date.now() + 3_600_000).toISOString() });
    expect((await sender.emails.get(later.data!.id)).data!.last_event).toBe("scheduled");
    expect((await sender.emails.cancel(later.data!.id)).error).toBeNull();
    expect((await sender.emails.get(later.data!.id)).data!.last_event).toBe("canceled");

    const owner = await admin.apiKeys.create({ name: "owner", permission: "full_access", project: "acme" });
    const full = new EmberMail(owner.data!.token, { baseUrl: BASE, fetch: f });
    expect((await full.templates.create({ name: "welcome", subject: "Welcome {{name}}", html: "<p>Hi <b>{{name}}</b></p>", layout: { brand: "Acme" } })).error).toBeNull();
    const t = await sender.emails.send({ from: "hello@acme.test", to: "a4@user.test", template: { name: "welcome", data: { name: "Ana" } } });
    const done = await until(() => sender.emails.get(t.data!.id), (x) => x.data?.last_event === "sent");
    expect(done.data!.subject).toBe(""); // rendered at delivery; the row keeps the template
  });

  it("delivery events from the component's queue: delivered, duplicate, bounce → suppression", async () => {
    const r = await sender.emails.send({ from: "hello@acme.test", to: "ana@user.test", subject: "events", text: "x" });
    const sent = await until(() => sender.emails.get(r.data!.id), (x) => x.data?.last_event === "sent");
    const mid = sent.data!.message_id!;
    expect(mid).toBeTruthy();
    const batch = createMessageBatch("ember-mail-test-email-events", [
      { id: "q1", timestamp: new Date(), attempts: 1, body: event("delivered", mid, "ev-1") },
      { id: "q2", timestamp: new Date(), attempts: 1, body: event("delivered", mid, "ev-1") }, // duplicate
      { id: "q3", timestamp: new Date(), attempts: 1, body: { hello: "not an event" } as any },
    ]);
    const ctx = createExecutionContext();
    await worker.queue(batch as never, env as never, ctx);
    const res = await getQueueResult(batch, ctx);
    expect(res.explicitAcks.sort()).toEqual(["q1", "q2", "q3"]);
    expect((await sender.emails.get(r.data!.id)).data!.last_event).toBe("delivered");
    expect((await sender.emails.events(r.data!.id)).data!.data).toMatchObject([{ id: "ev-1", type: "delivered", duplicates: 1, terminal: true }]);

    // A hard bounce of another email suppresses the address for the project.
    const b = await sender.emails.send({ from: "hello@acme.test", to: "gone@user.test", subject: "bounce", text: "x" });
    const bs = await until(() => sender.emails.get(b.data!.id), (x) => x.data?.last_event === "sent");
    // Through the real local queue this time (producer binding → consumer → component handler).
    await env.EMBER_Q_EMAIL_EVENTS.send(event("bounced", bs.data!.message_id!, "ev-2", { recipient: "gone@user.test", bounce: { type: "hard", reason: "550 no such user" } }));
    await until(() => sender.emails.get(b.data!.id), (x) => x.data?.last_event === "bounced");
    const again = await sender.emails.send({ from: "hello@acme.test", to: "gone@user.test", subject: "again", text: "x" });
    expect((await sender.emails.get(again.data!.id)).data!.last_event).toBe("suppressed");
  });

  it("GET /emails lists the project's emails newest first, filtered by tag, status, recipient and time, page by page", async () => {
    const tagged = async (n: number, to: string) => (await sender.emails.send({ from: "hello@acme.test", to, subject: `list ${n}`, text: "x", tags: [{ name: "order", value: String(n) }] })).data!.id;
    const a = await tagged(1, "ana@user.test");
    const b = await tagged(2, "bia@user.test");
    const c = await tagged(3, "ana@user.test");
    const all = (await sender.emails.list({ tag: "order" })).data!;
    expect(all.data.map((e) => e.id)).toEqual([c, b, a]);
    expect((await sender.emails.list({ tag: "order:2" })).data!.data.map((e) => e.id)).toEqual([b]);
    expect((await sender.emails.list({ tag: "order", to: "ANA@user.test" })).data!.data.map((e) => e.id)).toEqual([c, a]);
    // Paging: two by two, nothing skipped or repeated.
    const first = (await sender.emails.list({ tag: "order", limit: 2 })).data!;
    expect(first.data.map((e) => e.id)).toEqual([c, b]);
    expect(first.has_more).toBe(true);
    const second = (await sender.emails.list({ tag: "order", limit: 2, cursor: first.next_cursor! })).data!;
    expect(second.data.map((e) => e.id)).toEqual(expect.arrayContaining([a]));
    expect(second.data.map((e) => e.id)).not.toContain(b);
    // Time and status filters; a bad date is a 422; another project's key sees none of them.
    expect((await sender.emails.list({ tag: "order", since: new Date(Date.now() + 60_000) })).data!.data).toEqual([]);
    expect((await sender.emails.list({ tag: "order", status: "canceled" })).data!.data).toEqual([]);
    expect((await sender.emails.list({ since: "not a date" })).error).toMatchObject({ statusCode: 422 });
    const other = (await admin.apiKeys.create({ name: "other", permission: "sending_access", project: "else" })).data!.token;
    const elsewhere = new EmberMail(other, { baseUrl: BASE, fetch: f });
    expect((await elsewhere.emails.list({ tag: "order" })).data!.data).toEqual([]);
  });

  it("inbound: email() → mailbox thread (attachment in R2), auto-reply sent, unknown addresses rejected", async () => {
    expect((await admin.inbox.upsertMailbox({ name: "support", address: "support@acme.test", display_name: "Acme Support", auto_reply: { subject: "Re: {{subject}} [#{{number}}]", text: "Hi {{name}}, ticket #{{number}} is open." } })).error).toBeNull();
    expect((await admin.inbox.upsertMailbox({ name: "privacy", address: "privacy@acme.test" })).error).toBeNull();
    const m = inbound("ana@user.test", "support@acme.test", mime({ from: '"Ana" <ana@user.test>', to: "support@acme.test", subject: "Invoice wrong", text: "My invoice total is wrong.", id: "in-1@user.test" }));
    await worker.email(m.msg as never, env as never, createExecutionContext());
    expect(m.out.rejected).toBeNull();
    const nope = inbound("ana@user.test", "sales@acme.test", mime({ from: "ana@user.test", to: "sales@acme.test", subject: "x", text: "x", id: "in-2@user.test" }));
    await worker.email(nope.msg as never, env as never, createExecutionContext());
    expect(nope.out.rejected).toBe("Address not found");

    const inbox = await admin.apiKeys.create({ name: "agent", permission: "inbox", project: "acme" });
    const agent = new EmberMail(inbox.data!.token, { baseUrl: BASE, fetch: f });
    const boxes = await agent.inbox.mailboxes();
    expect(boxes.data!.data.find((b) => b.name === "support")).toMatchObject({ unread: 1, threads: 1 });
    const threads = await agent.inbox.threads({ mailbox: "support" });
    const t = threads.data!.page[0]!;
    expect(t).toMatchObject({ number: 1, subject: "Invoice wrong", contact: "ana@user.test", status: "open", unreadCount: 1 });
    const full = await agent.inbox.thread(t._id);
    const msg = full.data!.messages[0] as any;
    expect(msg).toMatchObject({ direction: "inbound", text: "My invoice total is wrong.", auth: { dkim: "pass", dmarc: "pass" } });
    expect(msg.attachments).toMatchObject([{ filename: "invoice.pdf", contentType: "application/pdf" }]);
    const stored = await env.EMBER_FILES.list();
    expect(stored.objects.length).toBeGreaterThanOrEqual(2); // the raw .eml and the PDF
    // Search (searchIndex on the component's messages table).
    expect((await agent.inbox.search("invoice", "support")).data!.data).toMatchObject([{ threadId: t._id }]);
    // Reply from the inbox: threaded, then waiting.
    const reply = await agent.inbox.reply(t._id, "Fixed, sorry!", "agent-1");
    expect(reply.error).toBeNull();
    expect((await agent.inbox.thread(t._id)).data!.thread.status).toBe("waiting");
    // ?limit= is validated: a number is capped at 100, garbage is a 422 (not a 500 from NaN).
    const page = async (limit: string) => SELF.fetch(`${BASE}/inbox/threads?mailbox=support&limit=${limit}`, { headers: { authorization: `Bearer ${inbox.data!.token}` } });
    expect((await page("500")).status).toBe(200);
    expect(((await (await page("1")).json()) as any).page).toHaveLength(1);
    for (const bad of ["abc", "0", "-3", "2.5"]) {
      const res = await page(bad);
      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({ name: "validation_error" });
    }
    // An inbox key cannot send arbitrary email.
    expect((await agent.emails.send({ from: "hello@acme.test", to: "x@user.test", subject: "s", text: "t" })).error).toMatchObject({ statusCode: 403 });
  });

  it("members-only reactive queries for the mobile client; push device registration", async () => {
    expect((await admin.inbox.addMember({ user_id: "agent-1", mailboxes: ["support"], name: "Agent One" })).error).toBeNull();
    expect((await call("query", "inbox:mailboxes", {})).error.message).toMatch(/unauthenticated/);
    expect((await call("query", "inbox:mailboxes", {}, "user:stranger")).error.message).toMatch(/not a member/);
    const boxes = await call("query", "inbox:mailboxes", {}, "user:agent-1");
    expect(boxes.value.map((b: any) => b.name)).toEqual(["support"]);
    expect((await call("query", "inbox:threads", { mailbox: "privacy" }, "user:agent-1")).error.message).toMatch(/no access/);
    const threads = await call("query", "inbox:threads", { mailbox: "support" }, "user:agent-1");
    expect(threads.value.page.length).toBe(1);
    expect((await call("mutation", "inbox:registerDevice", { token: "ExponentPushToken[abc]", platform: "ios" }, "user:agent-1")).ok).toBe(true);
    expect((await call("mutation", "inbox:markRead", { threadId: threads.value.page[0]._id }, "user:agent-1")).ok).toBe(true);
    expect((await call("query", "inbox:mailboxes", {}, "user:agent-1")).value[0].unread).toBe(0);
  });

  it("mobile inbox: me, members, mark unread, assign, attachments, compose, recent (complete documents)", async () => {
    expect((await admin.inbox.addMember({ user_id: "agent-2", mailboxes: ["privacy"], name: "Agent Two" })).error).toBeNull();
    expect((await call("query", "inbox:me", {})).value).toBeNull();
    expect((await call("query", "inbox:me", {}, "user:stranger")).value).toMatchObject({ member: false, mailboxes: [] });
    expect((await call("query", "inbox:me", {}, "user:agent-1")).value).toMatchObject({ member: true, name: "Agent One", mailboxes: ["support"] });
    expect((await call("query", "inbox:members", { mailbox: "support" }, "user:agent-1")).value).toEqual([{ userId: "agent-1", name: "Agent One" }]);

    const t = (await call("query", "inbox:threads", { mailbox: "support" }, "user:agent-1")).value.page[0];
    expect((await call("mutation", "inbox:markUnread", { threadId: t._id }, "user:agent-1")).ok).toBe(true);
    expect((await call("query", "inbox:mailboxes", {}, "user:agent-1")).value[0].unread).toBe(1);
    // Only members who can see the mailbox can be assigned.
    expect((await call("mutation", "inbox:assign", { threadId: t._id, userId: "agent-2" }, "user:agent-1")).error.message).toMatch(/cannot see/);
    expect((await call("mutation", "inbox:assign", { threadId: t._id, userId: "agent-1" }, "user:agent-1")).ok).toBe(true);
    expect((await call("query", "inbox:thread", { threadId: t._id }, "user:agent-1")).value.thread).toMatchObject({ assignee: "agent-1", assigneeName: "Agent One" });
    // Signed download URLs of the attachments, by file id (the thread keeps returning complete documents).
    const full = (await call("query", "inbox:thread", { threadId: t._id }, "user:agent-1")).value;
    const file = full.messages[0].attachments[0].file;
    const urls = (await call("query", "inbox:attachments", { threadId: t._id }, "user:agent-1")).value;
    expect(typeof urls[file]).toBe("string");
    const original = { threadId: t._id, messageId: full.messages[0]._id };
    expect(typeof (await call("query", "inbox:original", original, "user:agent-1")).value).toBe("string");
    expect((await call("query", "inbox:original", original, "user:agent-2")).error.message).toMatch(/no access/);
    expect((await call("query", "inbox:original", { ...original, messageId: "unknown" }, "user:agent-1")).error.message).toMatch(/not available/);
    expect((await call("query", "inbox:attachments", { threadId: t._id }, "user:agent-2")).error.message).toMatch(/no access/);

    expect((await call("mutation", "inbox:compose", { mailbox: "privacy", to: ["x@user.test"], subject: "s", text: "t" }, "user:agent-1")).error.message).toMatch(/no access/);
    const c = await call("mutation", "inbox:compose", { mailbox: "support", to: ["Caio <caio@user.test>"], subject: "Your refund", text: "On its way." }, "user:agent-1");
    expect(c.value).toMatchObject({ number: 2 });
    const recent = (await call("query", "inbox:recent", {}, "user:agent-1")).value;
    expect(recent.threads.map((x: any) => x.number)).toEqual([2, 1]);
    expect(recent.messages.every((m: any) => typeof m._id === "string" && typeof m._creationTime === "number" && m.mailbox === "support")).toBe(true);
    expect((await call("mutation", "inbox:registerDevice", { token: "apns-device-token", provider: "apns", platform: "ios" }, "user:agent-1")).ok).toBe(true);
    // The direct transport also reports the token's APNs environment and the device key the server seals to.
    const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
    const raw = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
    const publicKey = btoa(String.fromCharCode(...raw)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const direct = { token: "apns-direct-token", provider: "apns", platform: "ios", environment: "production", publicKey };
    const reg = await call("mutation", "inbox:registerDevice", direct, "user:agent-1");
    expect(reg.error ?? null).toBeNull();
    // The daily prune (devices not registered for 60 days) leaves devices registered just now.
    const before = (await call("query", "testing:pushDevices", { userId: "agent-1" })).value;
    expect(before).toEqual(expect.arrayContaining(["ExponentPushToken[abc]", "apns-device-token", "apns-direct-token"]));
    expect((await call("mutation", "testing:prunePushDevices", {})).value).toBe(0);
    expect((await call("query", "testing:pushDevices", { userId: "agent-1" })).value).toEqual(before);
  });

  it("attachments: uploaded with a ticket, a small one attached, past the limit a 7-day link (the thread keeps both)", async () => {
    // What the app's client does: ticket from inbox:generateUploadUrl, PUT the bytes, confirm.
    const upload = async (bytes: Uint8Array, contentType: string) => {
      const t = await call("mutation", "inbox:generateUploadUrl", { contentType, size: bytes.length }, "user:agent-1");
      expect(t.error ?? null).toBeNull();
      const ticket = t.value;
      const put = await SELF.fetch(new URL(ticket.url, BASE).toString(), { method: "PUT", headers: ticket.headers ?? {}, body: bytes });
      expect(put.status).toBeLessThan(300);
      const ok = await SELF.fetch(`${BASE}/api/storage/confirm`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ shard: ticket.shard, storageId: ticket.storageId, token: ticket.token }) });
      expect(ok.status).toBe(200);
      return ticket.storageId as string;
    };
    expect((await call("mutation", "inbox:generateUploadUrl", { size: 10 }, "user:stranger")).error.message).toMatch(/not a member/);
    expect((await call("mutation", "inbox:generateUploadUrl", { size: 3 * 1024 ** 3 }, "user:agent-1")).error.message).toMatch(/too large/);

    const small = await upload(new TextEncoder().encode("hello attachment"), "text/plain");
    const big = await upload(new Uint8Array(10 * 1024 * 1024 + 1), "application/octet-stream");
    const c = await call(
      "mutation",
      "inbox:compose",
      { mailbox: "support", to: ["Lia <lia@user.test>"], subject: "Files", text: "See the files.", attachments: [{ file: big, filename: "big.bin", contentType: "application/octet-stream" }, { file: small, filename: "note.txt", contentType: "text/plain" }] },
      "user:agent-1",
    );
    expect(c.error ?? null).toBeNull();
    const t = (await call("query", "inbox:thread", { threadId: c.value.threadId }, "user:agent-1")).value;
    const msg = t.messages[0];
    expect(msg.attachments).toEqual([
      { filename: "big.bin", contentType: "application/octet-stream", file: big, size: 10 * 1024 * 1024 + 1, link: true },
      { filename: "note.txt", contentType: "text/plain", file: small, size: 16 },
    ]);
    expect(msg.text).toMatch(/^See the files\.\n\n—\nArquivos para baixar \(links válidos até \d{4}-\d{2}-\d{2}\):\nbig\.bin \(10\.0 MB\): \S+/);
    // The link downloads the file.
    const url = /big\.bin \(10\.0 MB\): (\S+)/.exec(msg.text)![1]!;
    const dl = await SELF.fetch(new URL(url, BASE).toString());
    expect(dl.status).toBe(200);
    expect((await dl.arrayBuffer()).byteLength).toBe(10 * 1024 * 1024 + 1);
    // The email goes out with the small file only.
    const sent = await until(() => call("query", "testing:email", { id: c.value.emailId }), (x) => x.value?.status === "sent");
    expect(sent.value).toMatchObject({ status: "sent", attachments: [{ filename: "note.txt", file: small }] });
    // Only one's own uploads: another member's upload, or an inbound attachment's file id, is refused.
    expect((await admin.inbox.addMember({ user_id: "agent-3", mailboxes: ["support"], name: "Agent Three" })).error).toBeNull();
    expect((await call("mutation", "inbox:reply", { threadId: c.value.threadId, text: "x", attachments: [{ file: small, filename: "note.txt", contentType: "text/plain" }] }, "user:agent-3")).error.message).toMatch(/not an upload of yours/);
    const inboundFile = (await call("query", "inbox:recent", {}, "user:agent-1")).value.messages.flatMap((m: any) => m.attachments).find((x: any) => !x.link && x.file !== small)?.file;
    if (inboundFile) expect((await call("mutation", "inbox:compose", { mailbox: "support", to: ["x@user.test"], subject: "s", text: "t", attachments: [{ file: inboundFile, filename: "a", contentType: "x/y" }] }, "user:agent-1")).error.message).toMatch(/not an upload of yours/);
    expect((await call("mutation", "inbox:generateUploadUrl", { size: -1 }, "user:agent-1")).error.message).toMatch(/positive integer/);
    expect((await call("mutation", "inbox:generateUploadUrl", { size: 0 }, "user:agent-1")).error.message).toMatch(/positive integer/);
    // A file still uploading is refused.
    const pending = (await call("mutation", "inbox:generateUploadUrl", { contentType: "text/plain", size: 4 }, "user:agent-1")).value;
    expect((await call("mutation", "inbox:reply", { threadId: c.value.threadId, text: "x", attachments: [{ file: pending.storageId, filename: "p.txt", contentType: "text/plain" }] }, "user:agent-1")).error.message).toMatch(/still uploading/);
  });

  it("operator script: remove deletes the Cloudflare side, then the service's record (From no longer accepted)", async () => {
    const imported = await SELF.fetch(`${BASE}/domains/import`, {
      method: "POST",
      headers: { authorization: "Bearer admin-secret", "content-type": "application/json" },
      body: JSON.stringify({ name: "Ops.TEST", zoneId: "z9", status: "verified", sending: true, receiving: false, records: [], ruleIds: ["r1"], subscriptionId: "sub9", notes: [] }),
    });
    expect(imported.status).toBe(201); // mixed case accepted and stored lowercase, as POST /domains does
    expect(((await imported.json()) as any).name).toBe("ops.test");
    const deleted: string[] = [];
    let failCf = true;
    const cf = { accountId: "acc", apiToken: "t", fetch: (async (u: string, init: RequestInit = {}) => {
      deleted.push(`${init.method} ${new URL(u).pathname.replace("/client/v4", "")}`);
      return failCf ? Response.json({ success: false, errors: [{ code: 10000, message: "auth" }] }, { status: 403 }) : Response.json({ success: true, errors: [], result: {} });
    }) as typeof fetch };
    const listed = async () => ((await admin.domains.list()).data!.data as any[]).some((d) => d.name === "ops.test");
    // A Cloudflare failure keeps the record (and its ids) for a retry.
    expect((await removeDomain(cf, BASE, "admin-secret", "OPS.test", { fetch: f })).length).toBeGreaterThan(0); // case-insensitive
    expect(await listed()).toBe(true);
    failCf = false;
    deleted.length = 0;
    expect(await removeDomain(cf, BASE, "admin-secret", "ops.test", { fetch: f })).toEqual([]);
    expect(deleted).toEqual(["DELETE /zones/z9/email/routing/rules/r1", "DELETE /accounts/acc/event_subscriptions/subscriptions/sub9"]);
    expect(await listed()).toBe(false);
    expect((await sender.emails.send({ from: "x@ops.test", to: "a@user.test", subject: "s", text: "t" })).error).toMatchObject({ statusCode: 403, name: "invalid_from_address" });
  });

  it("operator script: the account is CLOUDFLARE_ACCOUNT_ID or the token's only account (clear errors otherwise)", async () => {
    const accounts = (result: unknown, status = 200) => (async () => Response.json({ success: status === 200, errors: status === 200 ? [] : [{ message: "bad token" }], result }, { status })) as unknown as typeof fetch;
    await expect(resolveAccountId("t", { env: {}, fetch: accounts([]) })).rejects.toThrow(/sees no account: set CLOUDFLARE_ACCOUNT_ID/);
    await expect(resolveAccountId("t", { env: {}, fetch: accounts([{ id: "a" }, { id: "b" }]) })).rejects.toThrow(/2 accounts/);
    await expect(resolveAccountId("t", { env: {}, fetch: accounts(null, 403) })).rejects.toThrow(/403 bad token/);
    expect(await resolveAccountId("t", { env: {}, fetch: accounts([{ id: "a" }]) })).toBe("a");
    expect(await resolveAccountId("t", { env: { CLOUDFLARE_ACCOUNT_ID: "x" }, fetch: accounts([]) })).toBe("x");
  });

  it("personal mailboxes: only the owner sees, answers and is pushed their mail; no admin, member or key reads it", async () => {
    // Heitor is an admin (every shared mailbox), Wolf a member of support; each has their own address.
    expect((await admin.inbox.addMember({ user_id: "heitor", name: "Heitor", admin: true })).error).toBeNull();
    expect((await admin.inbox.addMember({ user_id: "wolf", name: "Wolf", mailboxes: ["support"] })).error).toBeNull();
    expect((await admin.inbox.upsertMailbox({ name: "heitor", address: "heitor@acme.test", display_name: "Heitor", owner: "heitor" })).error).toBeNull();
    expect((await admin.inbox.upsertMailbox({ name: "wolf", address: "wolf@acme.test", display_name: "Wolf", owner: "wolf" })).error).toBeNull();
    const box = (await admin.inbox.mailboxes()).data!.data;
    expect(box.find((b) => b.name === "wolf")).toEqual({ name: "wolf", address: "wolf@acme.test", display_name: "Wolf", owner: "wolf", catch_all: false, quiet: false, retention: null });
    expect(box.find((b) => b.name === "support")).toMatchObject({ owner: null, threads: expect.any(Number) });

    const m = inbound("ana@user.test", "wolf@acme.test", mime({ from: '"Ana" <ana@user.test>', to: "wolf@acme.test", subject: "Lunch?", text: "Lunch on Friday?", id: "in-wolf@user.test" }));
    await worker.email(m.msg as never, env as never, createExecutionContext());
    expect(m.out.rejected).toBeNull();

    const names = async (who: string) => (await call("query", "inbox:mailboxes", {}, `user:${who}`)).value.map((b: any) => `${b.name}${b.personal ? "*" : ""}`).sort();
    // Each sees their own mailbox (marked personal); the admin sees every shared one but not Wolf's.
    expect(await names("heitor")).toEqual(["heitor*", "privacy", "support"]);
    expect(await names("wolf")).toEqual(["support", "wolf*"]);
    // Your own mailbox first, so a client opening "the first one" before the list loads opens it.
    expect((await call("query", "inbox:me", {}, "user:heitor")).value.mailboxes).toEqual(["heitor", "support", "privacy"]);
    expect((await call("query", "inbox:me", {}, "user:wolf")).value.mailboxes).toEqual(["wolf", "support"]);
    expect((await call("query", "inbox:threads", { mailbox: "wolf" }, "user:heitor")).error.message).toMatch(/no access/);
    const t = (await call("query", "inbox:threads", { mailbox: "wolf" }, "user:wolf")).value.page[0];
    expect(t).toMatchObject({ subject: "Lunch?", contact: "ana@user.test" });
    expect((await call("query", "inbox:thread", { threadId: t._id }, "user:heitor")).error.message).toMatch(/no access/);
    expect((await call("query", "inbox:search", { query: "lunch" }, "user:heitor")).value).toEqual([]);
    // Each hit carries its thread's state (Ember 0.7.1), so the clients act on it without loading the thread.
    expect((await call("query", "inbox:search", { query: "lunch" }, "user:wolf")).value).toMatchObject([{ threadId: t._id, status: expect.any(String), unreadCount: expect.any(Number), tags: [] }]);
    expect((await call("query", "inbox:recent", {}, "user:heitor")).value.threads.some((x: any) => x._id === t._id)).toBe(false);
    // No assignment in a personal mailbox; its member list is its owner.
    expect((await call("mutation", "inbox:assign", { threadId: t._id, userId: "wolf" }, "user:wolf")).error.message).toMatch(/personal mailbox/);
    expect((await call("query", "inbox:members", { mailbox: "wolf" }, "user:wolf")).value).toEqual([{ userId: "wolf", name: "Wolf" }]);
    // The owner answers it.
    expect((await call("mutation", "inbox:reply", { threadId: t._id, text: "Sure!" }, "user:wolf")).error ?? null).toBeNull();
    expect((await call("mutation", "inbox:reply", { threadId: t._id, text: "Me too" }, "user:heitor")).error.message).toMatch(/no access/);

    // No API key reads, answers or searches it (the inbox permission is for shared mailboxes).
    const key = (await admin.apiKeys.create({ name: "reader", permission: "inbox", project: "acme" })).data!.token;
    const get = (path: string, init?: RequestInit) => SELF.fetch(`${BASE}${path}`, { ...init, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" } });
    expect((await get("/inbox/threads?mailbox=wolf")).status).toBe(403);
    expect(await (await get(`/inbox/threads/${t._id}`)).json()).toMatchObject({ name: "personal_mailbox" });
    expect((await get(`/inbox/threads/${t._id}/reply`, { method: "POST", body: JSON.stringify({ text: "x" }) })).status).toBe(403);
    expect((await get("/inbox/search?q=lunch&mailbox=wolf")).status).toBe(403);
    expect(((await (await get("/inbox/search?q=lunch")).json()) as any).data).toEqual([]);

    const scheduled = await call("mutation", "inbox:reply", { threadId: t._id, text: "Private", sendAt: Date.now() + 3600000 }, "user:wolf");
    const id = scheduled.value.emailId;
    const scheduledIds = async (user: string) => (await call("query", "inbox:folder", { kind: "scheduled" }, "user:" + user)).value.rows.map((row: { id: string }) => row.id);
    expect(await scheduledIds("wolf")).toContain(id);
    expect(await scheduledIds("heitor")).not.toContain(id);
    expect((await admin.emails.list({ project: "mailbox:wolf" })).error?.statusCode).toBe(403);
    expect((await admin.emails.get(id)).error?.statusCode).toBe(403);
    expect((await admin.emails.events(id)).error?.statusCode).toBe(403);
    expect((await admin.emails.cancel(id)).error?.statusCode).toBe(403);
    expect((await admin.apiKeys.create({ name: "private", project: "mailbox:wolf" })).error?.statusCode).toBe(422);
    expect((await call("mutation", "inbox:cancelScheduled", { emailId: id }, "user:wolf")).value.ok).toBe(true);

    expect(await scheduledIds("wolf")).not.toContain(id);
    // Shared again (owner: null): back to admins and its members (none), and the admin sees it.
    expect((await admin.inbox.upsertMailbox({ name: "wolf", address: "wolf@acme.test", owner: null })).error).toBeNull();
    expect(await names("heitor")).toEqual(["heitor*", "privacy", "support", "wolf"]);
    expect(await names("wolf")).toEqual(["support"]);
    expect((await admin.inbox.upsertMailbox({ name: "wolf", address: "wolf@acme.test", owner: "wolf" })).error).toBeNull();
    // An owner who was not a member yet becomes one (with no shared mailboxes).
    expect((await admin.inbox.upsertMailbox({ name: "caio", address: "caio@acme.test", owner: "caio" })).error).toBeNull();
    expect(await names("caio")).toEqual(["caio*"]);
  });

  it("notifications: per-mailbox on/off and preview, filtered on the server; one push per member with its badge", async () => {
    // Wolf sees support and his own mailbox; Heitor (admin) every shared one and his own.
    expect((await call("query", "inbox:notifications", {}, "user:wolf")).value).toEqual({ muted: [], preview: true });
    expect((await call("mutation", "inbox:setNotifications", { mailbox: "privacy", enabled: false }, "user:wolf")).error.message).toMatch(/no access/);
    expect((await call("mutation", "inbox:setNotifications", { mailbox: "support" }, "user:wolf")).error.message).toMatch(/go together/);
    expect((await call("query", "inbox:notifications", {}, "user:stranger")).error.message).toMatch(/not a member/);

    const t = (await call("query", "inbox:threads", { mailbox: "support" }, "user:wolf")).value.page.find((x: any) => x.number === 1);
    const pushes = async () => (await call("mutation", "testing:inboundPushes", { threadId: t._id })).value as Array<{ userId: string; message: any }>;
    const badge = async (who: string) => (await call("query", "inbox:mailboxes", {}, `user:${who}`)).value.reduce((n: number, b: any) => n + b.unread, 0);
    const mentions = async (mailbox: string) =>
      (await call("mutation", "testing:mentionPushes", { mailbox, text: "@[Wolf] @[Wolf] @[Heitor] confidential" })).value;
    const alerts = await mentions("support");
    expect(alerts).toHaveLength(1);
    const unread = await badge("wolf");
    expect(alerts[0]).toMatchObject({ userId: "wolf", message: { badge: unread, data: { mention: true, threadId: "t", badge: unread } } });
    expect(alerts[0].message).not.toHaveProperty("categoryId");
    expect(JSON.stringify(alerts)).not.toContain("confidential");
    expect(await mentions("wolf")).toEqual([]);
    expect(await mentions("privacy")).toEqual([]);
    const before = await pushes();
    const users = before.map((p) => p.userId).sort();
    // Everyone who sees support (its members and the admin), never the owner of another personal mailbox.
    expect(users).toEqual(expect.arrayContaining(["agent-1", "heitor", "wolf"]));
    expect(users).not.toContain("agent-2");
    expect(users).not.toContain("caio");
    const wolf = before.find((p) => p.userId === "wolf")!.message;
    expect(wolf).toMatchObject({ categoryId: "mail", threadId: t._id, channelId: "mail", sound: "default", data: { threadId: t._id, mailbox: "support", number: 1, from: { email: expect.any(String) } } });
    expect(wolf.title).toMatch(/· #1$/);
    expect(wolf.body).toContain(t.subject);
    expect(typeof wolf.data.at).toBe("number");
    expect(wolf.collapseId).toBeUndefined();
    // The badge is each member's own unread total (the app's foreground badge): Wolf's counts his personal mailbox.
    expect(wolf.badge).toBe(await badge("wolf"));
    expect(wolf.data.badge).toBe(wolf.badge);
    expect(before.find((p) => p.userId === "heitor")!.message.badge).toBe(await badge("heitor"));
    // A snoozed thread's unread messages are out of the push's badge, as they are out of the app's: the icon does not
    // jump down when the app opens.
    const other = (await call("query", "inbox:threads", { mailbox: "support" }, "user:wolf")).value.page.find((x: any) => x.number === 2);
    expect((await call("mutation", "inbox:markUnread", { threadId: other._id }, "user:wolf")).error ?? null).toBeNull();
    const awake = (await pushes()).find((p) => p.userId === "wolf")!.message.badge;
    expect(awake).toBe(await badge("wolf"));
    expect((await call("mutation", "inbox:snooze", { threadId: other._id, until: Date.now() + 3600_000 }, "user:wolf")).error ?? null).toBeNull();
    const asleep = (await pushes()).find((p) => p.userId === "wolf")!.message.badge;
    expect(asleep).toBe(await badge("wolf"));
    expect(asleep).toBeLessThan(awake);
    expect((await call("mutation", "inbox:unsnooze", { threadId: other._id }, "user:wolf")).error ?? null).toBeNull();

    // Support off for Wolf: no push for him; preview off for Heitor: no subject or snippet, the rest the same.
    expect((await call("mutation", "inbox:setNotifications", { mailbox: "support", enabled: false }, "user:wolf")).value).toEqual({ muted: ["support"], preview: true });
    expect((await call("mutation", "inbox:setNotifications", { preview: false }, "user:heitor")).value).toEqual({ muted: [], preview: false });
    expect(await mentions("support")).toEqual([]);
    const after = await pushes();
    expect(after.map((p) => p.userId)).not.toContain("wolf");
    const heitor = after.find((p) => p.userId === "heitor")!.message;
    expect(heitor.body).toBe("");
    expect(heitor.title).toMatch(/· #1$/);
    expect(heitor.data.threadId).toBe(t._id);
    expect((await call("query", "inbox:notifications", {}, "user:wolf")).value).toEqual({ muted: ["support"], preview: true });
    // On again; a second "off" does not list it twice.
    await call("mutation", "inbox:setNotifications", { mailbox: "support", enabled: false }, "user:wolf");
    expect((await call("query", "inbox:notifications", {}, "user:wolf")).value.muted).toEqual(["support"]);
    expect((await call("mutation", "inbox:setNotifications", { mailbox: "support", enabled: true }, "user:wolf")).value.muted).toEqual([]);
    expect((await pushes()).map((p) => p.userId)).toContain("wolf");
    await call("mutation", "inbox:setNotifications", { preview: true }, "user:heitor");

    // Nothing to change writes nothing (no row until the member really changes something).
    expect((await call("query", "testing:prefsRows", { userId: "agent-3" })).value).toBe(0);
    expect((await call("mutation", "inbox:setNotifications", {}, "user:agent-3")).value).toEqual({ muted: [], preview: true });
    expect((await call("mutation", "inbox:setNotifications", { mailbox: "support", enabled: true }, "user:agent-3")).value).toEqual({ muted: [], preview: true });
    expect((await call("query", "testing:prefsRows", { userId: "agent-3" })).value).toBe(0);
    // The answer has the query's shape: a mailbox the member no longer sees is not listed (it stays stored, for when
    // they see it again).
    expect((await call("mutation", "inbox:setNotifications", { mailbox: "support", enabled: false }, "user:agent-3")).value.muted).toEqual(["support"]);
    expect((await admin.inbox.addMember({ user_id: "agent-3", mailboxes: [], name: "Agent Three" })).error).toBeNull();
    expect((await call("mutation", "inbox:setNotifications", { preview: false }, "user:agent-3")).value).toEqual({ muted: [], preview: false });
    expect((await call("query", "inbox:notifications", {}, "user:agent-3")).value).toEqual({ muted: [], preview: false });
    expect((await admin.inbox.addMember({ user_id: "agent-3", mailboxes: ["support"], name: "Agent Three" })).error).toBeNull();
    expect((await call("query", "inbox:notifications", {}, "user:agent-3")).value).toEqual({ muted: ["support"], preview: false });
  });

  it("quiet mailboxes: a test mailbox pushes to no one and adds to no badge; the others still notify", async () => {
    const receive = async (to: string, o: { subject: string; id: string; extra?: string[] }) => {
      const m = inbound("ana@user.test", to, mime({ from: "ana@user.test", to, text: "hello", ...o }));
      await worker.email(m.msg as never, env as never, createExecutionContext());
      expect(m.out.rejected).toBeNull();
    };
    const threadIn = async (mailbox: string, subject: string) => (await call("query", "inbox:threads", { mailbox }, "user:heitor")).value.page.find((t: any) => t.subject === subject);
    const pushed = async (threadId: string) => ((await call("mutation", "testing:inboundPushes", { threadId })).value as Array<{ userId: string; message: any }>).map((p) => p.userId);
    const boxOf = async (name: string) => (await call("query", "inbox:mailboxes", {}, "user:heitor")).value.find((b: any) => b.name === name);
    const badge = async () => (await call("query", "inbox:mailboxes", {}, "user:heitor")).value.reduce((n: number, b: any) => n + b.unread, 0);

    const make = (o: { quiet?: boolean } = {}) => admin.inbox.upsertMailbox({ name: "quietbox", address: "quietbox@acme.test", ...o });
    expect((await fetch_("/inbox/mailboxes", "POST", { name: "quietbox", address: "quietbox@acme.test", quiet: "yes" })).status).toBe(422);
    expect((await make({ quiet: true })).error).toBeNull();
    const before = await badge();
    const views = async () => (await call("query", "inbox:views", {}, "user:heitor")).value;
    const viewsBefore = await views();
    await receive("quietbox@acme.test", { subject: "Quiet one", id: "quiet-1@user.test" });
    // Stored and listed as usual, but no push and nothing on the badge.
    const t = await threadIn("quietbox", "Quiet one");
    expect(t.unreadCount).toBe(1);
    expect(await pushed(t._id)).toEqual([]);
    expect((await call("mutation", "inbox:assign", { threadId: t._id, userId: "heitor" }, "user:heitor")).error ?? null).toBeNull();
    expect(await boxOf("quietbox")).toMatchObject({ unread: 0, threads: 1 });
    expect(await badge()).toBe(before);
    const viewsAfter = await views();
    expect(viewsAfter.all).toMatchObject({ threads: viewsBefore.all.threads + 1, unread: viewsBefore.all.unread });
    for (const v of ["unread", "assigned"]) expect(viewsAfter[v]).toMatchObject({ threads: viewsBefore[v].threads + 1, unread: viewsBefore[v].unread });
    // The HTTP API has the real count and says it is quiet; editing the mailbox keeps it quiet.
    expect((await make()).error).toBeNull();
    const listed = async (name: string) => (await admin.inbox.mailboxes()).data!.data.find((b) => b.name === name);
    expect(await listed("quietbox")).toMatchObject({ quiet: true, unread: 1 });
    expect(await listed("support")).toMatchObject({ quiet: false });
    expect(JSON.stringify((await call("query", "testing:audit", { table: "quietMailboxes" })).value)).toContain("quietbox");

    // A message cannot make itself quiet: this one names the test mailbox and claims to be a test, and support is pushed.
    await receive("support@acme.test", { subject: "Teste E2E quietbox", id: "quiet-2@user.test", extra: ["X-Quiet: true", "Cc: quietbox@acme.test"] });
    const real = await threadIn("support", "Teste E2E quietbox");
    expect(await pushed(real._id)).toContain("heitor");
    expect(await badge()).toBe(before + 1);
    // The badge that push carries leaves the quiet mailbox out too.
    const sent = (await call("mutation", "testing:inboundPushes", { threadId: real._id })).value.find((p: any) => p.userId === "heitor").message;
    expect([sent.badge, sent.data.badge]).toEqual([before + 1, before + 1]);
    // And so does the badge of a mention in a note.
    expect((await admin.inbox.addMember({ user_id: "quinn", name: "Quinn", mailboxes: ["support", "quietbox"] })).error).toBeNull();
    const quinn = (await call("query", "inbox:mailboxes", {}, "user:quinn")).value.reduce((n: number, b: any) => n + b.unread, 0);
    const mention = (await call("mutation", "testing:mentionPushes", { mailbox: "support", text: "@[Quinn]" })).value;
    expect(mention.map((p: any) => [p.userId, p.message.badge])).toEqual([["quinn", quinn]]);
    expect((await call("mutation", "console:removeMember", { userId: "quinn" }, "user:heitor")).value).toBe(true);

    // Off: it notifies and counts again.
    expect((await make({ quiet: false })).error).toBeNull();
    expect(await pushed(t._id)).toContain("heitor");
    expect(await badge()).toBe(before + 2);

    // Never a catch-all, whichever was set first: it takes mail nobody expected, real mail included.
    expect((await make({ quiet: true })).error).toBeNull();
    expect((await admin.inbox.upsertMailbox({ name: "quietbox", address: "quietbox@acme.test", catch_all: true })).error).toBeNull();
    expect(await listed("quietbox")).toMatchObject({ quiet: false, catch_all: true });
    expect(await pushed(t._id)).toContain("heitor");
    expect((await make({ quiet: true })).error).toMatchObject({ statusCode: 422 });
    // No longer the catch-all: the old mark does not come back.
    expect((await admin.inbox.upsertMailbox({ name: "quietbox", address: "quietbox@acme.test", catch_all: false })).error).toBeNull();
    expect(await listed("quietbox")).toMatchObject({ quiet: false, catch_all: false });
    expect(await pushed(t._id)).toContain("heitor");
    // Both at once are refused, and nothing is saved.
    expect((await admin.inbox.upsertMailbox({ name: "quietbox", address: "quietbox@acme.test", display_name: "Changed", catch_all: true, quiet: true })).error).toMatchObject({ statusCode: 422 });
    expect(await listed("quietbox")).toMatchObject({ quiet: false, catch_all: false, display_name: null });

    // Quiet belongs to that mailbox, not to its name: made again with the same name, it notifies.
    expect((await make({ quiet: true })).error).toBeNull();
    expect((await call("mutation", "testing:removeMailbox", { name: "quietbox" })).value).toBe(true);
    expect((await make()).error).toBeNull();
    expect(await listed("quietbox")).toMatchObject({ quiet: false });
    await receive("quietbox@acme.test", { subject: "Real now", id: "quiet-3@user.test" });
    expect(await pushed((await threadIn("quietbox", "Real now"))._id)).toContain("heitor");
    expect((await call("mutation", "testing:removeMailbox", { name: "quietbox" })).value).toBe(true);
  });

  it("a send with a requestId goes out once: retries return the first result; another member's equal id is theirs", async () => {
    const t = (await call("query", "inbox:threads", { mailbox: "support" }, "user:wolf")).value.page.find((x: any) => x.number === 1);
    const outbound = async () => (await call("query", "inbox:thread", { threadId: t._id }, "user:wolf")).value.messages.filter((m: any) => m.direction === "outbound").length;
    const before = await outbound();
    const args = { threadId: t._id, text: "Once only.", requestId: "6f1c2a7e-0d4b-4b8a-9b1e-3c5d7e9f1a2b" };
    const first = await call("mutation", "inbox:reply", args, "user:wolf");
    expect(first.error ?? null).toBeNull();
    // The retry (a lost answer, the offline queue, the notification action's fallback): same result, nothing sent.
    const again = await call("mutation", "inbox:reply", args, "user:wolf");
    expect(again.value).toEqual(first.value);
    // A retry whose quote line was rebuilt in another language (the device changed it meanwhile) is the same send.
    const relocalized = await call("mutation", "inbox:reply", { ...args, quoteHeader: "On Nov 5, 2026, Ana wrote:" }, "user:wolf");
    expect(relocalized.value).toEqual(first.value);
    expect(await outbound()).toBe(before + 1);
    // Another member with the same id sends their own.
    const other = await call("mutation", "inbox:reply", { ...args, text: "Mine too." }, "user:heitor");
    expect(other.error ?? null).toBeNull();
    expect(other.value.emailId).not.toBe(first.value.emailId);
    expect(await outbound()).toBe(before + 2);
    // An id belongs to one kind of send; ids are 1 to 64 characters.
    // The same id for anything else (another kind of send, another thread, other words) is refused, never answered
    // with the first send's result.
    const t2 = (await call("query", "inbox:threads", { mailbox: "support" }, "user:wolf")).value.page.find((x: any) => x.number === 2);
    for (const [fn, a] of [
      ["inbox:compose", { mailbox: "support", to: ["x@user.test"], subject: "s", text: "t", requestId: args.requestId }],
      ["inbox:reply", { ...args, threadId: t2._id }],
      ["inbox:reply", { ...args, text: "Something else." }],
    ] as const) {
      const r = await call("mutation", fn, a, "user:wolf");
      expect(r.error).toMatchObject({ code: "ValidationError", message: expect.stringMatching(/already used for another send/) });
    }
    expect(await outbound()).toBe(before + 2);
    expect((await call("mutation", "inbox:reply", { ...args, requestId: "x".repeat(65) }, "user:wolf")).error.message).toMatch(/1 to 64/);
    expect((await call("mutation", "inbox:reply", { ...args, requestId: "" }, "user:wolf")).error.message).toMatch(/1 to 64/);
    // A new conversation sent twice is one conversation.
    const c = { mailbox: "support", to: ["Lia <lia@user.test>"], subject: "Once", text: "One thread.", requestId: "compose-1" };
    const c1 = await call("mutation", "inbox:compose", c, "user:wolf");
    const c2 = await call("mutation", "inbox:compose", c, "user:wolf");
    expect(c2.value).toEqual(c1.value);
    const sent = (await call("query", "inbox:threads", { mailbox: "support" }, "user:wolf")).value.page.filter((x: any) => x.subject === "Once");
    expect(sent).toHaveLength(1);
    // After 7 days the ids are forgotten (daily prune): the same id sends again.
    expect((await call("mutation", "testing:ageSendRequests", { userId: "wolf", at: Date.now() - 8 * 24 * 3600 * 1000 })).value).toBeGreaterThanOrEqual(2);
    expect((await call("mutation", "inbox:reply", args, "user:wolf")).value.emailId).not.toBe(first.value.emailId);
    expect(await outbound()).toBe(before + 3);
  });

  it("reply all copies the others; forward sends a message on, with its files, as a new conversation", async () => {
    const t = (await call("query", "inbox:threads", { mailbox: "support" }, "user:agent-1")).value.page.find((x: any) => x.number === 1);
    const full = (await call("query", "inbox:thread", { threadId: t._id }, "user:agent-1")).value;
    const inbound = full.messages.find((m: any) => m.direction === "inbound");

    const all = await call("mutation", "inbox:reply", { threadId: t._id, text: "Copying finance.", cc: ["Fin <fin@user.test>"] }, "user:agent-1");
    expect(all.error ?? null).toBeNull();
    expect((await call("query", "testing:email", { id: all.value.emailId })).value).toMatchObject({ cc: [{ email: "fin@user.test", name: "Fin" }] });
    // The thread shows where that email is (its marker) and, when it bounces, why; nothing on inbound messages.
    const marker = async () => (await call("query", "inbox:thread", { threadId: t._id }, "user:agent-1")).value.messages.find((m: any) => m.emailId === all.value.emailId)?.delivery;
    expect(await until(marker, (d) => d?.status === "sent")).toEqual({ status: "sent", reason: null });
    const mid = (await call("query", "testing:email", { id: all.value.emailId })).value.messageId;
    await env.EMBER_Q_EMAIL_EVENTS.send(event("bounced", mid, "ev-fin", { recipient: "fin@user.test", bounce: { type: "hard", reason: "550 mailbox unavailable" } }));
    expect(await until(marker, (d) => d?.status === "bounced")).toEqual({ status: "bounced", reason: "550 mailbox unavailable" });
    // A later delay with its own reason (out of order) neither moves the status back nor replaces the bounce's reason.
    await env.EMBER_Q_EMAIL_EVENTS.send(event("deferred", mid, "ev-fin-late", { recipient: "fin@user.test", delivery: { smtpResponse: "421 try later" } }));
    await until(async () => (await call("query", "testing:email", { id: all.value.emailId })).value, () => false, 600);
    expect(await marker()).toEqual({ status: "bounced", reason: "550 mailbox unavailable" });
    const after = (await call("query", "inbox:thread", { threadId: t._id }, "user:agent-1")).value;
    expect(after.messages.find((m: any) => m.direction === "inbound").delivery).toBeUndefined();
    const many = Array.from({ length: 51 }, (_, i) => `p${i}@user.test`);
    expect((await call("mutation", "inbox:reply", { threadId: t._id, text: "x", cc: many }, "user:agent-1")).error.message).toMatch(/at most 50/);

    const fwd = await call(
      "mutation",
      "inbox:forward",
      { threadId: t._id, messageId: inbound._id, to: ["Boss <boss@user.test>"], subject: "Fwd: Invoice wrong", text: "See below.\n\n> My invoice total is wrong." },
      "user:agent-1",
    );
    expect(fwd.error ?? null).toBeNull();
    const out = (await call("query", "inbox:thread", { threadId: fwd.value.threadId }, "user:agent-1")).value;
    expect(out.thread).toMatchObject({ mailbox: "support", subject: "Fwd: Invoice wrong", contact: "boss@user.test" });
    // The original's file goes along, the same stored file (no copy, no upload by the member).
    expect(out.messages[0].attachments).toMatchObject([{ filename: "invoice.pdf", file: inbound.attachments[0].file }]);
    expect((await call("query", "testing:email", { id: fwd.value.emailId })).value.attachments).toMatchObject([{ filename: "invoice.pdf" }]);
    // Only a message of that thread, never a note, and only by someone who can see it.
    expect((await call("mutation", "inbox:forward", { threadId: t._id, messageId: out.messages[0]._id, to: ["x@user.test"], subject: "s", text: "t" }, "user:agent-1")).error.message).toMatch(/not found in this thread/);
    expect((await call("mutation", "inbox:forward", { threadId: t._id, messageId: inbound._id, to: ["x@user.test"], subject: "s", text: "t" }, "user:agent-2")).error.message).toMatch(/no access/);
  });

  it("sent: the conversations a mailbox wrote in, newest send first; members only, never a personal one by key", async () => {
    const sent = await call("query", "inbox:sent", { mailbox: "support" }, "user:agent-1");
    expect(sent.error ?? null).toBeNull();
    const subjects = sent.value.page.map((t: any) => t.subject);
    // The forward (a new conversation) went out after the reply to #1, so it comes first; each thread once.
    const fwd = subjects.indexOf("Fwd: Invoice wrong");
    const replied = subjects.findIndex((s: string) => /invoice/i.test(s) && !s.startsWith("Fwd"));
    expect(fwd).toBeGreaterThanOrEqual(0);
    expect(replied).toBeGreaterThan(fwd);
    expect(new Set(sent.value.page.map((t: any) => t._id)).size).toBe(sent.value.page.length);
    expect(sent.value.page[0]).toMatchObject({ mailbox: "support", lastSentAt: expect.any(Number) });
    expect((await call("query", "inbox:sent", { mailbox: "support", limit: 1 }, "user:agent-1")).value).toMatchObject({ page: [{ _id: sent.value.page[0]._id }], isDone: false });
    // At the cap (300) the list says it is done: no "load more" that never ends.
    expect((await call("query", "inbox:sent", { mailbox: "support", limit: 10_000 }, "user:agent-1")).value.isDone).toBe(true);
    expect((await call("query", "inbox:sent", { mailbox: "support" }, "user:agent-2")).error.message).toMatch(/no access/);
    // Wolf's own mailbox: his answer is in his Sent; nobody else reads it, by session or by key.
    expect((await call("query", "inbox:sent", { mailbox: "wolf" }, "user:wolf")).value.page).toMatchObject([{ subject: "Lunch?" }]);
    expect((await call("query", "inbox:sent", { mailbox: "wolf" }, "user:heitor")).error.message).toMatch(/no access/);
    const key = (await admin.apiKeys.create({ name: "sent-reader", permission: "inbox", project: "acme" })).data!.token;
    const get = (path: string) => SELF.fetch(`${BASE}${path}`, { headers: { authorization: `Bearer ${key}` } });
    expect((await get("/inbox/sent?mailbox=wolf")).status).toBe(403);
    const first = (await (await get("/inbox/sent?mailbox=support&limit=1")).json()) as any;
    expect(first).toMatchObject({ page: [{ _id: sent.value.page[0]._id }], next: expect.any(String) });
    const more = (await (await get(`/inbox/sent?mailbox=support&limit=1&before=${encodeURIComponent(first.next)}`)).json()) as any;
    expect(more.page[0]._id).toBe(sent.value.page[1]._id);
    expect((await admin.inbox.sent({ mailbox: "support" })).data!.page.length).toBe(sent.value.page.length);
  });

  it("access requests: a signed-in non-member is listed with their email; granting or owning a mailbox answers it", async () => {
    const lia = "user:lia-1|lia@acme.test|Lia";
    expect((await call("query", "inbox:me", {}, lia)).value).toMatchObject({ member: false, userId: "lia-1" });
    expect((await call("mutation", "inbox:requestAccess", {}, lia)).error ?? null).toBeNull();
    expect((await call("mutation", "inbox:requestAccess", {}, "user:rui-1|rui@acme.test|Rui")).error ?? null).toBeNull();
    expect((await call("mutation", "inbox:requestAccess", {})).error.message).toMatch(/unauthenticated/);
    const first = (await admin.inbox.members()).data!.requests.find((r) => r.user_id === "lia-1")!.requested_at;
    await new Promise((r) => setTimeout(r, 5));
    expect((await call("mutation", "inbox:requestAccess", {}, "user:lia-1|lia@acme.test|Lia Souza")).error ?? null).toBeNull();
    // A sign-in without claims never clears what was stored.
    expect((await call("mutation", "inbox:requestAccess", {}, "user:lia-1")).error ?? null).toBeNull();
    let list = (await admin.inbox.members()).data!;
    // Asking again keeps when they first asked; a new name is taken.
    expect(list.requests.find((r) => r.user_id === "lia-1")).toMatchObject({ requested_at: first, name: "Lia Souza" });
    expect(list.requests.map((r) => r.user_id).sort()).toEqual(["lia-1", "rui-1"]);
    expect(list.requests.find((r) => r.user_id === "lia-1")).toMatchObject({ email: "lia@acme.test", requested_at: expect.any(String) });
    expect(list.data.find((m) => m.user_id === "wolf")).toMatchObject({ personal_mailbox: "wolf", mailboxes: ["support"] });
    // A member asking does nothing; only a full-access key or the admin token lists anyone.
    expect((await call("mutation", "inbox:requestAccess", {}, "user:agent-1|a@acme.test")).error ?? null).toBeNull();
    expect((await admin.inbox.members()).data!.requests.some((r) => r.user_id === "agent-1")).toBe(false);
    const key = (await admin.apiKeys.create({ name: "inbox-only", permission: "inbox", project: "acme" })).data!.token;
    expect((await SELF.fetch(`${BASE}/inbox/members`, { headers: { authorization: `Bearer ${key}` } })).status).toBe(403);
    // Granted (POST /inbox/members) or given their own mailbox (owner): no longer waiting; the owner keeps their name.
    expect((await admin.inbox.addMember({ user_id: "rui-1", mailboxes: ["support"] })).error).toBeNull();
    expect((await admin.inbox.upsertMailbox({ name: "lia", address: "lia@acme.test", owner: "lia-1" })).error).toBeNull();
    list = (await admin.inbox.members()).data!;
    expect(list.requests.filter((r) => ["lia-1", "rui-1"].includes(r.user_id))).toEqual([]);
    expect(list.data.find((m) => m.user_id === "lia-1")).toMatchObject({ name: "Lia Souza", personal_mailbox: "lia", mailboxes: [] });
    // Granted without a name: the one they signed in with.
    expect(list.data.find((m) => m.user_id === "rui-1")).toMatchObject({ name: "Rui", mailboxes: ["support"] });
    expect((await call("query", "inbox:me", {}, lia)).value).toMatchObject({ member: true, mailboxes: ["lia"] });
  });

  it("catch-all: a shared mailbox takes every address of its domain no mailbox has; one per domain", async () => {
    expect((await admin.inbox.upsertMailbox({ name: "geral", address: "geral@acme.test", display_name: "Acme", catch_all: true })).error).toBeNull();
    const box = (await admin.inbox.mailboxes()).data!.data.find((b) => b.name === "geral");
    expect(box).toMatchObject({ catch_all: true, owner: null });
    const m = inbound("bia@user.test", "contato@acme.test", mime({ from: '"Bia" <bia@user.test>', to: "contato@acme.test", subject: "Orçamento", text: "Vocês fazem sites?", id: "in-contato@user.test" }));
    await worker.email(m.msg as never, env as never, createExecutionContext());
    expect(m.out.rejected).toBeNull();
    // Heitor is an admin: he sees every shared mailbox.
    const t = (await call("query", "inbox:threads", { mailbox: "geral" }, "user:heitor")).value.page;
    expect(t[0]).toMatchObject({ subject: "Orçamento", contact: "bia@user.test" });
    // The address it was sent to stays on the message.
    const full = (await call("query", "inbox:thread", { threadId: t[0]._id }, "user:heitor")).value;
    expect(full.messages[0].to).toMatchObject([{ email: "contato@acme.test" }]);
    // An address a mailbox has still goes to it; another domain is still refused; a second catch-all is refused.
    const other = inbound("bia@user.test", "nobody@else.test", mime({ from: "bia@user.test", to: "nobody@else.test", subject: "x", text: "x", id: "in-else@user.test" }));
    await worker.email(other.msg as never, env as never, createExecutionContext());
    expect(other.out.rejected).toMatch(/not found/i);
    expect((await admin.inbox.upsertMailbox({ name: "support", address: "support@acme.test", catch_all: true })).error?.message).toMatch(/already has a catch-all/);

    // Retention: set, kept by an upsert without it, validated, cleared with null.
    expect((await admin.inbox.upsertMailbox({ name: "geral", address: "geral@acme.test", retention: { closed_days: 730, spam_days: 30 } })).error).toBeNull();
    expect((await admin.inbox.upsertMailbox({ name: "geral", address: "geral@acme.test", display_name: "Acme" })).error).toBeNull();
    const kept = (await admin.inbox.mailboxes()).data!.data.find((b) => b.name === "geral");
    expect(kept).toMatchObject({ retention: { closed_days: 730, spam_days: 30 }, catch_all: true });
    expect((await admin.inbox.upsertMailbox({ name: "geral", address: "geral@acme.test", retention: { closed_days: 0 } })).error?.message).toMatch(/whole number of days/);
    expect((await admin.inbox.upsertMailbox({ name: "geral", address: "geral@acme.test", retention: { closedDays: 5 } as never })).error?.message).toMatch(/unknown field closedDays/);
    expect((await admin.inbox.upsertMailbox({ name: "geral", address: "geral@acme.test", retention: null })).error).toBeNull();
    expect((await admin.inbox.mailboxes()).data!.data.find((b) => b.name === "geral")!.retention).toBeNull();

    // Onboarding (operator script): the zone's catch-all rule → this Worker; the domain record keeps it; remove turns it off.
    const cfState = { catchAll: { enabled: false, matchers: [{ type: "all" }], actions: [{ type: "drop" }] } as any, puts: [] as any[] };
    const ok = (result: unknown) => Response.json({ success: true, errors: [], result });
    const cf = {
      accountId: "acc",
      apiToken: "t",
      fetch: (async (u: string, init: RequestInit = {}) => {
        const url = new URL(u);
        const m = `${init.method ?? "GET"} ${url.pathname.replace("/client/v4", "")}`;
        const body = init.body ? JSON.parse(String(init.body)) : undefined;
        if (m === "GET /zones") return ok(url.searchParams.get("name") === "acme.test" ? [{ id: "za", name: "acme.test" }] : []);
        if (m === "GET /zones/za/email/sending/subdomains") return ok([{ tag: "sa", name: "acme.test", enabled: true }]);
        if (m === "GET /zones/za/email/sending/subdomains/sa/dns") return ok([]);
        if (m === "GET /zones/za/email/routing") return ok({ enabled: true, status: "ready", subdomains: [] });
        if (m === "GET /zones/za/email/routing/dns") return ok({ records: [] });
        if (m === "GET /zones/za/email/routing/rules") return ok([]);
        if (m === "POST /zones/za/email/routing/rules") return ok({ id: `r-${body.matchers[0].value}`, ...body });
        if (m === "GET /zones/za/email/routing/rules/catch_all") return ok(cfState.catchAll);
        if (m === "PUT /zones/za/email/routing/rules/catch_all") return (cfState.puts.push(body), (cfState.catchAll = body), ok(body));
        if (m === "GET /accounts/acc/queues") return ok([{ queue_id: "q", queue_name: "ember-mail-prod-email-events" }]);
        if (m === "GET /accounts/acc/event_subscriptions/subscriptions") return ok([{ id: "sa-sub", source: { type: "email.sending", zone_id: "za", domain: "acme.test" }, destination: { queue_id: "q" } }]);
        if (m.startsWith("DELETE ")) return ok({});
        return Response.json({ success: false, errors: [{ code: 7003, message: `unexpected ${m}` }] }, { status: 400 });
      }) as typeof fetch,
    };
    await addDomain(cf, BASE, "admin-secret", "acme.test", { project: "mail", env: "prod", fetch: f });
    expect(cfState.catchAll).toEqual({ enabled: true, matchers: [{ type: "all" }], actions: [{ type: "worker", value: ["ember-mail-prod"] }] });
    const view = ((await admin.domains.list()).data!.data as any[]).find((d) => d.name === "acme.test");
    expect(view.cloudflare.catch_all).toBe("ember-mail-prod");
    expect(await removeDomain(cf, BASE, "admin-secret", "acme.test", { fetch: f })).toEqual([]);
    expect(cfState.catchAll).toMatchObject({ enabled: false, actions: [{ type: "drop" }] });
    // The record comes back (later tests send from acme.test).
    await addDomain(cf, BASE, "admin-secret", "acme.test", { project: "mail", env: "prod", fetch: f });
    expect(((await admin.domains.list()).data!.data as any[]).some((d) => d.name === "acme.test")).toBe(true);
    expect((await admin.inbox.upsertMailbox({ name: "geral", address: "geral@acme.test", catch_all: false })).error).toBeNull();
    const after = inbound("bia@user.test", "contato@acme.test", mime({ from: "bia@user.test", to: "contato@acme.test", subject: "y", text: "y", id: "in-contato2@user.test" }));
    await worker.email(after.msg as never, env as never, createExecutionContext());
    expect(after.out.rejected).toMatch(/not found/i);
  });

  it("members: POST /inbox/members is a patch (absent fields keep their stored value)", async () => {
    const member = async () => (await call("mutation", "testing:member", { userId: "boss-1" })).value;
    const names = async () => (await call("query", "inbox:mailboxes", {}, "user:boss-1")).value.map((b: any) => b.name).sort();
    expect((await admin.inbox.addMember({ user_id: "boss-1", mailboxes: ["support"], name: "Boss", admin: true })).error).toBeNull();
    expect(await names()).toEqual(["geral", "privacy", "support"]); // admin: every shared mailbox
    // Changing only the mailboxes keeps admin and the name.
    expect((await admin.inbox.addMember({ user_id: "boss-1", mailboxes: ["privacy"] })).error).toBeNull();
    expect(await member()).toMatchObject({ name: "Boss", admin: true, mailboxes: ["privacy"] });
    expect(await names()).toEqual(["geral", "privacy", "support"]);
    // admin: false revokes; mailboxes absent are kept; name: null clears.
    expect((await admin.inbox.addMember({ user_id: "boss-1", admin: false, name: null })).error).toBeNull();
    expect(await member()).toMatchObject({ admin: false, mailboxes: ["privacy"] });
    expect((await member()).name).toBeUndefined();
    expect(await names()).toEqual(["privacy"]);
  });

  it("admin screen (console:*): admins only; keys, mailboxes, members, emails and suppressions; personal mailboxes stay private", async () => {
    const as = (kind: "query" | "mutation" | "action", fn: string, args: unknown = {}) => call(kind, `console:${fn}`, args, "user:root-1");
    expect((await call("query", "console:overview", {}, "user:wolf")).error.message).toMatch(/admins only/);
    expect((await call("action", "console:server", {}, "user:wolf")).error.message).toMatch(/admins only/);
    expect((await admin.inbox.addMember({ user_id: "root-1", name: "Root", admin: true })).error).toBeNull();

    expect((await call("query", "console:auditLog", { cursor: null }, "user:wolf")).error.message).toMatch(/admins only/);
    const log = (await as("query", "auditLog", { cursor: null })).value;
    expect(log.page.length).toBeGreaterThan(0);
    expect(log.page.every((row: any) => !("diff" in row || "data" in row))).toBe(true);
    const server = (await as("action", "server")).value;
    expect(server).toMatchObject({ project: "mail", env: "test", manageDomains: true });
    expect((await as("query", "overview")).value).toMatchObject({ domains: expect.any(Number), mailboxes: expect.any(Number), personalMailboxes: expect.any(Number) });
    expect((await as("query", "domains")).value.map((d: any) => d.name)).toContain("acme.test");

    // Keys: the token comes back once; the list shows the prefix; inbox projects and bad scopes are refused.
    const k = (await as("action", "createKey", { name: "crm", permission: "sending_access", project: "crm", domain: "acme.test" })).value;
    expect(k.token).toMatch(/^em_[0-9a-f]{8}_/);
    const listed = (await as("query", "keys")).value.find((x: any) => x.id === k.id);
    expect(listed).toMatchObject({ name: "crm", prefix: k.prefix, permission: "sending_access", project: "crm", domain: "acme.test" });
    expect(JSON.stringify(listed)).not.toContain(k.token);
    expect((await as("action", "createKey", { name: "x", permission: "inbox", project: "mailbox:support" })).error.message).toMatch(/belong to the inbox/);
    expect((await as("action", "createKey", { name: "x", permission: "full_access", project: "crm", domain: "acme.test" })).error.message).toMatch(/only sending_access/);
    expect((await as("mutation", "revokeKey", { id: k.id })).value).toBe(true);
    expect((await as("query", "keys")).value.some((x: any) => x.id === k.id)).toBe(false);

    // Mailboxes: personal ones show their owner, never their counts.
    const boxes = (await as("query", "mailboxes")).value;
    expect(boxes.find((b: any) => b.name === "wolf")).toMatchObject({ owner: "wolf", ownerName: "Wolf", counts: null, granted: [] });
    expect(boxes.find((b: any) => b.name === "support")).toMatchObject({ owner: null, counts: { threads: expect.any(Number) } });
    expect((await as("mutation", "saveMailbox", { name: "sales", address: "sales@acme.test", displayName: "Sales", retention: { closedDays: 90 } })).ok).toBe(true);
    expect((await as("query", "mailboxes")).value.find((b: any) => b.name === "sales")).toMatchObject({ displayName: "Sales", retention: { closedDays: 90 } });
    expect((await as("mutation", "saveMailbox", { name: "sales", address: "sales@acme.test", retention: null, displayName: null })).ok).toBe(true);
    expect((await as("query", "mailboxes")).value.find((b: any) => b.name === "sales")).toMatchObject({ displayName: null, retention: null });

    const applicant = "user:pending-1|applicant@acme.test|Applicant";
    await call("mutation", "inbox:requestAccess", {}, applicant);
    const pending = (await as("query", "pendingAccess")).value.find((r: any) => r.userId === "pending-1");
    const decision = { id: pending.id, email: pending.email, mailboxes: ["sales"] };
    expect((await call("mutation", "console:decideAccess", decision, applicant)).error).toBeTruthy();
    expect((await as("mutation", "decideAccess", { ...decision, email: null })).error.message).toMatch(/changed/);
    expect((await as("mutation", "decideAccess", { ...decision, mailboxes: ["wolf"] })).error.message).toMatch(/personal mailbox/);
    expect((await as("mutation", "decideAccess", { ...decision, mailboxes: null })).value).toBe(true);
    await call("mutation", "inbox:requestAccess", {}, applicant);
    expect((await as("mutation", "decideAccess", decision)).error.message).toMatch(/changed/);
    const next = (await as("query", "pendingAccess")).value.find((r: any) => r.userId === "pending-1");
    expect((await as("mutation", "decideAccess", { ...decision, id: next.id })).value).toBe(true);
    expect((await as("mutation", "decideAccess", { ...decision, id: next.id })).error.message).toMatch(/changed/);
    expect((await as("query", "members")).value.members.find((m: any) => m.userId === "pending-1")).toMatchObject({ mailboxes: ["sales"], admin: false });
    await as("mutation", "removeMember", { userId: "pending-1" });

    expect((await as("query", "auditLog", { cursor: null })).value.page).toContainEqual(
      expect.objectContaining({ table: "mailbox.save", actor: "root-1" }));
    // Members: grant shared mailboxes only; no self-demotion or self-removal; an owner of a personal mailbox stays.
    expect((await as("mutation", "saveMember", { userId: "new-1", mailboxes: ["sales"] })).ok).toBe(true);
    expect((await as("query", "members")).value.members.find((m: any) => m.userId === "new-1")).toMatchObject({ mailboxes: ["sales"], admin: false });
    expect((await as("mutation", "saveMember", { userId: "new-1", mailboxes: ["wolf"] })).error.message).toMatch(/personal mailbox/);
    expect((await as("mutation", "saveMember", { userId: "root-1", admin: false })).error.message).toMatch(/your own admin/);
    expect((await as("mutation", "removeMember", { userId: "root-1" })).error.message).toMatch(/yourself/);
    expect((await as("mutation", "removeMember", { userId: "wolf" })).error.message).toMatch(/personal mailbox wolf/);
    expect((await as("mutation", "removeMember", { userId: "new-1" })).value).toBe(true);

    // Granting with a personal address: the mailbox is made at once, personal to them, named after the address and
    // shown with their name. A refused one (taken address, a domain that does not receive, a second one) writes nothing.
    expect((await as("mutation", "saveMember", { userId: "new-2", name: "Júlia Prado", personalAddress: " Julia.Prado@acme.test " })).ok).toBe(true);
    expect((await as("query", "members")).value.members.find((m: any) => m.userId === "new-2")).toMatchObject({ personalMailbox: "julia", mailboxes: [], admin: false });
    expect((await as("query", "mailboxes")).value.find((b: any) => b.name === "julia")).toMatchObject({ address: "julia.prado@acme.test", displayName: "Júlia Prado", owner: "new-2", counts: null });
    expect((await call("query", "inbox:me", {}, "user:new-2")).value).toMatchObject({ member: true, mailboxes: ["julia"] });
    expect((await call("query", "inbox:threads", { mailbox: "julia" }, "user:root-1")).error).toBeTruthy();
    expect((await as("mutation", "saveMember", { userId: "new-3", personalAddress: "support@acme.test" })).error.message).toMatch(/already belongs to mailbox support/);
    expect((await as("mutation", "saveMember", { userId: "new-3", personalAddress: "new3@nowhere.test" })).error.message).toMatch(/receives mail here/);
    expect((await as("mutation", "saveMember", { userId: "new-3", personalAddress: "new3+x@acme.test" })).error.message).toMatch(/without \+/);
    expect((await as("query", "members")).value.members.some((m: any) => m.userId === "new-3")).toBe(false);
    expect((await as("mutation", "saveMember", { userId: "new-2", personalAddress: "julia2@acme.test" })).error.message).toMatch(/already own julia/);
    expect((await admin.inbox.addMember({ user_id: "new-2", personal_address: "julia2@acme.test" })).error).toMatchObject({ statusCode: 422, message: expect.stringMatching(/already own julia/) });
    // acme.test has a catch-all mailbox (geral): an address a mailbox has still goes to that mailbox, not the catch-all.
    const hi = inbound("bia@user.test", "julia.prado@acme.test", mime({ from: "bia@user.test", to: "julia.prado@acme.test", subject: "Oi Júlia", text: "x", id: "in-julia@user.test" }));
    await worker.email(hi.msg as never, env as never, createExecutionContext());
    expect(hi.out.rejected).toBeNull();
    expect((await call("query", "inbox:threads", { mailbox: "julia" }, "user:new-2")).value.page.map((t: any) => t.subject)).toEqual(["Oi Júlia"]);
    expect((await call("query", "inbox:threads", { mailbox: "geral" }, "user:root-1")).value.page.some((t: any) => t.subject === "Oi Júlia")).toBe(false);
    // Same first word: the next free name. The HTTP API takes it as personal_address.
    expect((await admin.inbox.addMember({ user_id: "new-4", personal_address: "julia@acme.test" })).error).toBeNull();
    expect((await admin.inbox.members()).data!.data.find((m) => m.user_id === "new-4")).toMatchObject({ personal_mailbox: "julia-2" });
    expect((await admin.inbox.addMember({ user_id: "new-5", personal_address: "not an address" })).error).toMatchObject({ statusCode: 422 });

    // Emails and suppressions by project; a personal mailbox's project is refused.
    const projects = (await as("query", "projects")).value as string[];
    expect(projects).toEqual(expect.arrayContaining(["default", "acme", "mailbox:support"]));
    expect(projects).not.toContain("mailbox:wolf");
    const page = (await as("query", "emails", { project: "acme", paginationOpts: { numItems: 5, cursor: null } })).value;
    expect(page.page.length).toBeGreaterThan(0);
    expect(page.page[0]).toMatchObject({ id: expect.any(String), status: expect.any(String), to: expect.any(Array) });
    expect((await as("query", "emailEvents", { id: page.page[0].id })).ok).toBe(true);
    expect((await as("query", "emails", { project: "mailbox:wolf", paginationOpts: { numItems: 5, cursor: null } })).error.message).toMatch(/owner's business/);
    expect((await as("mutation", "suppress", { project: "acme", email: "Block@User.test" })).ok).toBe(true);
    const sup = (await as("query", "suppressions", { project: "acme", paginationOpts: { numItems: 50, cursor: null } })).value.page;
    expect(sup.map((x: any) => x.email)).toContain("block@user.test");
    expect((await as("mutation", "unsuppress", { project: "acme", email: "block@user.test" })).value).toBe(true);
  });

  it("audit log: who changed members, keys and webhooks, in the same transaction; secrets never recorded", async () => {
    const as = (kind: "query" | "mutation" | "action", fn: string, args: unknown = {}) => call(kind, `console:${fn}`, args, "user:root-1");
    const log = async (table: string) => (await call("query", "testing:audit", { table })).value as any[];

    // A signed-in admin grants access: the row names them, with only what changed.
    const id = (await as("mutation", "saveMember", { userId: "audited-1", name: "Audited", mailboxes: ["support"] })).value;
    expect((await as("mutation", "saveMember", { userId: "audited-1", mailboxes: ["support", "privacy"] })).error ?? null).toBeNull();
    const rows = (await log("members")).filter((r) => r.docId === id);
    expect(rows.map((r) => [r.op, r.actor])).toEqual([["update", "root-1"], ["insert", "root-1"]]);
    expect(rows[0].diff).toEqual({ mailboxes: { from: ["support"], to: ["support", "privacy"] } });
    // A refused change leaves no row.
    expect((await as("mutation", "saveMember", { userId: "audited-1", mailboxes: ["nope"] })).error.message).toMatch(/not found/);
    expect((await log("members")).filter((r) => r.docId === id)).toHaveLength(2);

    // An API key: its hash is redacted; the HTTP API (admin token) acts as "system".
    const k = await admin.apiKeys.create({ name: "audited", permission: "sending_access", project: "acme" });
    const keyRow = (await log("apiKeys")).find((r) => r.op === "insert" && r.diff?.name?.to === "audited")!;
    expect(keyRow.actor).toBe("system");
    expect(keyRow.diff.hash).toEqual({ to: "[redacted]" });
    expect(JSON.stringify(await log("apiKeys"))).not.toContain(k.data!.token.slice(12));

    // A webhook: the secret is redacted, and its delivery counters are not audited.
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      return url.startsWith("https://hooks.test/") ? new Response("nope", { status: 500 }) : real(input, init);
    }) as typeof fetch;
    try {
      const w = await admin.webhooks.create({ endpoint: "https://hooks.test/audited", events: ["email.received"] });
      const hookRows = () => log("webhooks").then((rs) => rs.filter((r) => r.docId === w.data!.id));
      expect((await hookRows()).map((r) => r.op)).toEqual(["insert"]);
      expect((await hookRows())[0].diff.secret).toEqual({ to: "[redacted]" });
      expect(JSON.stringify(await hookRows())).not.toContain(w.data!.signing_secret);
      await admin.webhooks.test(w.data!.id);
      await until(async () => (await admin.webhooks.deliveries(w.data!.id)).data!.data[0], (d) => d?.attempts === 1);
      expect((await admin.webhooks.list()).data!.data.find((x) => x.id === w.data!.id)!.failures).toBe(1);
      expect((await hookRows()).map((r) => r.op)).toEqual(["insert"]);
      expect((await admin.webhooks.remove(w.data!.id)).error).toBeNull();
      expect((await hookRows()).map((r) => r.op)).toEqual(["delete", "insert"]);
    } finally {
      globalThis.fetch = real;
    }
    expect((await as("mutation", "removeMember", { userId: "audited-1" })).error ?? null).toBeNull();
    expect((await log("members")).find((r) => r.docId === id && r.op === "delete")).toMatchObject({ actor: "root-1" });
  });

  it("webhooks: signed email.received and email.delivered, retries, test, rotate, filters; personal mailboxes never", async () => {
    // Tests and the Worker share an isolate: requests to hooks.test land here.
    const got: Array<{ url: string; headers: Headers; body: string }> = [];
    let answer = 200;
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith("https://hooks.test/")) return real(input, init);
      got.push({ url, headers: new Headers(init?.headers), body: String(init?.body) });
      return new Response(answer === 200 ? "ok" : "nope", { status: answer });
    }) as typeof fetch;
    try {
      for (const [endpoint, msg] of [["http://hooks.test/x", /https/], ["https://10.0.0.1/x", /IP address/], ["https://localhost/x", /public host/]] as const) {
        expect((await admin.webhooks.create({ endpoint, events: ["email.received"] })).error).toMatchObject({ statusCode: 422, message: expect.stringMatching(msg) });
      }
      expect((await admin.webhooks.create({ endpoint: "https://hooks.test/a", events: ["email.opened" as any] })).error).toMatchObject({ statusCode: 422 });
      expect((await admin.webhooks.create({ endpoint: "https://hooks.test/a", events: ["email.received"], mailboxes: ["wolf"] })).error).toMatchObject({ statusCode: 422, message: expect.stringMatching(/personal/) });
      expect((await admin.webhooks.create({ endpoint: "https://hooks.test/a", events: ["email.received"], project: 7 as any })).error).toMatchObject({ statusCode: 422, message: expect.stringMatching(/project must be a string/) });
      expect((await admin.webhooks.create({ endpoint: "https://hooks.test/a", events: ["email.received"], mailboxes: ["nope"] })).error).toMatchObject({ statusCode: 422, message: expect.stringMatching(/mailbox nope not found/) });

      const all = await admin.webhooks.create({ endpoint: "https://hooks.test/all", events: ["email.received", "email.delivered"], description: "everything" });
      expect(all.data!.signing_secret).toMatch(/^whsec_/);
      const acme = await admin.webhooks.create({ endpoint: "https://hooks.test/acme", events: ["email.delivered"], project: "acme" });
      const sales = await admin.webhooks.create({ endpoint: "https://hooks.test/privacy", events: ["email.received"], mailboxes: ["privacy"] });
      expect((await admin.webhooks.list()).data!.data.map((w) => w.endpoint)).toEqual(["https://hooks.test/all", "https://hooks.test/acme", "https://hooks.test/privacy"]);
      const read = (await admin.webhooks.get(all.data!.id)).data!;
      expect(read).toMatchObject({ events: ["email.received", "email.delivered"], description: "everything" });
      expect(read).not.toHaveProperty("signing_secret"); // only create and rotate return it
      expect((await call("query", "console:webhookSecret", { id: all.data!.id }, "user:root-1")).value).toBe(all.data!.signing_secret);
      expect((await sender.webhooks.list()).error).toMatchObject({ statusCode: 403 });

      // email.received: support → only the unfiltered webhook; signed per Standard Webhooks.
      const m = inbound("rui@user.test", "support@acme.test", mime({ from: '"Rui" <rui@user.test>', to: "support@acme.test", subject: "Hook me", text: "hello hooks", id: "hook-1@user.test" }));
      await worker.email(m.msg as never, env as never, createExecutionContext());
      const first = await until(async () => got.filter((g) => g.body.includes("Hook me")), (x) => x.length > 0);
      expect(first.map((g) => g.url)).toEqual(["https://hooks.test/all"]);
      const ev = await verifyWebhook<any>({ secret: all.data!.signing_secret, headers: first[0]!.headers, body: first[0]!.body });
      expect(ev).toMatchObject({ type: "email.received", data: { mailbox: "support", subject: "Hook me", from: { email: "rui@user.test", name: "Rui" }, new_thread: true } });
      expect(first[0]!.headers.get("user-agent")).toMatch(/EmberMail-Webhooks/);

      // A personal mailbox's mail never goes out.
      const p = inbound("rui@user.test", "wolf@acme.test", mime({ from: "rui@user.test", to: "wolf@acme.test", subject: "Private hook", text: "x", id: "hook-2@user.test" }));
      await worker.email(p.msg as never, env as never, createExecutionContext());

      // email.delivered of an acme email: the unfiltered and the acme webhooks, with the email's details.
      const r = await sender.emails.send({ from: "hello@acme.test", to: "eva@user.test", subject: "Delivered hook", text: "x", tags: [{ name: "kind", value: "hook" }] });
      const sent = await until(() => sender.emails.get(r.data!.id), (x) => x.data?.last_event === "sent");
      await env.EMBER_Q_EMAIL_EVENTS.send(event("delivered", sent.data!.message_id!, "ev-hook-1", { recipient: "eva@user.test" }));
      const delivered = await until(async () => got.filter((g) => g.body.includes("email.delivered")), (x) => x.length >= 2);
      expect(delivered.map((g) => g.url).sort()).toEqual(["https://hooks.test/acme", "https://hooks.test/all"]);
      expect(JSON.parse(delivered[0]!.body)).toMatchObject({ type: "email.delivered", data: { email_id: r.data!.id, project: "acme", recipient: "eva@user.test", subject: "Delivered hook", to: ["eva@user.test"], tags: { kind: "hook" } } });
      expect(got.some((g) => g.body.includes("Private hook"))).toBe(false);

      const okList = (await admin.webhooks.deliveries(all.data!.id)).data!.data;
      expect(okList.map((d) => [d.type, d.status, d.attempts, d.last_status])).toEqual([
        ["email.delivered", "succeeded", 1, 200],
        ["email.received", "succeeded", 1, 200],
      ]);

      // A failing endpoint: the attempt is recorded and the next one scheduled; retry sends the same id and body.
      answer = 500;
      expect((await admin.webhooks.test(sales.data!.id)).error).toBeNull();
      const failing = await until(async () => (await admin.webhooks.deliveries(sales.data!.id)).data!.data[0]!, (d) => d.attempts === 1);
      expect(failing).toMatchObject({ type: "webhook.test", status: "pending", last_status: 500, last_error: "HTTP 500 nope" });
      expect(failing.next_attempt_at).toBeTruthy();
      expect((await admin.webhooks.list()).data!.data.find((w) => w.id === sales.data!.id)!.failures).toBe(1);
      answer = 200;
      const before = got.length;
      expect((await admin.webhooks.retry(failing.id)).data).toEqual({ ok: true });
      await until(async () => (await admin.webhooks.deliveries(sales.data!.id)).data!.data[0]!, (d) => d.status === "succeeded");
      const resent = got.slice(before).find((g) => g.url === "https://hooks.test/privacy")!;
      expect(resent.headers.get("webhook-id")).toBe(failing.id);
      expect((await admin.webhooks.list()).data!.data.find((w) => w.id === sales.data!.id)!.failures).toBe(0);

      // Pausing holds a pending delivery (no failure counted, no attempt); turning back on sends it.
      answer = 500;
      await admin.webhooks.test(sales.data!.id);
      const held = await until(async () => (await admin.webhooks.deliveries(sales.data!.id)).data!.data[0]!, (d) => d.type === "webhook.test" && d.attempts === 1 && d.status === "pending");
      const failuresBefore = (await admin.webhooks.list()).data!.data.find((w) => w.id === sales.data!.id)!.failures;
      expect((await admin.webhooks.update(sales.data!.id, { enabled: false })).data).toMatchObject({ enabled: false });
      const paused = (await admin.webhooks.deliveries(sales.data!.id)).data!.data.find((d) => d.id === held.id)!;
      expect(paused).toMatchObject({ status: "pending", next_attempt_at: null });
      expect((await admin.webhooks.list()).data!.data.find((w) => w.id === sales.data!.id)!.failures).toBe(failuresBefore);
      answer = 200;
      expect((await admin.webhooks.update(sales.data!.id, { enabled: true })).data).toMatchObject({ enabled: true });
      await until(async () => (await admin.webhooks.deliveries(sales.data!.id)).data!.data.find((d) => d.id === held.id)!, (d) => d.status === "succeeded");

      // Rotate: the old secret no longer verifies; disabled webhooks get nothing; delete removes it and its deliveries.
      const rotated = await admin.webhooks.rotateSecret(sales.data!.id);
      expect(rotated.data!.signing_secret).not.toBe(sales.data!.signing_secret);
      const seen = got.filter((g) => g.url === "https://hooks.test/privacy").length;
      await admin.webhooks.test(sales.data!.id);
      const t2 = await until(async () => got.filter((g) => g.url === "https://hooks.test/privacy"), (x) => x.length > seen);
      const last = t2[t2.length - 1]!;
      await expect(verifyWebhook({ secret: sales.data!.signing_secret, headers: last.headers, body: last.body })).rejects.toThrow();
      await expect(verifyWebhook({ secret: rotated.data!.signing_secret, headers: last.headers, body: last.body })).resolves.toMatchObject({ type: "webhook.test" });
      expect((await admin.webhooks.update(all.data!.id, { enabled: false })).data).toMatchObject({ enabled: false });
      // A paused webhook's test is refused (it would never be sent).
      expect((await admin.webhooks.test(all.data!.id)).error).toMatchObject({ statusCode: 422, message: expect.stringMatching(/paused/) });
      const n = got.length;
      const m2 = inbound("rui@user.test", "support@acme.test", mime({ from: "rui@user.test", to: "support@acme.test", subject: "Quiet hook", text: "x", id: "hook-3@user.test" }));
      await worker.email(m2.msg as never, env as never, createExecutionContext());
      await new Promise((r) => setTimeout(r, 300));
      expect(got.slice(n).filter((g) => g.url === "https://hooks.test/all")).toEqual([]);
      for (const w of [all, acme, sales]) expect((await admin.webhooks.remove(w.data!.id)).data).toMatchObject({ deleted: true });
      expect((await admin.webhooks.list()).data!.data).toEqual([]);
      expect((await admin.webhooks.deliveries(all.data!.id)).error).toMatchObject({ statusCode: 404 });
    } finally {
      globalThis.fetch = real;
    }
  });

  it("webhooks: a delivery is written once, with the id of the job that sends it (Ember 0.10 insert callback)", async () => {
    const got: string[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith("https://hooks.test/")) return real(input, init);
      got.push(String(init?.body));
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    try {
      const w = await admin.webhooks.create({ endpoint: "https://hooks.test/once", events: ["email.received"] });
      const r = (await call("mutation", "testing:emitWebhook", { webhookId: w.data!.id, type: "email.received" })).value;
      expect(r.queued).toBe(1);
      expect(r.rows).toHaveLength(1);
      const row = r.rows[0];
      expect(r.scheduled).toHaveLength(1);
      expect(r.scheduled[0]).toMatchObject({ fn: "webhooks:deliver", args: { id: row._id } });
      expect(row.jobId).toEqual(expect.any(String));
      expect(row.jobId).toBe(r.scheduled[0].jobId);
      expect(row).toMatchObject({ status: "pending", attempts: 0, type: "email.received" });
      // That job is the one that sends it.
      const done = await until(async () => (await admin.webhooks.deliveries(w.data!.id)).data!.data, (d) => d[0]?.status === "succeeded");
      expect(done.map((d) => [d.id, d.status, d.attempts])).toEqual([[row._id, "succeeded", 1]]);
      expect(got).toHaveLength(1);
      expect((await admin.webhooks.remove(w.data!.id)).data).toMatchObject({ deleted: true });
    } finally {
      globalThis.fetch = real;
    }
  });

  it("HTTP API refusals stay 4xx: unknown thread status, malformed thread id, malformed domain import", async () => {
    const t = (await call("query", "inbox:threads", { mailbox: "support" }, "user:agent-1")).value.page[0];
    const bad = await fetch_(`/inbox/threads/${t._id}/status`, "POST", { status: "bogus" });
    expect(bad).toMatchObject({ status: 422, body: { name: "validation_error", message: expect.stringMatching(/status must be one of open, waiting, closed, spam/) } });
    expect((await fetch_(`/inbox/threads/${t._id}/status`, "POST", {})).status).toBe(422);
    expect((await call("query", "inbox:thread", { threadId: t._id }, "user:agent-1")).value.thread.status).not.toBe("bogus");
    expect((await fetch_("/inbox/threads/not-an-id", "GET")).status).toBe(404);
    expect((await fetch_("/inbox/threads/not-an-id/status", "POST", { status: "open" })).status).toBe(404);
    const imp = await fetch_("/domains/import", "POST", { name: "probe.test", status: "verified", sending: true, receiving: true, records: "nope", ruleIds: [] });
    expect(imp).toMatchObject({ status: 422, body: { name: "validation_error" } });
    expect((await fetch_("/domains/import", "POST", { name: "probe.test" })).status).toBe(422);
    expect((await admin.domains.list()).data!.data.some((d) => d.name === "probe.test")).toBe(false);
  });

  it("POST /webhooks stores the validated endpoint and events", async () => {
    const w = await admin.webhooks.create({ endpoint: "https://hooks.test/validated", events: ["email.received", "email.received"] });
    expect(w.error).toBeNull();
    expect((await admin.webhooks.get(w.data!.id)).data).toMatchObject({ endpoint: "https://hooks.test/validated", events: ["email.received"] });
    expect((await fetch_("/webhooks", "POST", { endpoint: "https://hooks.test/x", events: "email.received" })).status).toBe(422);
    expect((await admin.webhooks.remove(w.data!.id)).error).toBeNull();
  });

  it("delete a conversation: admins in shared mailboxes, owners in their own; members and keys on personal ones cannot", async () => {
    const send = async (to: string, subject: string, id: string) => {
      const m = inbound("lia@user.test", to, mime({ from: "lia@user.test", to, subject, text: "delete me", id }));
      await worker.email(m.msg as never, env as never, createExecutionContext());
    };
    await send("support@acme.test", "Delete shared", "del-1@user.test");
    await send("wolf@acme.test", "Delete personal", "del-2@user.test");
    await send("support@acme.test", "Delete by key", "del-3@user.test");
    const find = async (who: string, mailbox: string, subject: string) =>
      ((await call("query", "inbox:threads", { mailbox }, `user:${who}`)).value.page as any[]).find((t) => t.subject === subject);
    const shared = await find("root-1", "support", "Delete shared");
    const own = await find("wolf", "wolf", "Delete personal");
    // Wolf is a member of support, not an admin: no deleting there.
    expect((await call("mutation", "inbox:deleteThread", { threadId: shared._id }, "user:wolf")).error.message).toMatch(/only an admin/);
    // An admin cannot even see Wolf's personal mailbox.
    expect((await call("mutation", "inbox:deleteThread", { threadId: own._id }, "user:root-1")).error.message).toMatch(/no access/);
    expect((await call("mutation", "inbox:deleteThread", { threadId: shared._id }, "user:root-1")).value).toMatchObject({ deleted: true, mailbox: "support" });
    expect(await find("root-1", "support", "Delete shared")).toBeUndefined();
    expect((await call("mutation", "inbox:deleteThread", { threadId: own._id }, "user:wolf")).value).toMatchObject({ deleted: true });
    // HTTP, full_access: a shared conversation yes, a personal one never.
    const byKey = (await admin.inbox.threads({ mailbox: "support" })).data!.page.find((t) => t.subject === "Delete by key")!;
    expect(await fetch_(`/inbox/threads/${byKey._id}/status`, "POST", { status: "waiting" })).toMatchObject({ status: 200, body: { status: "waiting" } });
    const del = await SELF.fetch(`${BASE}/inbox/threads/${byKey._id}`, { method: "DELETE", headers: { authorization: "Bearer admin-secret" } });
    expect(await del.json()).toMatchObject({ object: "thread", deleted: true });
    const audit = (await call("query", "console:auditLog", { cursor:null }, "user:root-1")).value.page;
    expect(audit).toEqual(expect.arrayContaining([
      expect.objectContaining({ actor: "key:admin", table: "thread.delete", docId: byKey._id }),
      expect.objectContaining({ actor: "root-1", table: "thread.delete", docId: shared._id }),
    ]));
    expect(JSON.stringify(audit)).not.toContain("Delete by key");
    // What wolf deleted in their own mailbox is not for the admins.
    expect(audit.filter((x: any) => x.docId === own._id)).toEqual([]);
    await send("wolf@acme.test", "Personal again", "del-4@user.test");
    const again = await find("wolf", "wolf", "Personal again");
    const refused = await SELF.fetch(`${BASE}/inbox/threads/${again._id}`, { method: "DELETE", headers: { authorization: "Bearer admin-secret" } });
    expect(refused.status).toBe(403);
    expect((await fetch_(`/inbox/threads/${again._id}/status`, "POST", { status: "closed" })).status).toBe(403);
  });
  it("views: all, assigned to me, unread and waiting across the member's mailboxes, with counts; personal ones only to their owner", async () => {
    // Two shared mailboxes and two personal ones: Lia sees va, vb and her own; Rui sees va and his own.
    for (const name of ["va", "vb"]) expect((await admin.inbox.upsertMailbox({ name, address: `${name}@acme.test` })).error).toBeNull();
    expect((await admin.inbox.addMember({ user_id: "lia", name: "Lia", mailboxes: ["va", "vb"] })).error).toBeNull();
    expect((await admin.inbox.addMember({ user_id: "rui", name: "Rui", mailboxes: ["va"] })).error).toBeNull();
    expect((await admin.inbox.upsertMailbox({ name: "lia", address: "lia@acme.test", owner: "lia" })).error).toBeNull();
    expect((await admin.inbox.upsertMailbox({ name: "rui", address: "rui@acme.test", owner: "rui" })).error).toBeNull();
    // One message each, oldest first (a few ms apart so "newest first" is unambiguous).
    const ids: Record<string, string> = {};
    for (const [key, to] of [["a1", "va"], ["a2", "va"], ["b1", "vb"], ["a3", "va"], ["p2", "rui"], ["b2", "vb"], ["p1", "lia"]] as const) {
      const m = inbound("ana@user.test", `${to}@acme.test`, mime({ from: "ana@user.test", to: `${to}@acme.test`, subject: `view ${key}`, text: key, id: `view-${key}@user.test` }));
      await worker.email(m.msg as never, env as never, createExecutionContext());
      expect(m.out.rejected).toBeNull();
      const page = (await call("query", "inbox:threads", { mailbox: to }, `user:${to === "rui" ? "rui" : "lia"}`)).value.page as any[];
      ids[key] = page.find((t) => t.subject === `view ${key}`)._id;
      await new Promise((r) => setTimeout(r, 5));
    }
    const view = async (who: string, args: Record<string, unknown>) => (await call("query", "inbox:view", args, `user:${who}`)).value as { page: any[]; isDone: boolean; partial: boolean };
    const keys = (v: { page: any[] }) => v.page.map((t) => t.subject.slice(5));

    const unassigned = (await call("query", "inbox:folder", { kind: "unassigned" }, "user:lia")).value;
    expect(unassigned.rows.map((r: { id: string }) => r.id).sort()).toEqual([ids.a1, ids.a2, ids.b1, ids.a3, ids.b2].sort());
    const batch = (threadIds: string[], read: boolean) => call("mutation", "inbox:bulkMarkRead", { threadIds, read }, "user:lia");
    expect((await batch([ids.a1!, ids.p2!], true)).error.message).toMatch(/no access/);
    expect((await view("lia", { view: "unread" })).page.some((t) => t._id === ids.a1)).toBe(true);
    expect((await batch([ids.a1!, ids.a1!, ids.b1!], true)).value).toBe(2);
    expect((await batch([ids.a1!, ids.b1!], false)).value).toBe(2);
    // The other bulk mutations too: one refused conversation, after an allowed one, leaves the allowed one as it was.
    const thread = async (id: string) => (await call("query", "inbox:thread", { threadId: id }, "user:lia")).value?.thread;
    const urgent = (await call("mutation", "inbox:createTag", { mailbox: "va", name: "Urgente" }, "user:lia")).value as string;
    const untouched = await thread(ids.a1!);
    for (const [fn, args] of [["bulkSetStatus", { status: "closed" }], ["bulkAssign", { userId: "lia" }], ["bulkTag", { tag: urgent, add: true }], ["bulkSnooze", { until: Date.now() + 3_600_000 }]] as const) {
      expect((await call("mutation", `inbox:${fn}`, { threadIds: [ids.a1!, ids.p2!], ...args }, "user:lia")).error?.message, fn).toMatch(/no access/);
      expect(await thread(ids.a1!), fn).toEqual(untouched);
    }
    expect((await call("mutation", "inbox:bulkDelete", { threadIds: [ids.p1!, ids.a1!] }, "user:lia")).error.message).toMatch(/only an admin/);
    expect(await thread(ids.p1!)).toBeTruthy();
    expect((await call("mutation", "inbox:bulkTag", { threadIds: [ids.a1!], tag: urgent, add: true }, "user:lia")).value).toBe(1);
    // Heavy mail: more than the 16 MiB a transaction reads by default, in one step of what the clients send.
    const filler = "conteudo da mensagem ".repeat(12_000);
    await Promise.all(Array.from({ length: 45 }, (_, i) => worker.email(inbound("ana@user.test", "va@acme.test", mime({ from: `heavy${i}@user.test`, to: "va@acme.test", subject: `heavy ${i}`, text: filler, id: `heavy-${i}@user.test` })).msg as never, env as never, createExecutionContext())));
    const heavy = (await call("query", "inbox:view", { view: "all", limit: 100 }, "user:lia")).value.page.filter((t: any) => t.subject.startsWith("heavy")).map((t: any) => t._id);
    expect(heavy).toHaveLength(45);
    expect(await call("mutation", "inbox:bulkMarkRead", { threadIds: heavy, read: true }, "user:lia")).toMatchObject({ value: 45 });
    expect(await call("mutation", "inbox:bulkSetStatus", { threadIds: heavy, status: "closed" }, "user:lia")).toMatchObject({ value: 45 });
    expect((await admin.inbox.addMember({ user_id: "lia", admin: true })).error).toBeNull();
    expect(await call("mutation", "inbox:bulkDelete", { threadIds: heavy }, "user:lia")).toMatchObject({ value: 45 });
    expect((await admin.inbox.addMember({ user_id: "lia", admin: false })).error).toBeNull();
    const byKey = async (qs: string) => (await fetch_(`/inbox/threads?mailbox=va&${qs}`, "GET")).body.page.map((t: any) => t.subject.slice(5));
    expect(await byKey(`tag=${encodeURIComponent(urgent)}`)).toEqual(["a1"]);
    expect((await call("mutation", "inbox:deleteTag", { tagId: urgent }, "user:lia")).error ?? null).toBeNull();
    const contacts = (await call("query", "inbox:contacts", {}, "user:lia")).value;
    expect(contacts.messages).toHaveLength(6);
    expect(contacts.messages.every((m: any) => !("html" in m || "text" in m || "searchText" in m))).toBe(true);
    // All: merged newest first across va, vb and her own mailbox; never Rui's.
    expect(keys(await view("lia", { view: "all" }))).toEqual(["p1", "b2", "a3", "b1", "a2", "a1"]);
    expect(await view("lia", { view: "all", limit: 2 })).toMatchObject({ isDone: false, partial: false });
    expect(keys(await view("lia", { view: "all", limit: 2 }))).toEqual(["p1", "b2"]);
    expect((await view("lia", { view: "all", limit: 6 })).isDone).toBe(true);
    expect(keys(await view("rui", { view: "all" }))).toEqual(["p2", "a3", "a2", "a1"]);

    // Assign a2 to Lia and a3 to Rui; b1 to Lia, then archived. a1 waits on the contact; a3 and p1 are read.
    for (const [t, userId] of [["a2", "lia"], ["a3", "rui"], ["b1", "lia"]] as const) expect((await call("mutation", "inbox:assign", { threadId: ids[t], userId }, "user:lia")).ok).toBe(true);
    expect((await call("mutation", "inbox:setStatus", { threadId: ids.b1, status: "closed" }, "user:lia")).ok).toBe(true);
    expect((await call("mutation", "inbox:setStatus", { threadId: ids.a1, status: "waiting" }, "user:lia")).ok).toBe(true);
    for (const t of ["a3", "p1"]) expect((await call("mutation", "inbox:markRead", { threadId: ids[t] }, "user:lia")).ok).toBe(true);

    // The same filters over HTTP; an empty assignee is nobody.
    expect(await byKey("assignee=lia")).toEqual(["a2"]);
    expect(await byKey("assignee=")).toEqual(["a1"]);
    expect(await byKey("unread=false")).toEqual(["a3"]);
    expect(await byKey("unread=true")).toEqual(["a2", "a1"]);
    expect((await fetch_("/inbox/threads?mailbox=va&unread=yes", "GET")).status).toBe(422);

    // Assigned to me: open and waiting ones (b1 is archived), or the status asked for.
    expect(keys(await view("lia", { view: "assigned" }))).toEqual(["a2"]);
    expect(keys(await view("lia", { view: "assigned", status: "closed" }))).toEqual(["b1"]);
    expect(keys(await view("rui", { view: "assigned" }))).toEqual(["a3"]);
    // Unread: open and waiting threads with unread messages (b1 is archived, a3 and p1 read).
    expect(keys(await view("lia", { view: "unread" }))).toEqual(["b2", "a2", "a1"]);
    expect(await view("lia", { view: "unread", limit: 2 })).toMatchObject({ isDone: false });
    expect(keys(await view("rui", { view: "unread" }))).toEqual(["p2", "a2", "a1"]);
    // Waiting, and `all` narrowed by status.
    expect(keys(await view("lia", { view: "waiting" }))).toEqual(["a1"]);
    expect(keys(await view("lia", { view: "all", status: "closed" }))).toEqual(["b1"]);

    // The home screen's counts, exact (the component's aggregates): threads and their unread messages.
    expect((await call("query", "inbox:views", {}, "user:lia")).value).toEqual({
      all: { threads: 6, unread: 4, capped: false },
      assigned: { threads: 1, unread: 1, capped: false },
      unread: { threads: 3, unread: 3, capped: false },
      waiting: { threads: 1, unread: 1, capped: false },
      snoozed: { threads: 0, unread: 0, capped: false },
      tags: {},
    });
    expect((await call("query", "inbox:views", {}, "user:rui")).value).toMatchObject({ all: { threads: 4, unread: 3 }, assigned: { threads: 1, unread: 0 }, unread: { threads: 3 } });

    // Members only; an unknown view is refused by the validator.
    expect((await call("query", "inbox:view", { view: "all" }, "user:stranger")).error.message).toMatch(/not a member/);
    expect((await call("query", "inbox:views", {})).error.message).toMatch(/unauthenticated/);
    expect((await call("query", "inbox:view", { view: "starred" }, "user:lia")).error).toBeTruthy();
  });

  it("mentions only distinct, unambiguous teammates, excluding the author", () => {
    const team = ["Lia", "Ana", "Ana", "Bia Costa", "Carlos"].map((name, i) => ({ name, userId: String(i) }));
    expect(noteMentions("@[Lia] @[Ana] @[Bia Costa] e @[Bia Costa] @Carlos @[Else]", team, "0")).toEqual([team[3]]);
  });

  // ------------------------------------------------------------------------------------------- composer
  // A shared mailbox `cs` (Cia and Caio are members, Cris an admin) and Cia's personal `cia`.
  const composerSetup = async () => {
    expect((await admin.inbox.upsertMailbox({ name: "cs", address: "cs@acme.test", display_name: "Suporte" })).error).toBeNull();
    expect((await admin.inbox.addMember({ user_id: "cia", name: "Cia", mailboxes: ["cs"] })).error).toBeNull();
    expect((await admin.inbox.addMember({ user_id: "caio", name: "Caio", mailboxes: ["cs"] })).error).toBeNull();
    expect((await admin.inbox.addMember({ user_id: "cris", name: "Cris", admin: true })).error).toBeNull();
    expect((await admin.inbox.upsertMailbox({ name: "cia", address: "cia@acme.test", owner: "cia" })).error).toBeNull();
  };
  const inboundTo = async (to: string, subject: string, id: string) => {
    const m = inbound("marina@user.test", `${to}@acme.test`, mime({ from: '"Marina Costa" <marina@user.test>', to: `${to}@acme.test`, subject, text: "Preciso de ajuda.", id }));
    await worker.email(m.msg as never, env as never, createExecutionContext());
    expect(m.out.rejected).toBeNull();
    const who = to === "cia" ? "cia" : "cris";
    return ((await call("query", "inbox:threads", { mailbox: to }, `user:${who}`)).value.page as any[]).find((t) => t.subject === subject);
  };
  const sentEmail = async (emailId: string) => (await call("query", "testing:email", { id: emailId })).value as { text: string; html: string };
  const upload = async (who: string, bytes: Uint8Array, contentType: string, confirm = true) => {
    const ticket = (await call("mutation", "inbox:generateUploadUrl", { contentType, size: bytes.length }, `user:${who}`)).value;
    if (!confirm) return ticket.storageId as string;
    expect((await SELF.fetch(new URL(ticket.url, BASE).toString(), { method: "PUT", headers: ticket.headers ?? {}, body: bytes })).status).toBeLessThan(300);
    const ok = await SELF.fetch(`${BASE}/api/storage/confirm`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ shard: ticket.shard, storageId: ticket.storageId, token: ticket.token }) });
    expect(ok.status).toBe(200);
    return ticket.storageId as string;
  };

  it("signatures: none by default; a mailbox's own over the member's default; personal mailboxes; only one's own", async () => {
    await composerSetup();
    const t = await inboundTo("cs", "Assinatura", "sig-1@user.test");
    const q = (fn: string, args: unknown, who: string) => call("query", fn, args, `user:${who}`);
    const mu = (fn: string, args: unknown, who: string) => call("mutation", fn, args, `user:${who}`);
    // Off until the member saves one: a reply goes without.
    expect((await q("inbox:signatures", {}, "cia")).value).toEqual([]);
    expect((await q("inbox:signature", { mailbox: "cs" }, "cia")).value).toBeNull();
    const plain = await mu("inbox:reply", { threadId: t._id, text: "Sem assinatura." }, "cia");
    expect(plain.error ?? null).toBeNull();
    expect((await sentEmail(plain.value.emailId)).html).not.toContain("gmail_signature");

    // A default for every mailbox, then one for her personal mailbox.
    expect((await mu("inbox:setSignature", { text: "Cia\nEquipe" }, "cia")).error ?? null).toBeNull();
    expect((await mu("inbox:setSignature", { mailbox: "cia", text: "Cia (pessoal)", html: "<p><b>Cia</b> pessoal</p>" }, "cia")).error ?? null).toBeNull();
    expect((await q("inbox:signature", { mailbox: "cs" }, "cia")).value).toEqual({ text: "Cia\nEquipe", html: null, from: null });
    expect((await q("inbox:signature", { mailbox: "cia" }, "cia")).value).toEqual({ text: "Cia (pessoal)", html: "<p><b>Cia</b> pessoal</p>", from: "cia" });
    // Saving again replaces (one per mailbox, one default).
    // A plain-text mobile autosave or blur queued before a web edit cannot erase the formatted signature.
    expect((await mu("inbox:setSignature", { mailbox: "cia", text: "Old", plainOnly: true }, "cia")).error.message).toMatch(/formatting/);
    expect((await mu("inbox:deleteSignature", { mailbox: "cia", plainOnly: true }, "cia")).error.message).toMatch(/formatting/);
    // The mobile Markdown editor: refused over HTML it did not write, accepted over its own.
    const box = (await q("inbox:mailboxes", {}, "cia")).value.find((b: any) => !b.personal).name as string;
    const html = "<p><strong>Cia</strong></p>";
    expect((await mu("inbox:setSignature", { mailbox: "cia", text: "Old", mobileEditor: true }, "cia")).error.message).toMatch(/formatting/);
    expect((await mu("inbox:deleteSignature", { mailbox: "cia", mobileEditor: true }, "cia")).error.message).toMatch(/formatting/);
    expect((await mu("inbox:setSignature", { mailbox: box, text: "**Cia**", html, mobileEditor: true }, "cia")).error ?? null).toBeNull();
    expect((await mu("inbox:setSignature", { mailbox: box, text: "Cia", mobileEditor: true }, "cia")).error ?? null).toBeNull();
    expect((await q("inbox:signature", { mailbox: box }, "cia")).value).toEqual({ text: "Cia", html: null, from: box });
    expect((await mu("inbox:setSignature", { mailbox: box, text: "**Cia**", html, mobileEditor: true }, "cia")).error ?? null).toBeNull();
    expect((await mu("inbox:deleteSignature", { mailbox: box, mobileEditor: true }, "cia")).value).toBe(true);
    expect((await mu("inbox:setSignature", { mailbox: null, text: "Cia · Suporte" }, "cia")).error ?? null).toBeNull();
    const mine = (await q("inbox:signatures", {}, "cia")).value as any[];
    expect(mine.map((s) => [s.mailbox ?? null, s.text]).sort()).toEqual([[null, "Cia · Suporte"], ["cia", "Cia (pessoal)"]]);
    expect((await q("inbox:signatures", {}, "caio")).value).toEqual([]);

    // The reply carries the mailbox's effective signature, the composer's HTML and the localized quote line.
    const rich = await mu(
      "inbox:reply",
      { threadId: t._id, text: "Olá, Marina!", bodyHtml: "<p>Olá, <b>Marina</b>!<script>alert(1)</script></p>", quoteHeader: "Em 10 de nov. de 2026, Marina Costa escreveu:" },
      "cia",
    );
    expect(rich.error ?? null).toBeNull();
    const e = await sentEmail(rich.value.emailId);
    expect(e.text).toContain("-- \nCia · Suporte");
    expect(e.html).toContain("gmail_signature");
    expect(e.html).toContain("<b>Marina</b>");
    expect(e.html).not.toContain("<script");
    expect(e.html).toContain("Em 10 de nov. de 2026, Marina Costa escreveu:");
    // signature: false sends none.
    const none = await mu("inbox:reply", { threadId: t._id, text: "Sem.", signature: false }, "cia");
    expect((await sentEmail(none.value.emailId)).text).not.toContain("-- \n");
    // A new conversation from her personal mailbox: that mailbox's signature (its HTML).
    const own = await mu("inbox:compose", { mailbox: "cia", to: ["ana@user.test"], subject: "Oi", text: "Oi Ana." }, "cia");
    expect(own.error ?? null).toBeNull();
    expect((await sentEmail(own.value.emailId)).html).toContain("<b>Cia</b> pessoal");

    // Only mailboxes she sees; the admin never sees her personal one; a signature needs text, within the limits.
    expect((await mu("inbox:setSignature", { mailbox: "privacy", text: "x" }, "cia")).error.message).toMatch(/no access/);
    expect((await mu("inbox:setSignature", { mailbox: "cia", text: "x" }, "cris")).error.message).toMatch(/no access/);
    expect((await q("inbox:signature", { mailbox: "cia" }, "cris")).error.message).toMatch(/no access/);
    expect((await mu("inbox:setSignature", { text: "  " }, "cia")).error.message).toMatch(/text part/);
    expect((await mu("inbox:setSignature", { text: "x".repeat(5001) }, "cia")).error.message).toMatch(/at most 5k/);
    expect((await mu("inbox:setSignature", { text: "x", html: "x".repeat(20_001) }, "cia")).error.message).toMatch(/at most 20k/);
    expect((await call("mutation", "inbox:setSignature", { text: "x" })).error.message).toMatch(/unauthenticated/);
    expect((await call("query", "inbox:drafts", {})).error.message).toMatch(/unauthenticated/);
    expect((await mu("inbox:setSignature", { text: "x" }, "stranger")).error.message).toMatch(/not a member/);

    // Deleting the personal one falls back to the default; deleting twice says there was none.
    expect((await mu("inbox:deleteSignature", { mailbox: "cia" }, "cia")).value).toBe(true);
    expect((await mu("inbox:deleteSignature", { mailbox: "cia" }, "cia")).value).toBe(false);
    expect((await q("inbox:signature", { mailbox: "cia" }, "cia")).value).toMatchObject({ text: "Cia · Suporte", from: null });

    // Caio saves one for cs, then loses cs: it is no longer listed, and he cannot read it.
    expect((await mu("inbox:setSignature", { mailbox: "cs", text: "Caio" }, "caio")).error ?? null).toBeNull();
    expect((await q("inbox:signatures", {}, "caio")).value).toHaveLength(1);
    expect((await admin.inbox.addMember({ user_id: "caio", mailboxes: [] })).error).toBeNull();
    expect((await q("inbox:signatures", {}, "caio")).value).toEqual([]);
    expect((await q("inbox:signature", { mailbox: "cs" }, "caio")).error.message).toMatch(/no access/);
    expect((await admin.inbox.addMember({ user_id: "caio", mailboxes: ["cs"] })).error).toBeNull();
    expect((await q("inbox:signature", { mailbox: "cs" }, "caio")).value).toMatchObject({ text: "Caio", from: "cs" });
  });

  it("drafts: the cap counts only drafts the member can still reach", async () => {
    const mu = (fn: string, args: unknown) => call("mutation", fn, args, "user:dora");
    expect((await admin.inbox.addMember({ user_id: "dora", mailboxes: ["cs"] })).error).toBeNull();
    for (let i = 0; i < 200; i++) expect((await mu("inbox:saveDraft", { kind: "compose", mailbox: "cs", text: `d${i}` })).error ?? null).toBeNull();
    expect((await mu("inbox:saveDraft", { kind: "compose", mailbox: "cs", text: "one more" })).error.message).toMatch(/at most 200 drafts/);
    // Dora moves to privacy: her cs drafts are out of reach, so they make room instead of blocking her.
    expect((await admin.inbox.addMember({ user_id: "dora", mailboxes: ["privacy"] })).error).toBeNull();
    expect((await mu("inbox:saveDraft", { kind: "compose", mailbox: "privacy", text: "novo" })).error ?? null).toBeNull();
    expect((await call("query", "inbox:drafts", {}, "user:dora")).value).toHaveLength(1);
  });

  it("drafts: private to the member, one per thread and kind, kept with their files, removed on send and after 30 days", async () => {
    const t = await inboundTo("cs", "Rascunhos", "draft-1@user.test");
    const q = (fn: string, args: unknown, who: string) => call("query", fn, args, `user:${who}`);
    const mu = (fn: string, args: unknown, who: string) => call("mutation", fn, args, `user:${who}`);
    const file = await upload("cia", new TextEncoder().encode("rascunho"), "text/plain");

    const d1 = await mu("inbox:saveDraft", { kind: "reply", threadId: t._id, text: "Olá", cc: ["fin@user.test"], attachments: [{ file, filename: "r.txt", contentType: "text/plain" }] }, "cia");
    expect(d1.error ?? null).toBeNull();
    // Saving again without the id (another device) replaces the same reply draft.
    // The files are sent back as read (with their size), which the server ignores: sizes come from storage.
    const d2 = await mu("inbox:saveDraft", { kind: "reply", threadId: t._id, text: "Olá, Marina", bodyHtml: "<p>Olá, <b>Marina</b></p>", attachments: [{ file, filename: "r.txt", contentType: "text/plain", size: 1 }] }, "cia");
    expect(d2.value.id).toBe(d1.value.id);
    const note = await mu("inbox:saveDraft", { kind: "note", threadId: t._id, text: "nota" }, "cia");
    expect(note.value.id).not.toBe(d1.value.id);
    const list = (await q("inbox:drafts", {}, "cia")).value as any[];
    expect(list.map((d) => d.kind)).toEqual(["note", "reply"]);
    expect(list[1]).toMatchObject({ _id: d1.value.id, userId: "cia", kind: "reply", threadId: t._id, mailbox: "cs", to: [], cc: [], bcc: [], subject: "", text: "Olá, Marina", bodyHtml: "<p>Olá, <b>Marina</b></p>", attachments: [{ file, filename: "r.txt", contentType: "text/plain" }] });
    // Each file carries its stored size, so a reopened draft knows whether a scheduled send would need links.
    expect(list[1].attachments[0].size).toBe(8);
    expect((await q("inbox:drafts", { threadId: t._id }, "cia")).value).toHaveLength(2);

    // Another member of the mailbox sees none of them and cannot touch them; nor can an admin.
    expect((await q("inbox:drafts", {}, "caio")).value).toEqual([]);
    expect((await q("inbox:drafts", { threadId: t._id }, "caio")).value).toEqual([]);
    expect((await mu("inbox:deleteDraft", { id: d1.value.id }, "caio")).error.message).toMatch(/draft not found/);
    expect((await mu("inbox:saveDraft", { id: d1.value.id, kind: "reply", threadId: t._id, text: "mine" }, "cris")).error.message).toMatch(/draft not found/);
    expect((await mu("inbox:reply", { threadId: t._id, text: "x", draftId: d1.value.id }, "caio")).error.message).toMatch(/draft not found/);
    // Only one's own uploads; only threads and mailboxes one sees; the kind's fields.
    expect((await mu("inbox:saveDraft", { kind: "reply", threadId: t._id, text: "x", attachments: [{ file, filename: "r.txt", contentType: "text/plain" }] }, "caio")).error.message).toMatch(/not an upload of yours/);
    expect((await mu("inbox:saveDraft", { kind: "reply", threadId: t._id, text: "x" }, "agent-2")).error.message).toMatch(/no access/);
    expect((await mu("inbox:saveDraft", { kind: "compose", mailbox: "privacy", text: "x" }, "cia")).error.message).toMatch(/no access/);
    expect((await mu("inbox:saveDraft", { kind: "compose", text: "x" }, "cia")).error.message).toMatch(/mailbox: required/);
    expect((await mu("inbox:saveDraft", { kind: "compose", mailbox: "cs", threadId: t._id, text: "x" }, "cia")).error.message).toMatch(/no thread/);
    expect((await mu("inbox:saveDraft", { kind: "reply", text: "x" }, "cia")).error.message).toMatch(/threadId: required/);
    expect((await mu("inbox:saveDraft", { kind: "forward", threadId: t._id, text: "x" }, "cia")).error.message).toMatch(/not found in this thread/);
    expect((await mu("inbox:saveDraft", { kind: "reply", threadId: t._id, text: "x".repeat(50_001) }, "cia")).error.message).toMatch(/at most 50k/);
    const many = Array.from({ length: 51 }, (_, i) => `p${i}@user.test`);
    expect((await mu("inbox:saveDraft", { kind: "compose", mailbox: "cs", to: many, text: "x" }, "cia")).error.message).toMatch(/at most 50 recipients/);
    // A file still uploading may wait in a draft (it is checked when sent).
    const pending = await upload("cia", new TextEncoder().encode("wait"), "text/plain", false);
    const withPending = await mu("inbox:saveDraft", { kind: "compose", mailbox: "cs", to: ["x@user.test"], subject: "s", text: "t", attachments: [{ file: pending, filename: "p.txt", contentType: "text/plain" }] }, "cia");
    expect(withPending.error ?? null).toBeNull();
    expect((await mu("inbox:deleteDraft", { id: withPending.value.id }, "cia")).value).toBe(true);
    expect((await mu("inbox:deleteDraft", { id: withPending.value.id }, "cia")).value).toBe(false);

    // A failed send keeps the draft; a sent reply deletes it in the same transaction (and only it).
    expect((await mu("inbox:reply", { threadId: t._id, text: "x", cc: many, draftId: d1.value.id }, "cia")).error.message).toMatch(/at most 50/);
    expect(((await q("inbox:drafts", {}, "cia")).value as any[]).some((d) => d._id === d1.value.id)).toBe(true);
    const sent = await mu("inbox:reply", { threadId: t._id, text: "Olá, Marina", attachments: list[1].attachments, draftId: d1.value.id }, "cia");
    expect(sent.error ?? null).toBeNull();
    expect(((await q("inbox:drafts", {}, "cia")).value as any[]).map((d) => d._id)).toEqual([note.value.id]);
    // A draft already gone (sent on another device) does not stop the send.
    expect((await mu("inbox:reply", { threadId: t._id, text: "De novo", draftId: d1.value.id }, "cia")).error ?? null).toBeNull();
    // The note, a forward and a new conversation consume theirs too.
    expect((await mu("inbox:note", { threadId: t._id, text: "@[Caio] nota", draftId: note.value.id }, "cia")).error ?? null).toBeNull();
    const inboundMsg = (await q("inbox:thread", { threadId: t._id }, "cia")).value.messages.find((m: any) => m.direction === "inbound");
    const fwd = await mu("inbox:saveDraft", { kind: "forward", threadId: t._id, messageId: inboundMsg._id, to: ["boss@user.test"], subject: "Fwd: Rascunhos", text: "Veja." }, "cia");
    expect(fwd.error ?? null).toBeNull();
    expect((await mu("inbox:forward", { threadId: t._id, messageId: inboundMsg._id, to: ["boss@user.test"], subject: "Fwd: Rascunhos", text: "Veja.", draftId: fwd.value.id }, "cia")).error ?? null).toBeNull();
    const cmp = await mu("inbox:saveDraft", { kind: "compose", mailbox: "cia", to: ["ana@user.test"], subject: "Pessoal", text: "Oi" }, "cia");
    expect(((await q("inbox:drafts", {}, "cia")).value as any[]).map((d) => d._id)).toEqual([cmp.value.id]);
    expect((await mu("inbox:compose", { mailbox: "cia", to: ["ana@user.test"], subject: "Pessoal", text: "Oi", draftId: cmp.value.id }, "cia")).error ?? null).toBeNull();
    expect((await q("inbox:drafts", {}, "cia")).value).toEqual([]);

    // Lost access: Caio's draft in cs is not returned while he cannot see cs.
    const cd = await mu("inbox:saveDraft", { kind: "compose", mailbox: "cs", to: ["x@user.test"], subject: "s", text: "t" }, "caio");
    expect(cd.error ?? null).toBeNull();
    expect((await admin.inbox.addMember({ user_id: "caio", mailboxes: [] })).error).toBeNull();
    expect((await q("inbox:drafts", {}, "caio")).value).toEqual([]);
    expect((await q("inbox:drafts", { threadId: t._id }, "caio")).error.message).toMatch(/no access/);
    expect((await admin.inbox.addMember({ user_id: "caio", mailboxes: ["cs"] })).error).toBeNull();
    expect(((await q("inbox:drafts", {}, "caio")).value as any[]).map((d) => d._id)).toEqual([cd.value.id]);

    // Deleting the conversation deletes everyone's drafts on it.
    const doomed = await inboundTo("cs", "Rascunho apagado", "draft-2@user.test");
    expect((await mu("inbox:saveDraft", { kind: "reply", threadId: doomed._id, text: "x" }, "caio")).error ?? null).toBeNull();
    expect((await mu("inbox:deleteThread", { threadId: doomed._id }, "cris")).value).toMatchObject({ deleted: true });
    expect(((await q("inbox:drafts", {}, "caio")).value as any[]).map((d) => d._id)).toEqual([cd.value.id]);

    // Untouched for 30 days: removed by the daily prune; a fresher one stays.
    const fresh = await mu("inbox:saveDraft", { kind: "compose", mailbox: "cia", to: [], subject: "", text: "novo" }, "cia");
    await call("mutation", "testing:ageDrafts", { userId: "caio", at: Date.now() - 31 * 24 * 3600 * 1000 });
    expect((await call("mutation", "testing:pruneDrafts", {})).value).toBe(1);
    expect((await q("inbox:drafts", {}, "caio")).value).toEqual([]);
    expect(((await q("inbox:drafts", {}, "cia")).value as any[]).map((d) => d._id)).toEqual([fresh.value.id]);
  });

  it("saved replies: per mailbox, read and created by its members, changed by their author or an admin", async () => {
    const q = (fn: string, args: unknown, who: string) => call("query", fn, args, `user:${who}`);
    const mu = (fn: string, args: unknown, who: string) => call("mutation", fn, args, `user:${who}`);
    const r1 = await mu("inbox:saveSavedReply", { mailbox: "cs", title: "Reembolso", text: "Olá, {primeiro_nome}! Seu reembolso do pedido #{numero} saiu.", bodyHtml: "<p>Olá, {primeiro_nome}!</p>" }, "cia");
    expect(r1.error ?? null).toBeNull();
    expect((await mu("inbox:saveSavedReply", { mailbox: "cs", title: "  agradecimento ", text: "Obrigada, {nome}. {agente}, {caixa}" }, "caio")).error ?? null).toBeNull();
    // Every member of the mailbox reads them, by title; stored as written (the clients fill the variables).
    const list = (await q("inbox:savedReplies", { mailbox: "cs" }, "caio")).value as any[];
    expect(list.map((r) => r.title)).toEqual(["agradecimento", "Reembolso"]);
    expect(list[1]).toMatchObject({ _id: r1.value.id, mailbox: "cs", createdBy: "cia", text: "Olá, {primeiro_nome}! Seu reembolso do pedido #{numero} saiu.", bodyHtml: "<p>Olá, {primeiro_nome}!</p>" });
    expect((await q("inbox:savedReplies", { mailbox: "cs" }, "cris")).value).toHaveLength(2);

    // Only its author or an admin changes or deletes one; the author stays when an admin edits it.
    expect((await mu("inbox:saveSavedReply", { id: r1.value.id, mailbox: "cs", title: "Meu", text: "x" }, "caio")).error.message).toMatch(/only its author or an admin/);
    expect((await mu("inbox:deleteSavedReply", { id: r1.value.id }, "caio")).error.message).toMatch(/only its author or an admin/);
    expect((await mu("inbox:saveSavedReply", { id: r1.value.id, mailbox: "cs", title: "Reembolso aprovado", text: "Olá, {primeiro_nome}!" }, "cris")).error ?? null).toBeNull();
    const edited = ((await q("inbox:savedReplies", { mailbox: "cs" }, "cia")).value as any[]).find((r) => r._id === r1.value.id);
    expect(edited).toMatchObject({ title: "Reembolso aprovado", createdBy: "cia", text: "Olá, {primeiro_nome}!" });
    expect(edited.bodyHtml).toBeUndefined();
    expect((await mu("inbox:saveSavedReply", { id: r1.value.id, mailbox: "cs", title: "De novo", text: "y" }, "cia")).error ?? null).toBeNull();
    // A saved reply stays in its mailbox: editing it as another mailbox's is "not found".
    expect((await mu("inbox:saveSavedReply", { id: r1.value.id, mailbox: "cia", title: "x", text: "y" }, "cia")).error.message).toMatch(/not found/);

    // Members of other mailboxes neither read nor write them; a personal mailbox's are its owner's only.
    expect((await q("inbox:savedReplies", { mailbox: "cs" }, "agent-2")).error.message).toMatch(/no access/);
    expect((await mu("inbox:saveSavedReply", { mailbox: "cs", title: "x", text: "y" }, "agent-2")).error.message).toMatch(/no access/);
    expect((await mu("inbox:deleteSavedReply", { id: r1.value.id }, "agent-2")).error.message).toMatch(/no access/);
    const p = await mu("inbox:saveSavedReply", { mailbox: "cia", title: "Pessoal", text: "Abraço, {agente}" }, "cia");
    expect(p.error ?? null).toBeNull();
    expect((await q("inbox:savedReplies", { mailbox: "cia" }, "cia")).value).toHaveLength(1);
    expect((await q("inbox:savedReplies", { mailbox: "cia" }, "cris")).error.message).toMatch(/no access/);
    expect((await mu("inbox:deleteSavedReply", { id: p.value.id }, "cris")).error.message).toMatch(/no access/);

    // Validation: a title and a text, within the limits.
    expect((await mu("inbox:saveSavedReply", { mailbox: "cs", title: " ", text: "y" }, "cia")).error.message).toMatch(/title: required/);
    expect((await mu("inbox:saveSavedReply", { mailbox: "cs", title: "x".repeat(201), text: "y" }, "cia")).error.message).toMatch(/at most 200 characters/);
    expect((await mu("inbox:saveSavedReply", { mailbox: "cs", title: "x", text: "" }, "cia")).error.message).toMatch(/text: required/);
    expect((await mu("inbox:saveSavedReply", { mailbox: "cs", title: "x", text: "y", bodyHtml: "x".repeat(200_001) }, "cia")).error.message).toMatch(/at most 200k/);

    // The author deletes theirs; an admin deletes anyone's.
    expect((await mu("inbox:deleteSavedReply", { id: r1.value.id }, "cia")).value).toBe(true);
    const other = ((await q("inbox:savedReplies", { mailbox: "cs" }, "cris")).value as any[])[0];
    expect((await mu("inbox:deleteSavedReply", { id: other._id }, "cris")).value).toBe(true);
    expect((await q("inbox:savedReplies", { mailbox: "cs" }, "cia")).value).toEqual([]);
    expect((await mu("inbox:deleteSavedReply", { id: other._id }, "cris")).error.message).toMatch(/not found/);

    // Removing a member removes their drafts and signatures (private data); added again, they start with none.
    expect((await admin.inbox.addMember({ user_id: "cleo", name: "Cleo", mailboxes: ["cs"] })).error).toBeNull();
    expect((await mu("inbox:saveDraft", { kind: "compose", mailbox: "cs", text: "x" }, "cleo")).error ?? null).toBeNull();
    expect((await mu("inbox:setSignature", { text: "Cleo" }, "cleo")).error ?? null).toBeNull();
    const removed = await mu("console:removeMember", { userId: "cleo" }, "cris");
    expect(removed.error ?? null).toBeNull();
    expect(removed.value).toBe(true);
    expect((await admin.inbox.addMember({ user_id: "cleo", name: "Cleo", mailboxes: ["cs"] })).error).toBeNull();
    expect((await q("inbox:drafts", {}, "cleo")).value).toEqual([]);
    expect((await q("inbox:signatures", {}, "cleo")).value).toEqual([]);
  });

  it("editing a scheduled send: a colleague's files stay, its links are not doubled, and it says whether it was signed", async () => {
    await composerSetup();
    const t = await inboundTo("cs", "Editar com arquivos", "edit-files@user.test");
    const at = Date.now() + 3_600_000;
    const mu = (fn: string, args: unknown, who: string) => call("mutation", fn, args, `user:${who}`);
    const pending = async (who: string) => ((await call("query", "inbox:thread", { threadId: t._id }, `user:${who}`)).value.messages as any[]).filter((m) => m.scheduledFor);
    const files = [
      { file: await upload("cia", new Uint8Array(10 * 1024 * 1024 + 1), "application/octet-stream"), filename: "a&b (1).bin", contentType: "application/octet-stream" },
      { file: await upload("cia", new TextEncoder().encode("pequeno"), "text/plain"), filename: "p.txt", contentType: "text/plain" },
    ];
    const typed = "Segue.\n\n--\n> como combinado";
    const first = (await mu("inbox:reply", { threadId: t._id, text: typed, bodyHtml: "<p>Segue.</p>", sendAt: at, signature: false, attachments: files }, "cia")).value;
    const [m] = await pending("caio");
    expect(m).toMatchObject({ emailId: first.emailId, signed: false });
    const written = withoutFileLinks(m);
    expect(written).toEqual({ text: typed, html: "<p>Segue.</p>" });

    // Caio edits what Cia scheduled. Only that send's files, and only as its replacement.
    const args = { threadId: t._id, text: written.text, bodyHtml: written.html, sendAt: at + 1000, attachments: files };
    expect((await mu("inbox:reply", args, "caio")).error.message).toMatch(/not an upload of yours/);
    const stray = { file: await upload("cia", new TextEncoder().encode("outro"), "text/plain"), filename: "outro.txt", contentType: "text/plain" };
    expect((await mu("inbox:reply", { ...args, replaceEmailId: first.emailId, attachments: [...files, stray] }, "caio")).error.message).toMatch(/outro.txt: not an upload of yours/);
    const other = await inboundTo("cs", "Outra conversa", "edit-files-2@user.test");
    expect((await mu("inbox:reply", { ...args, threadId: other._id, replaceEmailId: first.emailId }, "caio")).error.message).toMatch(/no longer pending/);
    expect(await pending("cia")).toMatchObject([{ emailId: first.emailId }]);
    await mu("inbox:setSignature", { mailbox: null, text: "Caio" }, "caio");
    const edited = await mu("inbox:reply", { ...args, replaceEmailId: first.emailId }, "caio");
    expect(edited.error ?? null).toBeNull();
    const now = await pending("cia");
    expect(now).toMatchObject([{ emailId: edited.value.emailId, signed: true }]);
    expect(now[0].text.match(/Arquivos para baixar/g)).toHaveLength(1);
    expect(now[0].html.match(/Arquivos para baixar/g)).toHaveLength(1);
    // Gone (replaced): its files open nothing any more.
    expect((await mu("inbox:reply", { ...args, replaceEmailId: first.emailId }, "caio")).error.message).toMatch(/no longer pending/);
    expect((await mu("inbox:cancelScheduled", { emailId: edited.value.emailId }, "caio")).value).toMatchObject({ ok: true });
    await mu("inbox:deleteSignature", { mailbox: null }, "caio");
  });

  it.each(["compose", "forward"])("editing a scheduled %s: a colleague's files stay; once it is canceled, that is the reason given", async (kind) => {
    await composerSetup();
    const mu = (fn: string, args: unknown, who: string) => call("mutation", fn, args, `user:${who}`);
    const t = await inboundTo("cs", `Editar ${kind}`, `edit-${kind}@user.test`);
    const [source] = (await call("query", "inbox:thread", { threadId: t._id }, "user:cia")).value.messages;
    const attachments = [{ file: await upload("cia", new TextEncoder().encode("da Cia"), "text/plain"), filename: "cia.txt", contentType: "text/plain" }];
    const args = {
      ...(kind === "compose" ? { mailbox: "cs" } : { threadId: t._id, messageId: source._id }),
      to: ["dest@user.test"], subject: "Agendado", text: "Oi", sendAt: Date.now() + 3_600_000, attachments,
    };
    const first = (await mu(`inbox:${kind}`, args, "cia")).value;
    expect((await mu(`inbox:${kind}`, args, "caio")).error.message).toMatch(/not an upload of yours/);
    const edited = await mu(`inbox:${kind}`, { ...args, text: "Oi de novo", replaceEmailId: first.emailId }, "caio");
    expect(edited.error ?? null).toBeNull();
    expect((await mu("inbox:cancelScheduled", { emailId: edited.value.emailId }, "cia")).value).toMatchObject({ ok: true });
    expect((await mu(`inbox:${kind}`, { ...args, replaceEmailId: edited.value.emailId }, "caio")).error.message).toMatch(/no longer pending/);
  });

  it("composer sends: files past the limit are linked in the HTML body too; text-only sends are unchanged", async () => {
    const t = await inboundTo("cs", "Arquivo grande", "big-1@user.test");
    const big = await upload("cia", new Uint8Array(10 * 1024 * 1024 + 1), "application/octet-stream");
    const r = await call("mutation", "inbox:reply", { threadId: t._id, text: "Segue.", bodyHtml: "<p>Segue.</p>", signature: false, attachments: [{ file: big, filename: "a&b.bin", contentType: "application/octet-stream" }] }, "user:cia");
    expect(r.error ?? null).toBeNull();
    const e = await sentEmail(r.value.emailId);
    expect(e.text).toMatch(/Arquivos para baixar \(links válidos até \d{4}-\d{2}-\d{2}\):\na&b\.bin \(10\.0 MB\): \S+/);
    expect(e.html).toMatch(/Arquivos para baixar[^<]*<br>\s*<a href="[^"]+">a&amp;b\.bin<\/a> \(10\.0 MB\)/);
    // Sent now, the links work 7 days from now.
    expect(e.text).toContain(`links válidos até ${new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10)}`);
    // Linked files remain usable for at least a day after the scheduled time.
    const later = Date.now() + 3_600_000;
    const sched = await call("mutation", "inbox:reply", { threadId: t._id, text: "Amanhã.", sendAt: later, signature: false, attachments: [{ file: big, filename: "a&b.bin", contentType: "application/octet-stream" }] }, "user:cia");
    expect(sched.value.status).toBe("scheduled");
    expect((await sentEmail(sched.value.emailId)).text).toContain("Arquivos para baixar");
    await call("mutation", "inbox:cancelScheduled", { emailId: sched.value.emailId }, "user:cia");
    const tooLate = await call("mutation", "inbox:reply", { threadId: t._id, text: "Later", sendAt: Date.now() + 7 * 86400000, attachments: [{ file: big, filename: "big.bin", contentType: "application/octet-stream" }] }, "user:cia");
    expect(tooLate.error.message).toMatch(/6 days ahead/);
    const small = await upload("cia", new TextEncoder().encode("pequeno"), "text/plain");
    const ok = await call("mutation", "inbox:reply", { threadId: t._id, text: "Amanhã.", sendAt: later, signature: false, attachments: [{ file: small, filename: "p.txt", contentType: "text/plain" }] }, "user:cia");
    expect(ok.value).toMatchObject({ status: "scheduled" });
    expect((await sentEmail(ok.value.emailId)).text).not.toContain("Arquivos para baixar");
    expect((await call("mutation", "inbox:cancelScheduled", { emailId: ok.value.emailId }, "user:cia")).value).toMatchObject({ ok: true });
    // A text-only reply from an old client: the text becomes the HTML (no card), as before.
    const old = await call("mutation", "inbox:reply", { threadId: t._id, text: "Só texto." }, "user:caio");
    expect(old.error ?? null).toBeNull();
    expect((await sentEmail(old.value.emailId)).html).toContain("Só texto.");
    expect((await call("mutation", "inbox:reply", { threadId: t._id, text: "x", quoteHeader: "x".repeat(1001) }, "user:caio")).error.message).toMatch(/quoteHeader: at most 1k/);
  });

  // ------------------------------------------------------------------------------------------- conversation state
  // Shared `ea` (Eva and Edu) and `eb` (Eva and Eli), and Eva's personal `eia`. Edu never sees `eb` or `eia`; Eli never
  // sees `ea` or `eia`.
  let stateReady = false;
  const stateSetup = async () => {
    if (stateReady) return;
    stateReady = true;
    for (const name of ["ea", "eb"]) expect((await admin.inbox.upsertMailbox({ name, address: `${name}@acme.test` })).error).toBeNull();
    expect((await admin.inbox.addMember({ user_id: "eva", name: "Eva", mailboxes: ["ea", "eb"] })).error).toBeNull();
    expect((await admin.inbox.addMember({ user_id: "edu", name: "Edu", mailboxes: ["ea"] })).error).toBeNull();
    expect((await admin.inbox.addMember({ user_id: "eli", name: "Eli", mailboxes: ["eb"] })).error).toBeNull();
    expect((await admin.inbox.upsertMailbox({ name: "eia", address: "eia@acme.test", owner: "eva" })).error).toBeNull();
  };
  const threadIn = async (to: string, subject: string) => {
    const m = inbound("rita@user.test", `${to}@acme.test`, mime({ from: '"Rita Lima" <rita@user.test>', to: `${to}@acme.test`, subject, text: "Oi.", id: `${subject.replace(/\W/g, "-")}@user.test` }));
    await worker.email(m.msg as never, env as never, createExecutionContext());
    expect(m.out.rejected).toBeNull();
    const t = ((await call("query", "inbox:threads", { mailbox: to }, "user:eva")).value.page as any[]).find((x) => x.subject === subject);
    expect(t).toBeTruthy();
    await new Promise((r) => setTimeout(r, 5));
    return t._id as string;
  };
  const q = async (fn: string, args: unknown, who: string) => {
    const r = await call("query", fn, args, `user:${who}`);
    if (r.error) throw new Error(r.error.message);
    return r.value;
  };
  const mu = async (fn: string, args: unknown, who: string) => {
    const r = await call("mutation", fn, args, `user:${who}`);
    if (r.error) throw new Error(r.error.message);
    return r.value;
  };
  const refused = async (kind: "query" | "mutation", fn: string, args: unknown, who: string) => (await call(kind, fn, args, `user:${who}`)).error?.message as string | undefined;
  const subjects = (v: { page: any[] }) => v.page.map((t) => t.subject);

  it("changes only the signed-in member's inbox name", async () => {
    await stateSetup();
    expect((await admin.inbox.addMember({ user_id: "profile-user", name: "Original", mailboxes: [] })).error).toBeNull();
    const before = await q("inbox:me", {}, "edu");
    await mu("inbox:setDisplayName", { name: "  Eva Silva  " }, "profile-user");
    expect((await q("inbox:me", {}, "profile-user")).name).toBe("Eva Silva");
    expect(await q("inbox:me", {}, "edu")).toEqual(before);
    expect(await refused("mutation", "inbox:setDisplayName", { name: "A\nB" }, "profile-user")).toMatch(/invalid display/);
    expect(await refused("mutation", "inbox:setDisplayName", { name: "A" }, "stranger")).toMatch(/not a member/);
  });

  it("stars and pins go with the member, and with a conversation the mailbox's retention deleted", async () => {
    await stateSetup();
    const member = () => admin.inbox.addMember({ user_id: "mara", name: "Mara", mailboxes: ["ea"] });
    const list = async (who: string) => (await q("inbox:folder", { kind: "starred" }, who)).rows.map((r: { id: string }) => r.id);
    const star = (threadId: string, who: string) => mu("inbox:setMark", { threadId, kind: "starred", enabled: true }, who);
    const kept = await threadIn("ea", "marked and kept");
    const purged = await threadIn("ea", "marked and purged");
    expect((await member()).error).toBeNull();
    await star(kept, "mara");
    await star(purged, "mara");
    await mu("console:removeMember", { userId: "mara" }, "root-1");
    expect((await member()).error).toBeNull();
    expect(await list("mara")).toEqual([]);

    await star(kept, "mara");
    await star(purged, "mara");
    expect((await call("mutation", "testing:purgeThread", { threadId: purged })).value).toBe(1);
    expect(await list("mara")).toEqual([kept]);
    await mu("console:removeMember", { userId: "mara" }, "root-1");
    await mu("inbox:deleteThread", { threadId: kept }, "root-1");
  });

  it("stars and pins are private, idempotent, scoped to visible mailboxes and removed with the conversation", async () => {
    await stateSetup();
    const threadId = await threadIn("ea", "private bookmarks");
    const personal = await threadIn("eia", "personal bookmarks");
    const args = { threadId, kind: "starred", enabled: true };
    await mu("inbox:setMark", args, "eva");
    await mu("inbox:setMark", args, "eva");
    await mu("inbox:setMark", { ...args, kind: "pinned" }, "eva");
    const list = async (who: string) => (await q("inbox:folder", { kind: "starred" }, who)).rows;
    expect(await list("eva")).toMatchObject([{ threadId }]);
    expect(await list("edu")).toEqual([]);
    expect((await q("inbox:thread", { threadId }, "edu")).marks).toEqual([]);
    expect(await refused("mutation", "inbox:setMark", { ...args, threadId: personal }, "edu")).toMatch(/no access/);
    await mu("inbox:setMark", { ...args, enabled: false }, "eva");
    expect((await q("inbox:thread", { threadId }, "eva")).marks).toEqual(["pinned"]);
    await mu("inbox:setMark", { ...args, threadId: personal }, "eva");
    await mu("inbox:deleteThread", { threadId: personal }, "eva");
    expect(await list("eva")).toEqual([]);
  });

  it("search operators restrict both the matching message and the visible mailboxes", async () => {
    await stateSetup();
    const threadId = await threadIn("ea", "Teste Operador");
    const tag = await mu("inbox:createTag", { mailbox:"ea", name:"Com ação" }, "eva");
    await mu("inbox:addTag", {threadId, tag}, "eva");
    await mu("inbox:assign", {threadId, userId:"eva"}, "eva");
    const query = 'operador tag:"com acao" status:open assignee:me is:unread from:rita@user.test to:ea@acme.test has:attachment direction:inbound after:2020-01-01';
    const rows = async (query:string, who = "eva") => (await q("inbox:searchPage", { query, mailbox:"ea" }, who)).page;
    expect(await rows(query)).toMatchObject([{threadId}]);
    expect(await rows(query, "eli")).toEqual([]);
    expect(await rows(query, "edu")).toEqual([]);
    expect(await rows(query+" before:2020-02-01")).toEqual([]);
    expect(await rows(query.replace("direction:inbound","direction:outbound"))).toEqual([]);
    expect(await refused("query","inbox:searchPage",{query,after:{mailbox:"eb",cursor:null,snoozed:false}},"edu")).toMatch(/not found/);
    await mu("inbox:deleteTag", { tagId:tag }, "eva");
  });

  it("walks active and snoozed ranges once, crosses mailboxes and rejects invalid dates", async () => {
    await stateSetup();
    const ids = [await threadIn("eb", "Walk other box"), await threadIn("ea", "Walk snoozed")];
    await mu("inbox:snooze", { threadId: ids[1], until: Date.now() + 3600000 }, "eva");
    try {
      for (let i = 0; i < 3; i++) ids.push(await threadIn("ea", "Walk active " + i));
      const walk = async (args: {query:string; contact?: string}) => {
        const found: string[] = [];
        let after;
        for (let i = 0; i < 10; i++) {
          const page = await q("inbox:searchPage", { ...args, limit: 2, ...(after ? {after} : {}) }, "eva");
          for (const hit of page.page) if (ids.includes(hit.threadId)) found.push(hit.threadId);
          after = page.after;
          if (!after) { expect(i).toBeGreaterThan(0); return found.sort(); }
        }
        throw new Error("search cursor did not terminate");
      };
      expect(await walk({ query:"walk from:rita@user.test" })).toEqual([...ids].sort());
      expect(await walk({ query:"", contact:"RITA@user.test" })).toEqual([...ids].sort());
      expect(await walk({ query:"", contact:"another@user.test" })).toEqual([]);
      expect(await refused("query", "inbox:searchPage", {query:"before:2026-02-30"}, "eva")).toMatch(/invalid search date/);
    } finally {
      for (const threadId of ids) await mu("inbox:deleteThread", {threadId}, "root-1");
    }
  }, 30000);

  it("continues a merged global folder across mailboxes without losing the tail of a partially consumed range", async () => {
    await stateSetup();
    const a = await threadIn("ea", "Folder older");
    const b = await threadIn("eb", "Folder middle");
    const c = await threadIn("ea", "Folder newer");
    const first = await q("inbox:folder", {kind:"unassigned",limit:2}, "eva");
    expect(first.rows.map((r: {id:string})=>r.id)).toEqual([c,b]);
    expect(first.more).toBe(true);
    const second = await q("inbox:folder", {kind:"unassigned",limit:2,after:first.after}, "eva");
    expect(second.rows[0].id).toBe(a);
    const forged = { ...first.after, streams:[{mailbox:"eb",status:"open",cursor:null}] };
    expect((await q("inbox:folder", {kind:"unassigned",after:forged}, "edu")).rows).toEqual([]);
  });

  it("lib:maintain: the email component's own cron (hasUnread backfill, overdue snoozes) runs with the app's", async () => {
    const crons = composeApp({ schema, functions, app, http }).crons;
    expect(JSON.stringify(crons)).toContain("lib:maintain");
  });

  it("tags: per mailbox, managed and applied by who sees it; a view and the counts narrowed by tag", async () => {
    await stateSetup();
    const t1 = await threadIn("ea", "tag one");
    const t2 = await threadIn("ea", "tag two");
    const t3 = await threadIn("ea", "tag three");
    const t4 = await threadIn("eb", "tag four");
    const t5 = await threadIn("eia", "tag five");

    const urgent = (await mu("inbox:createTag", { mailbox: "ea", name: "Urgente", color: "red" }, "edu")) as string;
    const later = (await mu("inbox:createTag", { mailbox: "ea", name: "Depois" }, "eva")) as string;
    const billing = (await mu("inbox:createTag", { mailbox: "eb", name: "Cobrança", color: "blue" }, "eli")) as string;
    const mine = (await mu("inbox:createTag", { mailbox: "eia", name: "Pessoal", color: "purple" }, "eva")) as string;
    expect(await q("inbox:tags", { mailbox: "ea" }, "edu")).toMatchObject([
      { _id: urgent, mailbox: "ea", name: "Urgente", color: "red", order: 0 },
      { _id: later, mailbox: "ea", name: "Depois", color: "gray", order: 1 },
    ]);
    // Without a mailbox: every tag of the mailboxes the member sees, never another's.
    expect(((await q("inbox:tags", {}, "eva")) as any[]).map((t) => t.name).sort()).toEqual(["Cobrança", "Depois", "Pessoal", "Urgente"]);
    expect(((await q("inbox:tags", {}, "edu")) as any[]).map((t) => t._id)).toEqual([urgent, later]);
    expect(await refused("query", "inbox:tags", { mailbox: "eia" }, "edu")).toMatch(/no access/);
    expect(await refused("mutation", "inbox:createTag", { mailbox: "eb", name: "x" }, "edu")).toMatch(/no access/);
    expect(await refused("mutation", "inbox:createTag", { mailbox: "ea", name: "urgente" }, "eva")).toMatch(/already has a tag/);
    expect(await refused("mutation", "inbox:createTag", { mailbox: "ea", name: "x", color: "neon" }, "eva")).toMatch(/tag color/);
    // Rename and recolor; another mailbox's tag (an admin's personal one included) is not found.
    expect(await mu("inbox:updateTag", { tagId: later, name: "Mais tarde", color: "teal" }, "edu")).toBe(later);
    expect((await q("inbox:tags", { mailbox: "ea" }, "eva"))[1]).toMatchObject({ name: "Mais tarde", color: "teal" });
    for (const tagId of [mine, billing]) {
      expect(await refused("mutation", "inbox:updateTag", { tagId, name: "x" }, "edu")).toMatch(/tag not found/);
      expect(await refused("mutation", "inbox:deleteTag", { tagId }, "edu")).toMatch(/tag not found/);
    }

    // On threads: add, set, remove; only a tag of the thread's mailbox, only on a thread the member sees.
    expect(await mu("inbox:addTag", { threadId: t1, tag: urgent }, "edu")).toEqual([urgent]);
    expect(await mu("inbox:setTags", { threadId: t2, tags: [urgent, later] }, "eva")).toEqual([urgent, later]);
    expect(await mu("inbox:setTags", { threadId: t3, tags: [later] }, "eva")).toEqual([later]);
    expect(await mu("inbox:removeTag", { threadId: t2, tag: later }, "edu")).toEqual([urgent]);
    expect(await mu("inbox:addTag", { threadId: t5, tag: mine }, "eva")).toEqual([mine]);
    expect(await refused("mutation", "inbox:addTag", { threadId: t1, tag: billing }, "eva")).toMatch(/not a tag of mailbox ea/);
    expect(await refused("mutation", "inbox:addTag", { threadId: t4, tag: billing }, "edu")).toMatch(/no access/);
    expect(await refused("mutation", "inbox:addTag", { threadId: t5, tag: mine }, "edu")).toMatch(/no access/);
    expect((await q("inbox:thread", { threadId: t2 }, "eva")).thread.tags).toEqual([urgent]);

    // Views by tag: exact, newest first, in the tag's mailbox; a tag the member can't see is not found.
    expect(subjects(await q("inbox:view", { view: "all", tag: urgent }, "edu"))).toEqual(["tag two", "tag one"]);
    expect(subjects(await q("inbox:view", { view: "all", tag: urgent, limit: 1 }, "edu"))).toEqual(["tag two"]);
    expect(await q("inbox:view", { view: "all", tag: urgent, limit: 1 }, "edu")).toMatchObject({ isDone: false, partial: false });
    expect(subjects(await q("inbox:view", { view: "all", tag: later }, "eva"))).toEqual(["tag three"]);
    expect(subjects(await q("inbox:view", { view: "all", tag: mine }, "eva"))).toEqual(["tag five"]);
    expect(await refused("query", "inbox:view", { view: "all", tag: mine }, "edu")).toMatch(/tag not found/);
    expect(subjects((await q("inbox:threads", { mailbox: "ea", tag: urgent }, "edu")) as any)).toEqual(["tag two", "tag one"]);
    await mu("inbox:markRead", { threadId: t1 }, "eva");
    expect(subjects(await q("inbox:view", { view: "unread", tag: urgent }, "eva"))).toEqual(["tag two"]);
    // Counts per tag, for the tags of the member's mailboxes only.
    const counts = (await q("inbox:views", {}, "edu")) as any;
    expect(counts.tags).toEqual({ [urgent]: { threads: 2, unread: 1, capped: false }, [later]: { threads: 1, unread: 1, capped: false } });
    expect(Object.keys(((await q("inbox:views", {}, "eva")) as any).tags).sort()).toEqual([urgent, later, billing, mine].sort());

    // Deleting a tag takes it off its threads.
    expect(await mu("inbox:deleteTag", { tagId: later }, "edu")).toEqual({ deleted: true });
    expect((await q("inbox:thread", { threadId: t3 }, "eva")).thread.tags ?? []).toEqual([]);
    expect(await refused("query", "inbox:view", { view: "all", tag: later }, "eva")).toMatch(/tag not found/);
  });

  it("exact views: assigned, unread, waiting and snoozed across mailboxes, with the counts that match them", async () => {
    await stateSetup();
    const s1 = await threadIn("ea", "exact one");
    const s2 = await threadIn("eb", "exact two");
    const s3 = await threadIn("ea", "exact three");
    const s4 = await threadIn("eia", "exact four");
    // Only these four are open or waiting below: earlier threads of ea/eb/eia go to spam, out of the way.
    for (const mailbox of ["ea", "eb", "eia"]) {
      for (const t of (await q("inbox:threads", { mailbox }, "eva")).page as any[]) {
        if (![s1, s2, s3, s4].includes(t._id)) await mu("inbox:setStatus", { threadId: t._id, status: "spam" }, "eva");
      }
    }
    await mu("inbox:assign", { threadId: s1, userId: "edu" }, "eva");
    await mu("inbox:assign", { threadId: s3, userId: "eva" }, "edu");
    await mu("inbox:assign", { threadId: s2, userId: "eva" }, "eli");
    await mu("inbox:setStatus", { threadId: s2, status: "waiting" }, "eva");
    await mu("inbox:markRead", { threadId: s3 }, "eva");
    expect(await refused("mutation", "inbox:assign", { threadId: s4, userId: "eva" }, "eva")).toMatch(/personal mailbox has no assignment/);

    expect(subjects(await q("inbox:view", { view: "assigned" }, "eva"))).toEqual(["exact three", "exact two"]);
    expect(subjects(await q("inbox:view", { view: "assigned" }, "edu"))).toEqual(["exact one"]);
    expect(subjects(await q("inbox:view", { view: "assigned" }, "eli"))).toEqual([]);
    expect(subjects(await q("inbox:view", { view: "unread" }, "eva"))).toEqual(["exact four", "exact two", "exact one"]);
    expect(subjects(await q("inbox:view", { view: "unread" }, "edu"))).toEqual(["exact one"]);
    expect(subjects(await q("inbox:view", { view: "waiting" }, "eva"))).toEqual(["exact two"]);
    expect(subjects(await q("inbox:threads", { mailbox: "ea", assignee: "edu" }, "eva"))).toEqual(["exact one"]);
    expect(subjects(await q("inbox:threads", { mailbox: "ea", unread: true, status: "open" }, "eva"))).toContain("exact one");

    // The mailbox badges (`inbox:mailboxes`) leave snoozed threads out too.
    const badge = async (who: string, name: string) => {
      const b = ((await q("inbox:mailboxes", {}, who)) as any[]).find((x) => x.name === name);
      return { threads: b.threads, unread: b.unread };
    };
    // Over HTTP (an API key: shared mailboxes only), the same counts, and `snoozed` apart.
    const httpBadge = async (name: string) => (await admin.inbox.mailboxes()).data!.data.find((b) => b.name === name)!;
    const ea0 = await badge("eva", "ea");
    const eia0 = await badge("eva", "eia");
    expect(await httpBadge("ea")).toMatchObject({ ...ea0, snoozed: 0 });
    expect(await httpBadge("eia")).not.toHaveProperty("unread");
    expect(await httpBadge("eia")).not.toHaveProperty("snoozed");

    // Snoozed: out of every other view and count, listed soonest to wake first; Edu can't snooze in eb.
    const now = Date.now();
    expect(await mu("inbox:snooze", { threadId: s1, until: now + 7_200_000 }, "edu")).toBe(now + 7_200_000);
    await mu("inbox:snooze", { threadId: s4, until: now + 3_600_000 }, "eva");
    expect(await badge("eva", "ea")).toEqual({ threads: ea0.threads - 1, unread: ea0.unread - 1 });
    expect(await badge("edu", "ea")).toEqual({ threads: ea0.threads - 1, unread: ea0.unread - 1 });
    expect(await badge("eva", "eia")).toEqual({ threads: eia0.threads - 1, unread: eia0.unread - 1 });
    expect(((await q("inbox:mailboxes", {}, "eva")) as any[]).find((b) => b.name === "ea")).toMatchObject({ snoozed: 1 });
    expect(await httpBadge("ea")).toMatchObject({ threads: ea0.threads - 1, unread: ea0.unread - 1, snoozed: 1 });
    // The badge adds up with the default list.
    const listed = (await admin.inbox.threads({ mailbox: "ea", limit: 100 })).data!.page;
    expect({ threads: listed.length, unread: listed.reduce((n, t) => n + t.unreadCount, 0) }).toEqual({ threads: ea0.threads - 1, unread: ea0.unread - 1 });

    // HTTP: `GET /inbox/threads` leaves them out too; `snoozed=true` lists only them. Never a personal mailbox.
    const byKey = async (qs: string) => SELF.fetch(`${BASE}/inbox/threads?${qs}`, { headers: { authorization: "Bearer admin-secret" } });
    expect(((await admin.inbox.threads({ mailbox: "ea", limit: 100 })).data!.page as any[]).map((t) => t._id)).not.toContain(s1);
    expect(((await admin.inbox.threads({ mailbox: "ea", snoozed: true })).data!.page as any[]).map((t) => t._id)).toEqual([s1]);
    expect(((await (await byKey("mailbox=ea&snoozed=true")).json()) as any).page[0]).toMatchObject({ _id: s1, snoozed: true, snoozedUntil: now + 7_200_000 });
    expect((await byKey("mailbox=ea&snoozed=false")).status).toBe(200);
    expect(await (await byKey("mailbox=ea&snoozed=yes")).json()).toMatchObject({ statusCode: 422, name: "validation_error" });
    expect((await byKey("mailbox=eia&snoozed=true")).status).toBe(403);
    expect(await refused("mutation", "inbox:snooze", { threadId: s2, until: now + 3_600_000 }, "edu")).toMatch(/no access/);
    expect(await refused("mutation", "inbox:snooze", { threadId: s3, until: now - 1000 }, "eva")).toMatch(/in the future/);
    expect(await refused("mutation", "inbox:snooze", { threadId: s3, until: now + 400 * 86_400_000 }, "eva")).toMatch(/366 days/);
    expect(subjects(await q("inbox:view", { view: "snoozed" }, "eva"))).toEqual(["exact four", "exact one"]);
    expect(subjects(await q("inbox:view", { view: "snoozed" }, "edu"))).toEqual(["exact one"]);
    expect(subjects(await q("inbox:view", { view: "all" }, "eva"))).not.toContain("exact one");
    expect(subjects(await q("inbox:view", { view: "unread" }, "eva"))).toEqual(["exact two"]);
    expect(subjects(await q("inbox:view", { view: "assigned" }, "edu"))).toEqual([]);
    const { tags: _, ...eva } = (await q("inbox:views", {}, "eva")) as any;
    // `all` counts every status (the spam ones too), and matches its list.
    const all = (await q("inbox:view", { view: "all", limit: 300 }, "eva")).page as any[];
    expect(eva).toEqual({
      all: { threads: all.length, unread: all.reduce((n, t) => n + t.unreadCount, 0), capped: false },
      assigned: { threads: 2, unread: 1, capped: false },
      unread: { threads: 1, unread: 1, capped: false },
      waiting: { threads: 1, unread: 1, capped: false },
      snoozed: { threads: 2, unread: 2, capped: false },
    });
    expect(await q("inbox:views", {}, "edu")).toMatchObject({ assigned: { threads: 0 }, unread: { threads: 0 }, snoozed: { threads: 1, unread: 1 } });

    // Unsnoozed by hand: back where it was. Snoozed for a moment: it comes back on its own, open and unread, on top.
    await mu("inbox:unsnooze", { threadId: s1 }, "edu");
    expect(subjects(await q("inbox:view", { view: "assigned" }, "edu"))).toEqual(["exact one"]);
    expect(await badge("eva", "ea")).toEqual(ea0);
    await mu("inbox:setStatus", { threadId: s3, status: "closed" }, "eva");
    await mu("inbox:snooze", { threadId: s3, until: Date.now() + 1200 }, "eva");
    expect(await badge("eva", "ea")).toEqual({ threads: ea0.threads - 1, unread: ea0.unread });
    const woke = await until(() => q("inbox:thread", { threadId: s3 }, "eva"), (x: any) => !x.thread.snoozed, 10_000);
    expect(woke.thread).toMatchObject({ status: "open", unreadCount: 1, hasUnread: true });
    // Woken (by time: back as new, unread), it counts again.
    expect(await badge("eva", "ea")).toEqual({ threads: ea0.threads, unread: ea0.unread + 1 });
    expect(await httpBadge("ea")).toMatchObject({ threads: ea0.threads, unread: ea0.unread + 1, snoozed: 0 });
    expect(subjects(await q("inbox:view", { view: "assigned" }, "eva"))[0]).toBe("exact three");
    expect(subjects(await q("inbox:view", { view: "snoozed" }, "eva"))).toEqual(["exact four"]);

    // Members only.
    expect(await refused("query", "inbox:view", { view: "snoozed" }, "stranger")).toMatch(/not a member/);
  });

  it("activity: the thread's timeline with who did each change, for who sees the thread", async () => {
    await stateSetup();
    const t = await threadIn("ea", "timeline");
    const tag = (await mu("inbox:createTag", { mailbox: "ea", name: "Linha" }, "eva")) as string;
    await mu("inbox:addTag", { threadId: t, tag }, "eva");
    await mu("inbox:assign", { threadId: t, userId: "edu" }, "eva");
    await mu("inbox:setStatus", { threadId: t, status: "closed" }, "edu");
    await mu("inbox:setStatus", { threadId: t, status: "open" }, "edu");
    // A reply makes it waiting: its author is the name it was sent with, matched to the member.
    await mu("inbox:reply", { threadId: t, text: "Resolvido." }, "edu");
    await mu("inbox:snooze", { threadId: t, until: Date.now() + 3_600_000 }, "eva");
    await mu("inbox:unsnooze", { threadId: t }, "eva");
    const tl = (await q("inbox:activity", { threadId: t }, "edu")) as any[];
    const brief = tl.filter((e) => e.kind !== "delivery").map((e) => [e.kind, e.actor?.userId ?? null]);
    expect(brief).toEqual([
      ["tag_added", "eva"],
      ["assigned", "eva"],
      ["status", "edu"],
      ["status", "edu"],
      ["status", "edu"],
      ["snoozed", "eva"],
      ["unsnoozed", "eva"],
    ]);
    expect(tl[0]).toMatchObject({ kind: "tag_added", data: { tag, name: "Linha" }, actor: { userId: "eva", name: "Eva" } });
    expect(tl[1]).toMatchObject({ kind: "assigned", data: { from: null, to: "edu", toName: "Edu" } });
    expect(tl[4]).toMatchObject({ kind: "status", data: { from: "open", to: "waiting" }, actor: { userId: "edu", name: "Edu" } });
    expect(tl.find((e) => e.kind === "unsnoozed").data).toMatchObject({ reason: "manual" });
    expect(tl.every((e, i) => i === 0 || e.at >= tl[i - 1].at)).toBe(true);
    expect((await q("inbox:activity", { threadId: t, limit: 2 }, "eva")).length).toBe(2);
    expect(await refused("query", "inbox:activity", { threadId: t }, "eli")).toMatch(/no access/);
    const p = await threadIn("eia", "timeline personal");
    await mu("inbox:setStatus", { threadId: p, status: "closed" }, "eva");
    expect((await q("inbox:activity", { threadId: p }, "eva"))[0]).toMatchObject({ kind: "status", actor: { userId: "eva" } });
    expect(await refused("query", "inbox:activity", { threadId: p }, "edu")).toMatch(/no access/);
  });

  it("replaces a pending send atomically and rejects a second editor without a duplicate", async () => {
    await stateSetup();
    const threadId = await threadIn("ea", "editar");
    const sendAt = Date.now() + 3_600_000;
    const list = () => q("inbox:scheduled", { threadId }, "eva");
    const original = await mu("inbox:reply", { threadId, text: "Antes", sendAt }, "eva");
    const args = { threadId, text: "Depois", sendAt: sendAt + 60000, replaceEmailId: original.emailId, requestId: "edit-1" };
    expect(await refused("mutation", "inbox:reply", { ...args, text: "x".repeat(50001) }, "eva")).toBeTruthy();
    expect(await list()).toMatchObject([{ emailId: original.emailId }]);
    expect(await refused("mutation", "inbox:reply", { ...args, sendAt: Date.now() - 5000 }, "eva")).toMatch(/already passed/);
    const other = await threadIn("ea", "other edit");
    expect(await refused("mutation", "inbox:reply", { ...args, threadId: other }, "eva")).toMatch(/no longer pending/);
    expect(await q("inbox:scheduled", { threadId: other }, "eva")).toEqual([]);
    const edited = await mu("inbox:reply", args, "eva");
    expect(edited.emailId).not.toBe(original.emailId);
    expect(await mu("inbox:reply", args, "eva")).toEqual(edited);
    expect(await refused("mutation", "inbox:reply", { ...args, requestId: "edit-2" }, "eva")).toMatch(/no longer pending/);
    expect(await list()).toMatchObject([{ emailId: edited.emailId, sendAt: args.sendAt }]);
  });

  it("scheduled sends and bcc: sendAt on reply, compose and forward; listed, canceled; blind copies kept off headers", async () => {
    await stateSetup();
    const t = await threadIn("ea", "agendado");
    const at = Date.now() + 3_600_000;
    const r = await mu("inbox:reply", { threadId: t, text: "Amanhã cedo.", sendAt: at, bcc: ["chefe@user.test"] }, "edu");
    expect(r.status).toBe("scheduled");
    const list = (await q("inbox:scheduled", { threadId: t }, "eva")) as any[];
    expect(list).toMatchObject([{ emailId: r.emailId, sendAt: at, messageId: r.messageId, author: "Edu" }]);
    const msg = ((await q("inbox:thread", { threadId: t }, "eva")).messages as any[]).find((m) => m._id === r.messageId);
    expect(msg).toMatchObject({ scheduledFor: at, bcc: [{ email: "chefe@user.test" }] });
    expect((await q("inbox:activity", { threadId: t }, "eva")).find((e: any) => e.kind === "scheduled")).toMatchObject({ data: { emailId: r.emailId, sendAt: at }, actor: { userId: "edu" } });
    // Only who sees the thread lists or cancels it.
    expect(await refused("query", "inbox:scheduled", { threadId: t }, "eli")).toMatch(/no access/);
    expect(await refused("mutation", "inbox:cancelScheduled", { emailId: r.emailId }, "eli")).toMatch(/email not found/);
    expect(await refused("mutation", "inbox:cancelScheduled", { emailId: "nope" }, "eva")).toMatch(/email not found/);
    expect(await mu("inbox:cancelScheduled", { emailId: r.emailId }, "eva")).toMatchObject({ ok: true, status: "canceled", messageId: r.messageId });
    expect(await q("inbox:scheduled", { threadId: t }, "eva")).toEqual([]);
    expect(((await q("inbox:thread", { threadId: t }, "eva")).messages as any[]).some((m) => m._id === r.messageId)).toBe(false);
    expect(await mu("inbox:cancelScheduled", { emailId: r.emailId }, "eva")).toEqual({ ok: false, status: "canceled" });
    expect(await refused("mutation", "inbox:reply", { threadId: t, text: "x", sendAt: Date.now() + 400 * 86_400_000 }, "eva")).toMatch(/366 days/);
    // A past sendAt sends now.
    expect((await mu("inbox:reply", { threadId: t, text: "Agora.", sendAt: Date.now() - 60_000 }, "eva")).status).not.toBe("scheduled");

    // A scheduled new conversation canceled: the conversation goes, with the drafts on it.
    const c = await mu("inbox:compose", { mailbox: "ea", to: ["novo@user.test"], subject: "Mais tarde", text: "Oi!", sendAt: at }, "eva");
    expect(c.status).toBe("scheduled");
    await mu("inbox:saveDraft", { kind: "reply", threadId: c.threadId, text: "rascunho" }, "edu");
    expect(await mu("inbox:cancelScheduled", { emailId: c.emailId }, "edu")).toMatchObject({ ok: true, threadDeleted: true });
    expect(await q("inbox:thread", { threadId: c.threadId }, "eva").catch((e) => e.message)).toMatch(/thread not found/);
    expect(await q("inbox:drafts", {}, "edu")).toEqual([]);

    // Bcc: validated like cc; in the email row's envelope (never its headers), kept on the thread's message.
    const b = await mu("inbox:compose", { mailbox: "ea", to: ["ana@user.test"], cc: ["bia@user.test"], bcc: ["oculto@user.test"], subject: "Cópia oculta", text: "Oi." }, "eva");
    const row = (await call("query", "testing:email", { id: b.emailId })).value;
    expect(row).toMatchObject({ bcc: [{ email: "oculto@user.test" }], cc: [{ email: "bia@user.test" }] });
    expect(JSON.stringify(row.headers ?? {})).not.toContain("oculto");
    expect((await q("inbox:thread", { threadId: b.threadId }, "eva")).thread.blind).toEqual(["oculto@user.test"]);
    const many = Array.from({ length: 51 }, (_, i) => `b${i}@user.test`);
    expect(await refused("mutation", "inbox:reply", { threadId: t, text: "x", bcc: many }, "eva")).toMatch(/at most 50 people in blind copy/);
    expect(await refused("mutation", "inbox:compose", { mailbox: "ea", to: ["a@user.test"], cc: many, subject: "s", text: "x" }, "eva")).toMatch(/at most 50 people in copy/);
    expect(await refused("mutation", "inbox:reply", { threadId: t, text: "x", bcc: ["not an address"] }, "eva")).toBeTruthy();
    // Forward takes them too.
    const msgId = ((await q("inbox:thread", { threadId: t }, "eva")).messages as any[]).find((m) => m.direction === "inbound")._id;
    const fw = await mu("inbox:forward", { threadId: t, messageId: msgId, to: ["fin@user.test"], bcc: ["arquivo@user.test"], subject: "Fwd: agendado", text: "Veja.", sendAt: at }, "eva");
    expect(fw.status).toBe("scheduled");
    expect((await call("query", "testing:email", { id: fw.emailId })).value).toMatchObject({ bcc: [{ email: "arquivo@user.test" }] });
  });

  it("senders: report spam and block an address or domain, not spam and unblock, rules per mailbox and for all (admins), over HTTP too", async () => {
    await stateSetup();
    const mail = async (to: string, from: string, subject: string) => {
      const m = inbound(from, `${to}@acme.test`, mime({ from, to: `${to}@acme.test`, subject, text: "Oi.", id: `${subject.replace(/\W/g, "-")}-${Math.random()}@x.test` }));
      await worker.email(m.msg as never, env as never, createExecutionContext());
      return m.out.rejected;
    };
    const find = async (mailbox: string, subject: string, status?: string) =>
      ((await q("inbox:threads", { mailbox, ...(status ? { status } : {}) }, "eva")).page as any[]).find((x) => x.subject === subject);
    await mail("ea", "promo@ofertas.test", "spam um");
    const t = (await find("ea", "spam um"))._id as string;
    expect(await q("inbox:sender", { threadId: t }, "edu")).toMatchObject({ email: "promo@ofertas.test", domain: "ofertas.test", domainBlockable: true, effective: null, rules: [] });

    // Edu marks it as spam and blocks the domain: the rule is ea's, and the next message lands in Spam.
    const r = await mu("inbox:reportSpam", { threadId: t, block: "domain" }, "edu");
    expect(r).toMatchObject({ status: "spam", rule: { mailbox: "ea", pattern: "ofertas.test", action: "spam", author: "edu" } });
    expect((await q("inbox:sender", { threadId: t }, "edu")).effective).toMatchObject({ pattern: "ofertas.test" });
    await mail("ea", "news@mail.ofertas.test", "spam dois");
    expect(await find("ea", "spam dois", "spam")).toBeTruthy();
    // Another mailbox is not affected; Eli cannot see ea's rules or change them.
    await mail("eb", "news@ofertas.test", "eb ok");
    expect(await find("eb", "eb ok", "open")).toBeTruthy();
    expect(await refused("query", "inbox:senderRules", { mailbox: "ea" }, "eli")).toMatch(/no access/);
    expect(await refused("mutation", "inbox:setSenderRule", { mailbox: "ea", pattern: "x.test", action: "spam" }, "eli")).toMatch(/no access/);
    // Free mail (and our own domain) is blocked by address only, from a conversation.
    await mail("ea", "fulano@gmail.com", "gmail");
    const g = (await find("ea", "gmail"))._id;
    expect((await q("inbox:sender", { threadId: g }, "edu")).domainBlockable).toBe(false);
    expect(await refused("mutation", "inbox:reportSpam", { threadId: g, block: "domain" }, "edu")).toMatch(/shared by many people/);
    // Clients key on the code and `data.reason`, never on the English message.
    expect((await call("mutation", "inbox:reportSpam", { threadId: g, block: "domain" }, "user:edu")).error).toMatchObject({ code: "ValidationError", data: { reason: "shared_domain", domain: "gmail.com" } });
    expect((await q("inbox:thread", { threadId: g }, "edu")).thread.status).toBe("open");
    expect((await mu("inbox:reportSpam", { threadId: g, block: "address", action: "reject" }, "edu")).rule).toMatchObject({ pattern: "fulano@gmail.com", action: "reject" });
    expect(await mail("ea", "fulano@gmail.com", "gmail de novo")).toBe("Message rejected");

    // A sender on a subdomain: the registrable domain is blocked (spam waves rotate `loca30.`, `loca31.`...), never a
    // public suffix.
    await mail("ea", "nfe3@loca30.hotelx.com.br", "NF-e 1");
    const nf = (await find("ea", "NF-e 1"))._id;
    expect(await q("inbox:sender", { threadId: nf }, "edu")).toMatchObject({ domain: "hotelx.com.br", domainBlockable: true });
    expect((await mu("inbox:reportSpam", { threadId: nf, block: "domain" }, "edu")).rule).toMatchObject({ pattern: "hotelx.com.br" });
    await mail("ea", "nfe9@loca31.hotelx.com.br", "NF-e 2");
    expect(await find("ea", "NF-e 2", "spam")).toBeTruthy();
    await mail("ea", "ana@outra.com.br", "outra");
    expect(await find("ea", "outra", "open")).toBeTruthy();

    // Not spam + unblock removes the mailbox's rules for the sender.
    expect(await mu("inbox:notSpam", { threadId: t, unblock: true }, "edu")).toEqual({ status: "open", removed: 1, rules: [{ mailbox: "ea", pattern: "ofertas.test", action: "spam" }] });
    await mail("ea", "promo@ofertas.test", "spam tres");
    expect(await find("ea", "spam tres", "open")).toBeTruthy();

    // Rules for every mailbox: admins only (Eva is not an admin here); members see them read-only.
    expect(await refused("mutation", "inbox:setSenderRule", { mailbox: null, pattern: "golpe.test", action: "reject" }, "eva")).toMatch(/only an admin/);
    const key = await fetch_(`/inbox/sender-rules`, "POST", { pattern: "@golpe.test", action: "reject" });
    expect(key.status).toBe(201);
    expect(key.body).toMatchObject({ object: "sender_rule", mailbox: null, pattern: "golpe.test", kind: "domain", action: "reject", hits: 0 });
    expect(await mail("eb", "x@golpe.test", "golpe")).toBe("Message rejected");
    const events = (await q("console:auditLog", { cursor: null }, "root-1")).page;
    expect(events).toContainEqual(expect.objectContaining({ table: "senderRule.reject", actor: "key:admin" }));
    expect(JSON.stringify(events)).not.toContain("golpe.test");
    const listed = await q("inbox:senderRules", { mailbox: "eb" }, "eli");
    expect(listed).toMatchObject({ rules: [], canEditGlobal: false });
    expect(listed.global.map((x: any) => [x.pattern, x.hits])).toEqual([["golpe.test", 1]]);
    expect((await fetch_(`/inbox/sender-rules?mailbox=ea`, "GET")).body.data.map((x: any) => x.pattern)).toEqual(["hotelx.com.br", "fulano@gmail.com"]);
    expect((await fetch_(`/inbox/sender-rules?mailbox=eia`, "GET")).status).toBe(403);
    expect((await fetch_(`/inbox/sender-rules`, "POST", { pattern: "not a domain", action: "spam", mailbox: "ea" })).status).toBe(422);
    expect((await fetch_(`/inbox/sender-rules?pattern=${encodeURIComponent("*.golpe.test")}`, "DELETE")).body).toMatchObject({ deleted: true });
    expect(await mail("eb", "x@golpe.test", "golpe ok")).toBeNull();
    // The owner manages their personal mailbox's rules.
    const own = await mu("inbox:setSenderRule", { mailbox: "eia", pattern: "chato@user.test", action: "spam" }, "eva");
    expect(own.mailbox).toBe("eia");
    expect(await refused("mutation", "inbox:setSenderRule", { mailbox: "eia", pattern: "x@user.test", action: "spam" }, "edu")).toMatch(/no access/);
    expect(await mu("inbox:removeSenderRule", { mailbox: "eia", pattern: "chato@user.test" }, "eva")).toBe(true);
    // The audit log names the rule that went, never its pattern.
    const removals = (await q("console:auditLog", { cursor: null }, "root-1")).page.filter((x: any) => x.table === "senderRule.delete");
    expect(removals).toContainEqual(expect.objectContaining({ actor: "key:admin", docId: key.body.id }));
    // The owner's rules in their personal mailbox are not in the admins' log, neither made nor removed.
    expect((await q("console:auditLog", { cursor: null }, "root-1")).page.filter((x: any) => x.docId === own._id)).toEqual([]);
    expect(JSON.stringify(removals)).not.toMatch(/golpe|chato/);
  });

  it("spam filter: a lure is filed in Spam with why, a customer is not; Spam / Não é spam / a reply teach it", async () => {
    await stateSetup();
    const deliver = async (o: { from: string; subject: string; text: string; html?: string; auth?: string }) => {
      const raw = [
        `Authentication-Results: mx.cloudflare.net; ${o.auth ?? "dkim=none; dmarc=none; spf=pass"}`,
        `From: ${o.from}`,
        "To: ea@acme.test",
        `Subject: ${o.subject}`,
        `Message-ID: <${Math.random()}@x.test>`,
        "MIME-Version: 1.0",
        `Content-Type: ${o.html ? "text/html" : "text/plain"}; charset=utf-8`,
        "",
        o.html ?? o.text,
        "",
      ].join("\r\n");
      const m = inbound(o.from.replace(/.*<|>.*/g, ""), "ea@acme.test", raw);
      await worker.email(m.msg as never, env as never, createExecutionContext());
      return m.out.rejected;
    };
    const find = async (subject: string) => ((await q("inbox:threads", { mailbox: "ea" }, "eva")).page as any[]).find((x) => x.subject === subject);
    const lure = (n: number) => ({
      from: `"Loggis Trans" <nfe${n}@loca${n}.motelz.com.br>`,
      subject: `Nota Fiscal 10288${n} confirmada`,
      text: "",
      html: `<p>Prezado Cliente, suporte@acme.test</p><p>Informamos que foi emitida a Nota Fiscal de Serviços. Clique no botão abaixo para baixar o arquivo da nota.</p><a href="https://loca${n}.motelz.com.br/nfe.php">Baixar NF-e</a>`,
    });
    expect(await deliver(lure(1))).toBeNull();
    const t = await find("Nota Fiscal 102881 confirmada");
    expect(t.status).toBe("spam");
    const why = ((await q("inbox:thread", { threadId: t._id }, "eva")).messages as any[])[0].spam;
    expect(why).toMatchObject({ reason: "filter", category: "phishing" });
    expect(why.signals).toEqual(expect.arrayContaining(["stranger-invoice", "quotes-our-address"]));

    // A customer's question with a link stays open.
    expect(await deliver({ from: '"Ana" <ana@cliente.test>', subject: "Pedido 77", text: "Oi, o pedido 77 não chegou. https://cliente.test/p/77", auth: "dkim=pass; dmarc=pass; spf=pass" })).toBeNull();
    expect((await find("Pedido 77")).status).toBe("open");

    // Spam teaches the sender and their domain; Não é spam takes it back as wanted; replying makes the contact known.
    const cold = { from: '"Gabriela" <gabi@credito.test>', text: "Crédito empresarial a partir de R$ 600 mil, capital de giro e antecipação de recebíveis. Simulação sem compromisso. Descadastre-se.", auth: "dkim=pass; dmarc=pass; spf=pass" };
    await deliver({ ...cold, subject: "Crédito 1" });
    const c1 = await find("Crédito 1");
    expect(c1.status).toBe("open");
    await mu("inbox:reportSpam", { threadId: c1._id }, "eva");
    await deliver({ ...cold, from: '"Bia" <bia@credito.test>', subject: "Crédito 2" });
    await mu("inbox:reportSpam", { threadId: (await find("Crédito 2"))._id }, "eva");
    // Twice reported domain + its words: the next one is filed by itself.
    await deliver({ ...cold, from: '"Caio" <caio@credito.test>', subject: "Crédito 3" });
    const c3 = await find("Crédito 3");
    expect(c3.status).toBe("spam");
    expect(((await q("inbox:thread", { threadId: c3._id }, "eva")).messages as any[])[0].spam.signals).toContain("domain-reported:credito.test");
    await mu("inbox:notSpam", { threadId: c3._id }, "eva");
    await mu("inbox:reply", { threadId: c3._id, text: "Obrigado, não temos interesse." }, "eva");
    // Caio is a known sender now: his next mail is not filed, even with the same words.
    await deliver({ ...cold, from: '"Caio" <caio@credito.test>', subject: "Crédito 4" });
    expect((await find("Crédito 4")).status).toBe("open");
  });

  it("learns an HTML-only word once from the last label before the background job runs", async () => {
    expect((await call("mutation", "testing:relabel", {})).value).toBe(1);
    const learned = await until(async () => (await call("query", "testing:learned", {})).value, (v) => !!v);
    expect(learned).toMatchObject({ spam: 0, ham: 1 });
  });

  it("a message labeled spam, ham and then neither before the job runs leaves no trained word", async () => {
    expect((await call("mutation", "testing:relabelToNull", {})).value).toBe(1);
    const left = await until(async () => (await call("query", "testing:forgotten", {})).value, (v) => v.pending === 0);
    expect(left.pending).toBe(0);
    expect(left.word).toBeNull();
    expect(left.sender?.spam ?? 0).toBe(0);
    expect(left.sender?.ham ?? 0).toBe(0);
  });

  it("a long conversation of heavy sends without a delivery marker still opens", async () => {
    await stateSetup();
    const threadId = await threadIn("ea", "respostas pesadas");
    const bodyHtml = `<p>${"resposta ".repeat(21_000)}</p>`;
    for (let i = 0; i < 45; i++) await mu("inbox:reply", { threadId, text: `r${i}`, bodyHtml }, "eva");
    expect((await q("inbox:thread", { threadId }, "eva")).messages).toHaveLength(46);
  }, 60_000);

  it("a delivery event writes the thread's marker, and deleting the conversation removes it", async () => {
    await stateSetup();
    const threadId = await threadIn("ea", "marcador de entrega");
    const { emailId } = await mu("inbox:reply", { threadId, text: "Resposta" }, "eva");
    const markers = async () => (await call("query", "testing:deliveryMarkers", { threadId })).value;
    const sent = await until(async () => (await call("query", "testing:email", { id: emailId })).value, (e) => !!e?.messageId);
    expect(await markers()).toEqual([]);
    await env.EMBER_Q_EMAIL_EVENTS.send(event("delivered", sent.messageId, "ev-marker", { recipient: "rita@user.test" }));
    expect(await until(markers, (m) => m.length > 0)).toMatchObject([{ emailId, status: "delivered" }]);
    expect((await q("inbox:thread", { threadId }, "eva")).messages.find((m: any) => m.emailId === emailId).delivery).toMatchObject({ status: "delivered" });
    // A later send, then a new event of the first: the first keeps its place, so the cap drops the oldest send.
    const second = (await mu("inbox:reply", { threadId, text: "Outra" }, "eva")).emailId;
    const sent2 = await until(async () => (await call("query", "testing:email", { id: second })).value, (e) => !!e?.messageId);
    await env.EMBER_Q_EMAIL_EVENTS.send(event("delivered", sent2.messageId, "ev-marker-2", { recipient: "rita@user.test" }));
    await until(markers, (m) => m.length > 1);
    await env.EMBER_Q_EMAIL_EVENTS.send(event("complained", sent.messageId, "ev-marker-3", { recipient: "rita@user.test" }));
    expect(await until(markers, (m) => m[0].status !== "delivered")).toMatchObject([{ emailId }, { emailId: second, status: "delivered" }]);
    // Thirty days after the last event the markers go; the conversation still shows how each send ended.
    const shown = async () => (await q("inbox:thread", { threadId }, "eva")).messages.filter((m: any) => m.emailId).map((m: any) => m.delivery?.status);
    const before = await shown();
    const day = 24 * 3600 * 1000;
    expect((await call("mutation", "testing:ageDeliveryMarkers", { threadId, at: Date.now() - 29 * day })).value).toBe(0);
    expect((await call("mutation", "testing:ageDeliveryMarkers", { threadId, at: Date.now() - 31 * day })).value).toBe(1);
    expect(await markers()).toEqual([]);
    expect(await shown()).toEqual(before);
    await env.EMBER_Q_EMAIL_EVENTS.send(event("delivered", sent2.messageId, "ev-marker-4", { recipient: "rita@user.test" }));
    await until(markers, (m) => m.length > 0);
    await mu("inbox:deleteThread", { threadId }, "root-1");
    expect(await markers()).toEqual([]);
  });

  it("presence: who else is viewing or replying on a thread, for who sees it; never oneself", async () => {
    await stateSetup();
    const t = await threadIn("ea", "presença");
    expect(await mu("inbox:setPresence", { threadId: t, state: "viewing" }, "eva")).toBeNull();
    await mu("inbox:setPresence", { threadId: t, state: "replying" }, "edu");
    expect(await q("inbox:presence", { threadId: t }, "eva")).toMatchObject([{ userId: "edu", name: "Edu", state: "replying" }]);
    expect(await q("inbox:presence", { threadId: t }, "edu")).toMatchObject([{ userId: "eva", name: "Eva", state: "viewing" }]);
    expect(await refused("query", "inbox:presence", { threadId: t }, "eli")).toMatch(/no access/);
    expect(await refused("mutation", "inbox:setPresence", { threadId: t, state: "viewing" }, "eli")).toMatch(/no access/);
    expect(await refused("mutation", "inbox:setPresence", { threadId: t, state: "typing" }, "eva")).toBeTruthy();
    await mu("inbox:setPresence", { threadId: t, state: null }, "eva");
    expect(await q("inbox:presence", { threadId: t }, "edu")).toEqual([]);
    const p = await threadIn("eia", "presença pessoal");
    await mu("inbox:setPresence", { threadId: p, state: "viewing" }, "eva");
    expect(await refused("query", "inbox:presence", { threadId: p }, "edu")).toMatch(/no access/);
  });
});
