// Ephemeral inboxes on workerd: the HTTP API with an agent's key and with an inbox's own token, mail through the Worker's
// email() handler, and the end of an inbox (its files in R2 included).
import { createExecutionContext, env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { EmberMail } from "@freecorps/mail-sdk";
import worker from "./worker.ts";
import { screen } from "../ember/spam.ts";
import { routedAddresses } from "../ember/domains.ts";
import { findCodes, findLinks, isEphemeralAddress, MAX_ACTIVE, MAX_UNCHECKED, newLocalPart } from "../src/ephemeral.ts";

let caller = 0;
const http = async (method: string, path: string, token: string, body?: unknown) => {
  // Each call from an address of its own: the limit of wrong keys per address is not what these tests are about.
  const r = await SELF.fetch(`http://mail.test${path}`, { method, headers: { authorization: `Bearer ${token}`, "cf-connecting-ip": `client-${++caller}`, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: r.status, body: (await r.json()) as any };
};
const ADMIN = "admin-secret";
const call = async (kind: "query" | "mutation", fn: string, args: unknown, token?: string) =>
  (await (await SELF.fetch(`http://mail.test/api/${kind}`, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify({ fn, args, shard: "global:main" }) })).json()) as any;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(get: () => Promise<T>, ok: (v: T) => boolean, ms = 8000): Promise<T> {
  for (const end = Date.now() + ms; ; await wait(50)) {
    const v = await get();
    if (ok(v) || Date.now() > end) return v;
  }
}

let n = 0;
/** Delivers a message as Email Routing does; the SMTP refusal, or null. */
async function deliver(to: string, o: { from?: string; subject?: string; text?: string; html?: string; attachment?: string; headers?: string[]; id?: string } = {}): Promise<string | null> {
  const from = o.from ?? "app@sender.test";
  const domain = from.split("@")[1];
  const raw = [
    `Authentication-Results: mx.cloudflare.net; dkim=pass header.d=${domain}; dmarc=pass header.from=${domain}; spf=pass`,
    `From: App <${from}>`,
    `To: ${to}`,
    `Subject: ${o.subject ?? "Hello"}`,
    `Message-ID: <${o.id ?? `eph-${++n}`}@${domain}>`,
    ...(o.headers ?? []),
    "MIME-Version: 1.0",
    'Content-Type: multipart/mixed; boundary="xx"',
    "",
    "--xx",
    "Content-Type: text/plain; charset=utf-8",
    "",
    o.text ?? "hello",
    ...(o.html ? ["--xx", "Content-Type: text/html; charset=utf-8", "", o.html] : []),
    ...(o.attachment ? ["--xx", 'Content-Type: application/pdf; name="a.pdf"', 'Content-Disposition: attachment; filename="a.pdf"', "Content-Transfer-Encoding: base64", "", btoa(o.attachment)] : []),
    "--xx--",
    "",
  ].join("\r\n");
  const bytes = new TextEncoder().encode(raw);
  let rejected: string | null = null;
  const msg = { from, to, headers: new Headers(), raw: new Response(bytes).body!, rawSize: bytes.length, setReject: (r: string) => void (rejected = r), forward: async () => ({}), reply: async () => ({}) };
  await worker.email(msg as never, env as never, createExecutionContext());
  return rejected;
}
const objects = async (): Promise<string[]> => (await (env as any).EMBER_FILES.list()).objects.map((o: any) => o.key);

/** What `testing:left` says of an inbox when nothing of it is left. */
const GONE = { row: false, notes: 0, admitted: 0, mailbox: false, threads: 0 };
type Inbox = { id: string; address: string; token: string; expires_at: string };
let agent: string;
const newKey = async (permission: string, name = permission) => (await http("POST", "/api-keys", ADMIN, { name, permission })).body as { id: string; token: string };
const create = async (key = agent, body: unknown = {}): Promise<Inbox> => {
  const r = await http("POST", "/ephemeral-inboxes", key, body);
  expect(r.status).toBe(201);
  return r.body;
};

beforeAll(async () => {
  const domain = { status: "verified", sending: true, receiving: true, records: [], ruleIds: [], notes: [] };
  expect((await http("POST", "/domains/import", ADMIN, { ...domain, name: "acme.test", catchAll: "ember-mail-test" })).status).toBe(201);
  expect((await http("POST", "/domains/import", ADMIN, { ...domain, name: "literal.test" })).status).toBe(201);
  await http("POST", "/inbox/mailboxes", ADMIN, { name: "geral", address: "geral@acme.test", catch_all: true });
  await http("POST", "/inbox/mailboxes", ADMIN, { name: "support", address: "support@acme.test" });
  await http("POST", "/inbox/members", ADMIN, { user_id: "boss", mailboxes: [], admin: true });
  agent = (await newKey("ephemeral", "agent")).token;
});

describe("ephemeral inboxes", () => {
  it("made by an ephemeral key: random address, one hour by default, limits on the time and the domain", async () => {
    const a = await create(agent, { label: "sign-up test" });
    expect(a).toMatchObject({ object: "ephemeral_inbox", label: "sign-up test", messages: 0 });
    expect(a.address).toMatch(/^tmp-[a-z2-7]{16}@acme\.test$/);
    expect(a.token).toMatch(/^emi_/);
    expect(Date.parse(a.expires_at) - Date.now()).toBeGreaterThan(59 * 60_000);
    expect(Date.parse(a.expires_at) - Date.now()).toBeLessThanOrEqual(60 * 60_000);
    const day = await create(agent, { ttl_minutes: 1440 });
    expect(Date.parse(day.expires_at) - Date.now()).toBeGreaterThan(23 * 3600_000);
    for (const body of [{ ttl_minutes: 4 }, { ttl_minutes: 1441 }, { ttl_minutes: "60" }, { domain: "literal.test" }, { domain: "nowhere.test" }, { label: "x".repeat(101) }]) expect((await http("POST", "/ephemeral-inboxes", agent, body)).status).toBe(422);
    // Its token is shown once.
    const listed = await http("GET", "/ephemeral-inboxes", agent);
    expect(listed.body.data.map((x: any) => x.address).sort()).toEqual([a.address, day.address].sort());
    expect(JSON.stringify(listed.body)).not.toContain("emi_");
    for (const box of [a, day]) expect((await http("DELETE", `/ephemeral-inboxes/${box.id}`, box.token)).body).toMatchObject({ deleted: true });
    // Only ephemeral and full_access keys make one.
    for (const p of ["inbox", "sending_access"]) expect((await http("POST", "/ephemeral-inboxes", (await newKey(p)).token, {})).status).toBe(403);
  });

  it("the inbox's token and the agent's key read that inbox and nothing else, on every route", async () => {
    const a = await create();
    const other = await create((await newKey("ephemeral", "another agent")).token);
    expect(await deliver(a.address, { subject: "For A" })).toBeNull();
    expect(await deliver(other.address, { subject: "For B" })).toBeNull();
    expect(await deliver("support@acme.test", { subject: "Customer" })).toBeNull();
    const customer = (await http("GET", "/inbox/threads?mailbox=support", ADMIN)).body.page[0]._id;
    const idOf = async (box: Inbox) => (await http("GET", `/ephemeral-inboxes/${box.id}/messages`, box.token)).body.data[0].id as string;
    const [ma, mb] = [await idOf(a), await idOf(other)];

    // Its own: yes, by the token and by the key that made it.
    for (const t of [a.token, agent]) expect((await http("GET", `/ephemeral-inboxes/${a.id}/messages/${ma}`, t)).body.subject).toBe("For A");
    // Another's inbox, or another's message through one's own inbox: 404, by token, by key, and by the admin token.
    for (const t of [a.token, agent, ADMIN]) {
      for (const path of ["", "/messages", `/messages/${mb}`, "/wait?timeout=0"]) expect((await http("GET", `/ephemeral-inboxes/${other.id}${path}`, t)).status).toBe(404);
    }
    for (const t of [a.token, agent]) {
      expect((await http("GET", `/ephemeral-inboxes/${a.id}/messages/${mb}`, t)).status).toBe(404);
      expect((await http("DELETE", `/ephemeral-inboxes/${other.id}`, t)).status).toBe(404);
    }
    expect((await http("GET", "/ephemeral-inboxes", agent)).body.data.map((x: any) => x.id)).toEqual([a.id]);

    // Every other route refuses both: the token is no API key (401), the key has no other permission (403).
    const routes: Array<[string, string, unknown?]> = [
      ["POST", "/emails", { from: "support@acme.test", to: "x@y.test", subject: "s", text: "t" }], ["POST", "/emails/batch", [{ from: "support@acme.test", to: "x@y.test", subject: "s", text: "t" }]], ["GET", "/emails"], ["GET", "/emails/x"], ["POST", "/emails/x/cancel"],
      ["GET", "/domains"], ["POST", "/domains", { name: "x.test" }], ["POST", "/domains/import", { name: "x.test" }], ["GET", "/domains/x"], ["POST", "/domains/x/verify"], ["DELETE", "/domains/x"],
      ["GET", "/api-keys"], ["POST", "/api-keys", { name: "x", permission: "full_access" }], ["DELETE", "/api-keys/x"],
      ["GET", "/templates"], ["POST", "/templates", { name: "x", subject: "x", html: "x" }], ["DELETE", "/templates/x"], ["POST", "/suppressions", { email: "x@y.test" }], ["DELETE", "/suppressions/x"],
      ["GET", "/webhooks"], ["POST", "/webhooks", { endpoint: "https://x.test", events: ["email.received"] }], ["GET", "/webhooks/x"], ["PATCH", "/webhooks/x", {}], ["POST", "/webhooks/x/rotate"], ["DELETE", "/webhooks/x"],
      ["GET", "/inbox/mailboxes"], ["POST", "/inbox/mailboxes", { name: "x", address: "x@acme.test" }], ["GET", "/inbox/threads?mailbox=support"], ["GET", `/inbox/threads/${customer}`], ["POST", `/inbox/threads/${customer}/reply`, { text: "x" }], ["DELETE", `/inbox/threads/${customer}`],
      ["GET", "/inbox/sent?mailbox=support"], ["GET", "/inbox/search?q=customer"], ["GET", "/inbox/sender-rules"], ["GET", "/inbox/sender-rules?mailbox=support"], ["POST", "/inbox/sender-rules", { pattern: "x.test", action: "spam", mailbox: "support" }], ["DELETE", "/inbox/sender-rules?pattern=x.test&mailbox=support"], ["GET", "/inbox/members"], ["POST", "/inbox/members", { user_id: "x" }],
    ];
    for (const [method, path, body] of routes) {
      expect([method, path, (await http(method, path, a.token, body)).status]).toEqual([method, path, 401]);
      expect([method, path, (await http(method, path, agent, body)).status]).toEqual([method, path, 403]);
    }
    // The inbox's token makes and lists nothing.
    expect((await http("POST", "/ephemeral-inboxes", a.token, {})).status).toBe(401);
    expect((await http("GET", "/ephemeral-inboxes", a.token)).status).toBe(401);
    // A full_access key may delete any.
    expect((await http("DELETE", `/ephemeral-inboxes/${other.id}`, ADMIN)).status).toBe(200);
    expect((await http("DELETE", `/ephemeral-inboxes/${a.id}`, agent)).status).toBe(200);
  });

  it("nobody else sees it: not in the inbox, the admin screens, other keys, pushes or webhooks", async () => {
    expect((await http("POST", "/webhooks", ADMIN, { endpoint: "https://hooks.test/x", events: ["email.received"] })).status).toBe(201);
    const hook = (await http("GET", "/webhooks", ADMIN)).body.data[0].id;
    const a = await create();
    const name = a.address.split("@")[0]!;
    expect(await deliver(a.address, { subject: "zebracrossing" })).toBeNull();
    expect((await http("GET", `/webhooks/${hook}/deliveries`, ADMIN)).body.data).toHaveLength(0);
    // The same webhook does get a shared mailbox's mail.
    expect(await deliver("support@acme.test", { subject: "for the webhook" })).toBeNull();
    expect((await http("GET", `/webhooks/${hook}/deliveries`, ADMIN)).body.data).toHaveLength(1);
    expect((await http("DELETE", `/webhooks/${hook}`, ADMIN)).status).toBe(200);
    const inboxKey = (await newKey("inbox")).token;
    for (const t of [ADMIN, inboxKey]) {
      expect(JSON.stringify((await http("GET", "/inbox/mailboxes", t)).body)).not.toContain("tmp-");
      expect((await http("GET", `/inbox/threads?mailbox=${name}`, t)).status).toBe(403);
      expect((await http("GET", "/inbox/search?q=zebracrossing", t)).body.data).toEqual([]);
    }
    for (const fn of ["inbox:mailboxes", "console:mailboxes", "console:projects", "console:overview"]) expect(JSON.stringify((await call("query", fn, {}, "user:boss")).value)).not.toContain("tmp-");
    expect((await call("query", "console:overview", {}, "user:boss")).value).toMatchObject({ mailboxes: 2, personalMailboxes: 0 });
    expect((await call("query", "inbox:threads", { mailbox: name }, "user:boss")).error.message).toMatch(/no access/);
    expect((await call("query", "inbox:search", { query: "zebracrossing" }, "user:boss")).value).toEqual([]);
    expect((await call("query", "testing:pushesTo", { mailbox: name })).value).toEqual([]);
    expect((await call("query", "testing:pushesTo", { mailbox: "support" })).value).toEqual(["boss"]);
    // No route turns it into something else, nor takes its kind of address.
    expect((await http("POST", "/inbox/mailboxes", ADMIN, { name, address: a.address, auto_reply: { subject: "s", text: "t" } })).status).toBe(422);
    expect((await http("POST", "/inbox/mailboxes", ADMIN, { name: "x", address: `${newLocalPart()}@acme.test` })).status).toBe(422);
    for (const box of [{ name, address: a.address }, { name: "x", address: `${newLocalPart()}@acme.test` }]) expect((await call("mutation", "console:saveMailbox", box, "user:boss")).error).toMatchObject({ message: expect.stringContaining("ephemeral") });
    await http("DELETE", `/ephemeral-inboxes/${a.id}`, a.token);
  });

  it("wait: ends when the message arrives, or with null; after, from and subject pick the message", async () => {
    const a = await create();
    const waitFor = (q = "") => http("GET", `/ephemeral-inboxes/${a.id}/wait?${q}`, a.token);
    let t0 = Date.now();
    expect((await waitFor("timeout=1")).body).toEqual({ object: "wait", message: null });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(950);
    for (const q of ["timeout=56", "timeout=-1", "timeout=x", "after=nope"]) expect((await waitFor(q)).status).toBe(422);

    t0 = Date.now();
    const waiting = waitFor("timeout=20");
    await wait(300);
    await deliver(a.address, {
      subject: "Confirme seu acesso",
      text: "Seu código é 482 913.\r\nAbra https://app.test/confirm?t=abc. Obrigado.",
      html: '<p>Seu código é <b>482 913</b>. <a href="https://app.test/confirm?t=abc&amp;x=1">Confirmar</a></p>',
      attachment: "%PDF",
    });
    const got = await waiting;
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(got.body.message).toMatchObject({
      from: { email: "app@sender.test", name: "App" },
      to: [a.address],
      subject: "Confirme seu acesso",
      spam: false,
      spam_reason: null,
      auth: { spf: "pass", dkim: "pass", dmarc: "pass" },
      attachments: [{ filename: "a.pdf", content_type: "application/pdf", size: 4 }],
      links: ["https://app.test/confirm?t=abc&x=1", "https://app.test/confirm?t=abc"],
      codes: ["482913"],
    });
    expect(got.body.message.text).toContain("Seu código é 482 913.");
    expect(got.body.message.html).toContain("Confirmar");

    // One that is already there is returned at once; `after` goes on from it.
    const first = got.body.message.id;
    expect((await waitFor("timeout=20")).body.message.id).toBe(first);
    expect((await waitFor(`timeout=0&after=${first}`)).body.message).toBeNull();
    await deliver(a.address, { subject: "Newsletter", from: "news@other.test" });
    await deliver(a.address, { subject: "Convite para a equipe" });
    expect((await waitFor(`timeout=0&after=${first}`)).body.message.subject).toBe("Newsletter");
    expect((await waitFor(`timeout=0&after=${first}&subject=CONVITE`)).body.message.subject).toBe("Convite para a equipe");
    expect((await waitFor("timeout=0&from=other.test")).body.message.subject).toBe("Newsletter");
    expect((await waitFor("timeout=0&subject=missing")).body.message).toBeNull();

    // Deleted while someone waits: the wait ends.
    const cut = waitFor("timeout=20&subject=never");
    await wait(200);
    await http("DELETE", `/ephemeral-inboxes/${a.id}`, a.token);
    expect((await cut).status).toBe(404);
  });

  it("a message filed as spam is returned like any other, and says so", async () => {
    const a = await create();
    await http("POST", "/inbox/sender-rules", ADMIN, { pattern: "blocked.test", action: "spam" });
    expect(await deliver(a.address, { subject: "Promo", from: "x@blocked.test" })).toBeNull();
    const m = (await http("GET", `/ephemeral-inboxes/${a.id}/wait?timeout=0`, a.token)).body.message;
    expect(m).toMatchObject({ subject: "Promo", spam: true, spam_reason: { reason: "rule" } });
    expect((await http("GET", `/ephemeral-inboxes/${a.id}/messages`, a.token)).body.data).toMatchObject([{ subject: "Promo", spam: true }]);
    await http("DELETE", `/ephemeral-inboxes/${a.id}`, a.token);
  });

  it("limits: active inboxes per key, messages per inbox", async () => {
    const key = (await newKey("ephemeral", "busy")).token;
    const boxes: Inbox[] = [];
    for (let i = 0; i < 10; i++) boxes.push(await create(key));
    expect((await http("POST", "/ephemeral-inboxes", key, {})).body).toMatchObject({ statusCode: 429, name: "ephemeral_inbox_limit" });
    // Another key still can; deleting one makes room.
    await http("DELETE", `/ephemeral-inboxes/${(await create()).id}`, agent);
    await http("DELETE", `/ephemeral-inboxes/${boxes[0]!.id}`, key);
    const box = await create(key);
    await call("mutation", "testing:fillInbox", { id: box.id, upTo: 99 });
    expect(await deliver(box.address, { subject: "the last one" })).toBeNull();
    expect(await deliver(box.address, { subject: "one too many" })).toBe("Message rejected");
    expect((await http("GET", `/ephemeral-inboxes/${box.id}`, box.token)).body.messages).toBe(100);
    for (const b of (await http("GET", "/ephemeral-inboxes", key)).body.data) await http("DELETE", `/ephemeral-inboxes/${b.id}`, key);
  });

  it("limits hold when messages come at once, and in the whole service", async () => {
    const box = await create();
    await call("mutation", "testing:fillInbox", { id: box.id, upTo: 97 });
    const answers = await Promise.all(Array.from({ length: 8 }, (_, i) => deliver(box.address, { subject: `at once ${i}` })));
    expect(answers.filter((a) => a === null)).toHaveLength(3);
    expect((await http("GET", `/ephemeral-inboxes/${box.id}/messages`, box.token)).body.data).toHaveLength(100);
    await http("DELETE", `/ephemeral-inboxes/${box.id}`, agent);

    const keys = await Promise.all(Array.from({ length: 6 }, (_, i) => newKey("ephemeral", `many ${i}`)));
    let made = (await http("GET", "/ephemeral-inboxes", ADMIN)).body.data.length;
    for (const k of keys.slice(0, 5)) for (let i = 0; i < 10 && made < MAX_ACTIVE; i++, made++) await create(k.token);
    const full = await http("POST", "/ephemeral-inboxes", keys[5]!.token, {});
    expect([full.status, full.body.message]).toEqual([429, expect.stringContaining("The service already has 50")]);
    for (const k of keys) await http("DELETE", `/api-keys/${k.id}`, ADMIN);
    expect((await http("GET", "/ephemeral-inboxes", ADMIN)).body.data).toHaveLength(0);
  });

  it("large mail: refused past the inbox's size, every message readable, and all of it deleted", async () => {
    const before = new Set(await objects());
    const mine = async () => (await objects()).filter((k) => !before.has(k)).length;
    // Under the caps on what is stored (100 000 and 300 000), with the text part joined to the HTML one by the parser.
    const big = { text: "word ".repeat(19_800), html: `<p>${"word ".repeat(38_000)}</p>` };
    const box = await create();
    let taken = 0;
    while ((await deliver(box.address, { subject: "big", ...big })) === null && taken < 40) taken++;
    expect(taken).toBeGreaterThan(10);
    expect(taken).toBeLessThan(20);
    const list = (await http("GET", `/ephemeral-inboxes/${box.id}/messages`, box.token)).body.data;
    expect(list).toHaveLength(taken);
    const last = await http("GET", `/ephemeral-inboxes/${box.id}/messages/${list.at(-1).id}`, box.token);
    expect([last.status, last.body.html?.length > 280_000]).toEqual([200, true]);

    expect((await http("DELETE", `/ephemeral-inboxes/${box.id}`, box.token)).status).toBe(200);

    // A sender with an "allow" rule skips the check (the component decides before the hook). On top of all the checked mail
    // an inbox takes, in one conversation and in many: the inbox closes by itself while it can still be deleted.
    const [one, many] = [await create(), await create()];
    const send = (b: Inbox, i: number) => deliver(b.address, { subject: "big", from: `${b === one ? "a" : `p${i}`}@friend.test`, ...big });
    for (const b of [one, many]) {
      for (let i = 0; i < taken; i++) expect(await send(b, i)).toBeNull();
      expect(await send(b, taken)).toBe("Message rejected");
    }
    expect((await http("POST", "/inbox/sender-rules", ADMIN, { pattern: "friend.test", action: "allow" })).status).toBeLessThan(300);
    for (const b of [one, many]) {
      for (let i = 1; i < MAX_UNCHECKED; i++) expect(await send(b, taken + i)).toBeNull();
      expect((await http("GET", `/ephemeral-inboxes/${b.id}`, b.token)).body.messages).toBe(taken + MAX_UNCHECKED - 1);
      const { threads } = (await call("query", "testing:left", { id: b.id, mailbox: b.address.split("@")[0]! })).value;
      expect(threads).toBe(b === one ? 1 : taken + MAX_UNCHECKED - 1);
      expect(await send(b, taken + MAX_UNCHECKED)).toBeNull();
    }
    for (const b of [box, one, many]) {
      expect((await http("GET", `/ephemeral-inboxes/${b.id}`, b.token)).status).toBe(404);
      const at = { id: b.id, mailbox: b.address.split("@")[0]! };
      expect(await until(async () => (await call("query", "testing:left", at)).value, (x) => !x.row)).toEqual(GONE);
    }
    expect(await until(mine, (x) => x === 0)).toBe(0);
  });

  it("mail that skips the check cannot pass its limit: not after messages sent again, not many at once", async () => {
    const [again, burst] = [await create(), await create()];
    const at = (b: Inbox) => ({ id: b.id, mailbox: b.address.split("@")[0]! });
    const left = async (b: Inbox) => (await call("query", "testing:left", at(b))).value;
    // Counted once, though it comes thirty times (a sender that got no answer tries again).
    for (let i = 0; i < 30; i++) expect(await deliver(again.address, { subject: "once", id: "same" })).toBeNull();
    expect(await left(again)).toMatchObject({ notes: 1, admitted: 1 });
    await http("POST", "/inbox/sender-rules", ADMIN, { pattern: "eager.test", action: "allow" });
    const eager = (b: Inbox, i: number) => deliver(b.address, { subject: `eager ${i}`, from: `p${i}@eager.test` });
    for (let i = 1; i < MAX_UNCHECKED; i++) expect(await eager(again, i)).toBeNull();
    expect((await http("GET", `/ephemeral-inboxes/${again.id}`, again.token)).status).toBe(200);
    expect(await eager(again, MAX_UNCHECKED)).toBeNull();
    expect((await http("GET", `/ephemeral-inboxes/${again.id}`, again.token)).status).toBe(404);
    // The address goes in the transaction that takes the last one: the rest fail, and their sender keeps them.
    const answers = await Promise.allSettled(Array.from({ length: 3 * MAX_UNCHECKED }, (_, i) => eager(burst, i)));
    expect(answers.filter((a) => a.status === "fulfilled" && a.value === null)).toHaveLength(MAX_UNCHECKED);
    for (const b of [again, burst]) expect(await until(() => left(b), (x) => !x.row)).toEqual(GONE);
  });

  it("a message sent again with more in it counts what it adds: small ones first do not get around the size limit", async () => {
    const box = await create();
    const big = { text: "word ".repeat(19_800), html: `<p>${"word ".repeat(38_000)}</p>` };
    for (let i = 0; i < 20; i++) expect(await deliver(box.address, { id: `grows-${i}` })).toBeNull();
    let taken = 0;
    while (taken < 20 && (await deliver(box.address, { id: `grows-${taken}`, ...big })) === null) taken++;
    expect(taken).toBeGreaterThan(10);
    expect(taken).toBeLessThan(20);
    await http("DELETE", `/ephemeral-inboxes/${box.id}`, agent);
  });

  it("the deletion goes in steps: more than one transaction may read, in many conversations", async () => {
    const box = await create();
    // As if a hundred had been let in: that much mail can skip the check before the inbox closes.
    await call("mutation", "testing:fillInbox", { id: box.id, upTo: 0, admitted: 100 });
    await http("POST", "/inbox/sender-rules", ADMIN, { pattern: "bulk.test", action: "allow" });
    const big = { text: "word ".repeat(19_800), html: `<p>${"word ".repeat(38_000)}</p>` };
    for (let i = 0; i < 50; i++) expect(await deliver(box.address, { subject: "big", from: `p${i}@bulk.test`, ...big })).toBeNull();
    const at = { id: box.id, mailbox: box.address.split("@")[0]! };
    expect((await call("query", "testing:left", at)).value).toMatchObject({ row: true, threads: 50 });
    expect((await http("DELETE", `/ephemeral-inboxes/${box.id}`, box.token)).status).toBe(200);
    expect(await until(async () => (await call("query", "testing:left", at)).value, (x) => !x.row)).toEqual(GONE);
  });

  it("a full inbox refuses all mail, also from a sender with a rule; messages that come at once can close it", async () => {
    const box = await create();
    await call("mutation", "testing:fillInbox", { id: box.id, upTo: 100, admitted: 90 });
    expect(await deliver(box.address, { subject: "checked" })).toBe("Message rejected");
    expect((await http("GET", `/ephemeral-inboxes/${box.id}`, box.token)).body.messages).toBe(100);
    await http("POST", "/inbox/sender-rules", ADMIN, { pattern: "ruled.test", action: "spam" });
    const ruled = (i: number) => deliver(box.address, { subject: `unchecked ${i}`, from: "a@ruled.test" });
    expect(await ruled(0)).toBe("Message rejected");
    expect((await http("GET", `/ephemeral-inboxes/${box.id}`, box.token)).status).toBe(200);
    // All of them past the first check before any is stored: the one too many closes the inbox.
    await call("mutation", "testing:setReceived", { id: box.id, received: 99 });
    await Promise.allSettled(Array.from({ length: 6 }, (_, i) => ruled(i + 1)));
    expect((await http("GET", `/ephemeral-inboxes/${box.id}`, box.token)).status).toBe(404);
    const at = { id: box.id, mailbox: box.address.split("@")[0]! };
    expect(await until(async () => (await call("query", "testing:left", at)).value, (x) => !x.row)).toEqual(GONE);
  });

  it("many conversations go too, in steps; and the job does nothing before the inbox's time", async () => {
    const box = await create();
    const at = { id: box.id, mailbox: box.address.split("@")[0]! };
    await Promise.all(Array.from({ length: 60 }, (_, i) => deliver(box.address, { subject: `conversation ${i}`, from: `p${i}@many.test` })));
    await call("mutation", "testing:expireNow", { id: box.id });
    expect((await call("query", "testing:left", at)).value).toEqual({ row: true, notes: 60, admitted: 60, mailbox: true, threads: 60 });
    await http("DELETE", `/ephemeral-inboxes/${box.id}`, box.token);
    expect(await until(async () => (await call("query", "testing:left", at)).value, (x) => !x.row)).toEqual(GONE);
  });

  it("the SDK's calls and types match the service", async () => {
    const f = ((...x: Parameters<typeof fetch>) => SELF.fetch(...(x as [string, RequestInit]))) as typeof fetch;
    const mail = new EmberMail(agent, { baseUrl: "http://mail.test", fetch: f });
    const box = (await mail.ephemeral.create({ ttl_minutes: 5, label: "sdk" })).data!;
    expect(box).toMatchObject({ object: "ephemeral_inbox", label: "sdk", messages: 0, max_messages: 100 });
    expect((await mail.ephemeral.wait(box.id, { timeoutMs: 0 })).error?.name).toBe("timeout");
    await deliver(box.address, { subject: "Hello", attachment: "x" });
    const m = (await mail.ephemeral.wait(box.id, { from: "SENDER.test", timeoutMs: 2000 })).data!;
    expect([m.from.email.split("@")[1], m.from.name, m.to, m.cc, m.spam_reason, m.truncated, m.text.trim()]).toEqual(["sender.test", "App", [box.address], [], null, false, "hello"]);
    expect(m.attachments).toEqual([{ filename: "a.pdf", content_type: "application/pdf", size: 1 }]);
    expect(m.auth).toMatchObject({ spf: "pass", dkim: "pass", dmarc: "pass" });
    expect((await mail.ephemeral.messages(box.id)).data!.data).toEqual([{ object: "inbound_message", id: m.id, from: "App <app@sender.test>", subject: "Hello", received_at: m.received_at, spam: false }]);
    expect((await mail.ephemeral.message(box.id, m.id)).data).toEqual(m);
    const own = new EmberMail(box.token, { baseUrl: "http://mail.test", fetch: f });
    expect((await own.ephemeral.get(box.id)).data!.messages).toBe(1);
    expect((await mail.ephemeral.list()).data!.data.map((b) => b.id)).toContain(box.id);
    expect((await mail.ephemeral.remove(box.id)).data!.deleted).toBe(true);
    expect((await own.ephemeral.wait(box.id)).error?.statusCode).toBe(404);
  });

  it("its mail pushes no real mail out of a search", async () => {
    expect(await deliver("support@acme.test", { subject: "Fatura de janeiro", text: "segue a fatura" })).toBeNull();
    const box = await create();
    await Promise.all(Array.from({ length: 60 }, (_, i) => deliver(box.address, { subject: "fatura fatura", text: "fatura fatura", from: `f${i}@many.test` })));
    const found = async () => [
      (await call("query", "inbox:search", { query: "fatura" }, "user:boss")).value.map((r: any) => r.mailbox),
      (await http("GET", "/inbox/search?q=fatura", ADMIN)).body.data.map((r: any) => r.mailbox),
    ];
    expect(await found()).toEqual([["support"], ["support"]]);
    await http("DELETE", `/ephemeral-inboxes/${box.id}`, box.token);
  });

  it("the end: at its time the scheduled job deletes the mailbox, the conversations, the .eml and the attachments", async () => {
    // By key: the collector may still be removing what the tests above deleted.
    const before = new Set(await objects());
    const mine = async () => (await objects()).filter((k) => !before.has(k)).length;
    const made = (await call("mutation", "testing:ephemeral", { ttlMs: 2500 })).value as { id: string; address: string; mailbox: string };
    expect(await deliver(made.address, { subject: "first", attachment: "one" })).toBeNull();
    expect(await deliver(made.address, { subject: "second", attachment: "two" })).toBeNull();
    expect(await deliver(made.address, { subject: "second", attachment: "three" })).toBeNull();
    expect(await mine()).toBe(6);
    expect((await call("query", "testing:left", made)).value).toEqual({ row: true, notes: 3, admitted: 3, mailbox: true, threads: 2 });
    // Nobody deletes it: only its time passes.
    const left = await until(async () => (await call("query", "testing:left", made)).value, (x) => !x.row);
    expect(left).toEqual(GONE);
    expect(await until(mine, (x) => x === 0)).toBe(0);
  });

  it("past its time, access ends before the job runs, and late mail is refused instead of reaching the catch-all", async () => {
    const a = await create();
    expect(await deliver(a.address, { subject: "in time" })).toBeNull();
    // Expired with its job not run yet (late, or failed).
    await call("mutation", "testing:expireInbox", { id: a.id });
    for (const t of [a.token, agent]) for (const path of ["", "/messages", "/wait?timeout=5"]) expect((await http("GET", `/ephemeral-inboxes/${a.id}${path}`, t)).status).toBe(404);
    expect(await deliver(a.address, { subject: "late" })).toBe("Message rejected");
    const box = { id: a.id, mailbox: a.address.split("@")[0]! };
    expect((await call("query", "testing:left", box)).value.row).toBe(true);
    await http("POST", "/inbox/sender-rules", ADMIN, { pattern: "trusted.test", action: "allow" });
    const trusted = (to: string) => deliver(to, { subject: "late, from an allowed sender", from: "a@trusted.test" });
    expect(await trusted(a.address)).toBe("Message rejected");
    // The daily cron takes it.
    expect((await call("mutation", "testing:sweepInboxes", {})).value).toBe(1);
    expect(await until(async () => (await call("query", "testing:left", box)).value, (x) => !x.row)).toEqual(GONE);
    // Gone for good: still refused, with or without a tag, whatever the case. Other addresses reach the catch-all.
    for (const to of [a.address, a.address.toUpperCase(), a.address.replace("@", "+x@")]) for (const send of [() => deliver(to, { subject: "later" }), () => trusted(to)]) expect(await send()).toBe("Message rejected");
    expect(await deliver("anything@acme.test", { subject: "for the team" })).toBeNull();
    expect((await http("GET", "/inbox/threads?mailbox=geral", ADMIN)).body.page.map((t: any) => t.subject)).toEqual(["for the team"]);
  });

  it("revoking the key closes the inboxes it made", async () => {
    const k = await newKey("ephemeral", "leaked");
    const a = await create(k.token);
    await http("DELETE", `/api-keys/${k.id}`, ADMIN);
    expect((await http("GET", `/ephemeral-inboxes/${a.id}`, a.token)).status).toBe(404);
    const box = { id: a.id, mailbox: a.address.split("@")[0]! };
    expect((await until(async () => (await call("query", "testing:left", box)).value, (x) => !x.row)).row).toBe(false);
  });

  it("a key revoked while its request is still coming in makes no inbox", async () => {
    const k = await newKey("ephemeral", "slow");
    const body = new TransformStream<Uint8Array, Uint8Array>();
    const answer = SELF.fetch("http://mail.test/ephemeral-inboxes", { method: "POST", headers: { authorization: `Bearer ${k.token}`, "content-type": "application/json" }, body: body.readable });
    const w = body.writable.getWriter();
    await w.write(new TextEncoder().encode('{"label":'));
    await wait(200);
    expect((await http("DELETE", `/api-keys/${k.id}`, ADMIN)).status).toBe(200);
    await w.write(new TextEncoder().encode('"late"}'));
    await w.close();
    const r = await answer;
    expect([r.status, ((await r.json()) as any).name]).toEqual([401, "invalid_api_key"]);
    expect((await http("GET", "/ephemeral-inboxes", ADMIN)).body.data.filter((b: any) => b.label === "late")).toEqual([]);
  });

  it("late mail is refused with the spam filter off too, and when the check itself fails", async () => {
    const message = { mailbox: "geral", recipient: `${newLocalPart()}@acme.test`, text: "late" };
    const run = (runMutation: () => Promise<boolean>, m = message) => (screen as any).handler({ env: { SPAM_FILTER: "off" }, runMutation }, { message: m });
    expect(await run(async () => false)).toMatchObject({ action: "reject" });
    expect(await run(() => Promise.reject(new Error("no shard")))).toMatchObject({ action: "reject" });
    expect(await run(async () => true)).toBeNull();
    expect(await run(async () => false, { ...message, recipient: "support@acme.test" })).toBeNull();
  });

  it("no routing rule and no personal mailbox on its addresses", async () => {
    const address = `${newLocalPart()}@acme.test`;
    expect(routedAddresses([{ address }, { address: "support@acme.test" }])).toEqual(["support@acme.test"]);
    expect((await http("POST", "/inbox/members", ADMIN, { user_id: "ana", personal_address: address })).status).toBe(422);
  });
});

describe("links and codes", () => {
  const codes = (text: string, subject = "") => findCodes({ subject, text });
  it("codes: alone on a line first, then next to a word that announces one; not years, prices, dates or phone numbers", () => {
    expect(codes("Use this code to sign in:\n\n  739214  \n\nIt expires in 10 minutes.")).toEqual(["739214"]);
    expect(codes("", "123456 is your verification code")).toEqual(["123456"]);
    expect(codes("Seu código de acesso: AB3D-9F2K")).toEqual(["AB3D-9F2K"]);
    expect(codes("Your code is 482-913")).toEqual(["482913"]);
    expect(codes("Verification code sent. © 2026 Acme")).toEqual([]);
    expect(codes("Order 123456 shipped for R$ 1500,00 on 12/10/2026. Call +55 11 91234-5678.")).toEqual([]);
    expect(codes("https://app.test/code/123456")).toEqual([]);
  });
  it("links: http(s) only, decoded, without the sentence's punctuation or repeats", () => {
    expect(findLinks({ text: "Go to https://a.test/x?y=1. Or https://a.test/x?y=1", html: '<a href="mailto:x@y.test">m</a><a href="javascript:alert(1)">j</a><a href="https://b.test/?a=1&amp;b=2">b</a>' })).toEqual(["https://b.test/?a=1&b=2", "https://a.test/x?y=1"]);
  });
  it("reserved addresses", () => {
    expect(isEphemeralAddress(`${newLocalPart()}@acme.test`)).toBe(true);
    for (const a of ["tmp-short@acme.test", "tmp@acme.test", "tmp-abcdefghijklmnopq@acme.test", "support@acme.test"]) expect(isEphemeralAddress(a)).toBe(false);
  });
});
