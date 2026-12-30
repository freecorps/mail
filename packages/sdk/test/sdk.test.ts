import { describe, expect, test, vi } from "vitest";
import { EmberMail, verifyWebhook, WebhookVerificationError } from "../src/index.ts";

function fake(status = 200, reply: unknown = { id: "e1" }) {
  const calls: Array<{ url: string; method: string; headers: Headers; body: any }> = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, method: init.method!, headers: new Headers(init.headers), body: init.body ? JSON.parse(String(init.body)) : undefined });
    return Response.json(reply, { status });
  }) as typeof fetch;
  return { calls, f };
}

describe("EmberMail", () => {
  test("emails.send: bearer key, Idempotency-Key, Resend aliases, bytes attachments as base64", async () => {
    const { calls, f } = fake();
    const mail = new EmberMail("em_x", { baseUrl: "https://mail.test/", fetch: f });
    const r = await mail.emails.send(
      { from: "a@acme.test", to: ["b@x.test"], subject: "s", html: "<p>h</p>", replyTo: "r@acme.test", scheduledAt: new Date("2026-12-01T00:00:00Z"), attachments: [{ filename: "a.txt", content: new TextEncoder().encode("hi") }] },
      { idempotencyKey: "k1" },
    );
    expect(r).toEqual({ data: { id: "e1" }, error: null });
    expect(calls[0]!.url).toBe("https://mail.test/emails");
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer em_x");
    expect(calls[0]!.headers.get("idempotency-key")).toBe("k1");
    expect(calls[0]!.body).toEqual({ from: "a@acme.test", to: ["b@x.test"], subject: "s", html: "<p>h</p>", reply_to: "r@acme.test", scheduled_at: "2026-12-01T00:00:00.000Z", attachments: [{ filename: "a.txt", content: "aGk=" }] });
  });

  test("errors come back as { data: null, error } (never thrown)", async () => {
    const { f } = fake(422, { statusCode: 422, name: "validation_error", message: "to is required" });
    const mail = new EmberMail("em_x", { baseUrl: "https://mail.test", fetch: f });
    expect(await mail.emails.get("nope")).toEqual({ data: null, error: { statusCode: 422, name: "validation_error", message: "to is required", outcome: "not_sent", retryable: false } });
    const down = new EmberMail("em_x", { baseUrl: "https://mail.test", retries: 0, fetch: (async () => { throw new Error("offline"); }) as typeof fetch });
    expect((await down.domains.list()).error).toMatchObject({ name: "network_error", message: "offline", outcome: "unknown", retryable: true });
  });

  test("paths of the other resources", async () => {
    const { calls, f } = fake(200, {});
    const mail = new EmberMail("em_x", { baseUrl: "https://mail.test", fetch: f });
    await mail.batch.send([{ from: "a@acme.test", to: "b@x.test", subject: "s", text: "t" }]);
    await mail.domains.verify("d 1", { enable_routing: true });
    await mail.inbox.threads({ mailbox: "support", status: "open", limit: 10 });
    await mail.inbox.threads({ mailbox: "support", snoozed: true });
    await mail.inbox.reply("t1", "thanks");
    await mail.apiKeys.remove("k1");
    await mail.inbox.threads({ mailbox: "support", assignee: null, unread: false, tag: "order" });
    await mail.inbox.deleteThread("t/1", { timeoutMs: 1000 });
    expect(calls[0]!.headers.get("idempotency-key")).toMatch(/^[0-9a-f-]{32,36}$/); // made up for the batch
    expect(calls.map((c) => `${c.method} ${c.url.slice("https://mail.test".length)}`)).toEqual([
      "POST /emails/batch",
      "POST /domains/d%201/verify",
      "GET /inbox/threads?mailbox=support&status=open&limit=10",
      "GET /inbox/threads?mailbox=support&snoozed=true",
      "POST /inbox/threads/t1/reply",
      "DELETE /api-keys/k1",
      "GET /inbox/threads?mailbox=support&assignee=&unread=false&tag=order",
      "DELETE /inbox/threads/t%2F1",
    ]);
  });

  test("ephemeral: paths, and wait goes on over several requests until a message, the deadline or an error", async () => {
    const { calls, f } = fake(200, {});
    const mail = new EmberMail("em_x", { baseUrl: "https://mail.test", fetch: f });
    await mail.ephemeral.create({ ttl_minutes: 30 });
    await mail.ephemeral.list();
    await mail.ephemeral.get("i 1");
    await mail.ephemeral.messages("i1");
    await mail.ephemeral.messages("i1", { after: "m1", from: "@app.test", subject: "Olá & oi" });
    await mail.ephemeral.message("i1", "m1");
    await mail.ephemeral.remove("i1");
    expect(calls[0]!.body).toEqual({ ttl_minutes: 30 });
    expect(calls.map((c) => `${c.method} ${c.url.slice("https://mail.test".length)}`)).toEqual([
      "POST /ephemeral-inboxes",
      "GET /ephemeral-inboxes",
      "GET /ephemeral-inboxes/i%201",
      "GET /ephemeral-inboxes/i1/messages",
      "GET /ephemeral-inboxes/i1/messages?after=m1&from=%40app.test&subject=Ol%C3%A1+%26+oi",
      "GET /ephemeral-inboxes/i1/messages/m1",
      "DELETE /ephemeral-inboxes/i1",
    ]);
  });

  test("ephemeral.wait: several requests until a message, the deadline, an error or an abort; never past its time", async () => {
    vi.useFakeTimers();
    try {
      const seen: Array<{ after: string | null; timeout: number; at: number }> = [];
      /** `answer` gets the request's number (from 1) and how long it may hold; after `ms` it gives a body, or an HTTP status. */
      const service = (answer: (n: number, holdMs: number) => { ms: number; body?: unknown; status?: number; headers?: Record<string, string> }) => {
        seen.length = 0;
        const start = performance.now();
        const f = ((u: string, init: RequestInit) =>
          new Promise((resolve, reject) => {
            const q = new URL(u).searchParams;
            seen.push({ after: q.get("after"), timeout: Number(q.get("timeout")), at: performance.now() - start });
            const a = answer(seen.length, Number(q.get("timeout")) * 1000);
            init.signal!.addEventListener("abort", () => reject(new Error("aborted")));
            if (a.ms !== Infinity) setTimeout(() => resolve(typeof a.body === "string" ? new Response(a.body) : Response.json(a.body ?? {}, { status: a.status ?? 200, headers: a.headers ?? {} })), a.ms);
          })) as unknown as typeof fetch;
        return new EmberMail("emi_x", { baseUrl: "https://mail.test", fetch: f });
      };
      const run = async (mail: EmberMail, o: Parameters<EmberMail["ephemeral"]["wait"]>[1] = {}) => {
        const start = performance.now();
        let done: { r: Awaited<ReturnType<EmberMail["ephemeral"]["wait"]>>; ms: number } | undefined;
        void mail.ephemeral.wait("i1", o).then((r) => (done = { r, ms: performance.now() - start }));
        while (!done) await vi.advanceTimersByTimeAsync(100);
        return done;
      };
      const none = { message: null };
      const message = { id: "m2", subject: "Hi", from: { email: "a@b.test" } };

      // Three requests: two held to the end, then the message.
      const got = await run(service((n, hold) => (n < 3 ? { ms: hold, body: none } : { ms: 10, body: { message } })), { after: "m1", timeoutMs: 120_000 });
      expect(got.r).toEqual({ data: message, error: null });
      expect(seen.map((s) => [s.after, Math.round(s.timeout)])).toEqual([["m1", 50], ["m1", 50], ["m1", 20]]);

      // Nothing: 60 s by default. A service that hangs, or asks to retry much later, does not stretch it.
      const quiet = await run(service((_n, hold) => ({ ms: hold, body: none })));
      expect(quiet.r.error).toMatchObject({ name: "timeout", retryable: true });
      expect(Math.round(quiet.ms / 1000)).toBe(60);
      expect((await run(service(() => ({ ms: Infinity })), { timeoutMs: 1000 })).ms).toBeLessThan(4500);
      const down = await run(service(() => ({ ms: 1, status: 503, headers: { "retry-after": "60" } })), { timeoutMs: 1000 });
      expect([down.r.error?.statusCode, down.ms < 4500]).toEqual([503, true]);
      // Asked to come back in 5 s, it does.
      expect((await run(service((n) => (n === 1 ? { ms: 0, status: 503, headers: { "retry-after": "5" } } : { ms: 0, body: { message } })))).r.data).toEqual(message);
      expect(Math.round(seen[1]!.at / 1000)).toBe(5);
      // Longer than a timer can be, or no number at all.
      for (const timeoutMs of [Infinity, 2 ** 31]) expect((await run(service((n) => ({ ms: 10, body: n < 3 ? none : { message } })), { timeoutMs })).r.data).toEqual(message);
      expect((await run(service(() => ({ ms: 1, body: none })), { timeoutMs: NaN })).r.error?.name).toBe("validation_error");
      expect(seen).toHaveLength(0);
      // A request that hangs is given up 10 s past what it asked for, and tried again.
      expect((await run(service((n) => (n === 1 ? { ms: Infinity } : { ms: 1, body: { message } })), { timeoutMs: 120_000 })).ms).toBeLessThan(62_000);

      // A short outage does not end a long wait; one that lasts is what it reports.
      expect((await run(service((n) => (n < 6 ? { ms: 1, status: 502 } : { ms: 1, body: { message } })), { timeoutMs: 300_000 })).r.data).toEqual(message);
      expect((await run(service(() => ({ ms: 1, status: 502 })), { timeoutMs: 5000 })).r.error).toMatchObject({ statusCode: 502 });

      // Whatever answers at once is not asked in a tight loop.
      await run(service(() => ({ ms: 0, body: none })), { timeoutMs: 10_000 });
      expect(seen.length).toBeLessThanOrEqual(12);
      // One look, no wait.
      expect((await run(service(() => ({ ms: 1, body: none })), { timeoutMs: 0 })).r.error?.name).toBe("timeout");
      expect(seen).toMatchObject([{ timeout: 0 }]);

      // An inbox that expired meanwhile, or something else answering at that address, ends it.
      expect((await run(service(() => ({ ms: 1, status: 404, body: { statusCode: 404, name: "not_found", message: "gone" } })))).r.error).toMatchObject({ statusCode: 404, name: "not_found" });
      for (const body of ["", "<html>", {}]) expect((await run(service(() => ({ ms: 1, body })))).r.error).toMatchObject({ name: "invalid_response", retryable: false });
      expect(seen).toHaveLength(1);

      // The system's clock set back an hour during the wait does not stretch it: `wait` must not measure with `Date.now()`
      // (with it, this one ends only at the 3 s of grace, after 8 s).
      setTimeout(() => vi.setSystemTime(Date.now() - 3_600_000), 1500);
      const back = await run(service((_n, hold) => ({ ms: Math.min(hold, 1000), body: none })), { timeoutMs: 5000 });
      expect(back.ms).toBeLessThan(6000);
      expect(seen.length).toBeLessThanOrEqual(7);

      const ctl = new AbortController();
      setTimeout(() => ctl.abort(), 2000);
      const cut = await run(service((_n, hold) => ({ ms: hold, body: none })), { signal: ctl.signal });
      expect([cut.r.error?.name, cut.ms < 2500]).toEqual(["aborted", true]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a body that stalls or is cut after its headers: the timeout and the signal still hold", async () => {
    let asked = 0;
    /** Answers the headers and half a body; then nothing more, or a broken connection. */
    const half = (end: "stall" | "cut", status = 200) =>
      new EmberMail("em_x", {
        baseUrl: "https://mail.test",
        retries: 0,
        fetch: (async (_u: string, init: RequestInit) => {
          asked++;
          const body = new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode('{"message":'));
              if (end === "cut") setTimeout(() => c.error(new TypeError("terminated")), 5);
              else init.signal!.addEventListener("abort", () => c.error(new Error("aborted")));
            },
          });
          return new Response(body, { status });
        }) as typeof fetch,
      });
    expect((await half("stall").emails.get("e1", { timeoutMs: 20 })).error).toMatchObject({ name: "timeout", outcome: "unknown", retryable: true });
    expect((await half("cut").emails.get("e1")).error).toMatchObject({ name: "network_error", outcome: "unknown", retryable: true });
    // The status alone already says it was refused.
    expect((await half("cut", 422).emails.get("e1")).error).toMatchObject({ statusCode: 422, outcome: "not_sent", retryable: false });
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(), 20);
    expect((await half("stall").ephemeral.wait("i1", { signal: ctl.signal })).error).toMatchObject({ name: "aborted" });
    // Cut connections are a short outage: the wait asks again, and reports them only when they last.
    asked = 0;
    expect((await half("cut").ephemeral.wait("i1", { timeoutMs: 1100 })).error).toMatchObject({ name: "network_error", retryable: true });
    expect(asked).toBeGreaterThan(1);
  });

  test("sends retry a server error or no answer with the same idempotency key; a refusal (4xx) is not retried", async () => {
    const keys: string[] = [];
    let n = 0;
    const flaky = (async (_u: string, init: RequestInit) => {
      keys.push(new Headers(init.headers).get("idempotency-key")!);
      n++;
      if (n === 1) throw new Error("reset");
      if (n === 2) return Response.json({ message: "busy" }, { status: 503 });
      return Response.json({ id: "e9" });
    }) as typeof fetch;
    const mail = new EmberMail("em_x", { baseUrl: "https://mail.test", fetch: flaky });
    expect(await mail.emails.send({ from: "a@acme.test", to: "b@x.test", subject: "s", text: "t" })).toEqual({ data: { id: "e9" }, error: null });
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(1);

    const { calls, f } = fake(403, { statusCode: 403, name: "invalid_from_address", message: "no" });
    const refused = await new EmberMail("em_x", { baseUrl: "https://mail.test", fetch: f }).emails.send({ from: "a@else.test", to: "b@x.test", subject: "s", text: "t" });
    expect(refused.error).toMatchObject({ statusCode: 403, outcome: "not_sent", retryable: false });
    expect(calls).toHaveLength(1);
    // A write without an idempotency key is never retried (it could run twice).
    let posts = 0;
    const once = new EmberMail("em_x", { baseUrl: "https://mail.test", fetch: (async () => (posts++, Response.json({}, { status: 503 }))) as typeof fetch });
    expect((await once.suppressions.add("x@y.test")).error).toMatchObject({ outcome: "unknown", retryable: true });
    expect(posts).toBe(1);
  });

  test("timeout and abort: no answer in time is `timeout` (outcome unknown); an aborted call stops its retries", async () => {
    const hang = (async (_u: string, init: RequestInit) =>
      new Promise<Response>((_, reject) => init.signal!.addEventListener("abort", () => reject(new Error("aborted"))))) as typeof fetch;
    const mail = new EmberMail("em_x", { baseUrl: "https://mail.test", fetch: hang, retries: 0 });
    expect((await mail.emails.get("e1", { timeoutMs: 20 })).error).toMatchObject({ name: "timeout", statusCode: 0, outcome: "unknown" });
    expect((await mail.inbox.deleteThread("t1", { timeoutMs: 20 })).error).toMatchObject({ name: "timeout" });
    const ctl = new AbortController();
    const p = mail.emails.send({ from: "a@acme.test", to: "b@x.test", subject: "s", text: "t" }, { signal: ctl.signal });
    ctl.abort();
    expect((await p).error).toMatchObject({ name: "aborted", retryable: false });
    // An already-aborted signal sends nothing.
    let sent = 0;
    const counting = new EmberMail("em_x", { baseUrl: "https://mail.test", fetch: (async () => (sent++, Response.json({ id: "e1" }))) as typeof fetch });
    expect((await counting.emails.send({ from: "a@acme.test", to: "b@x.test", subject: "s", text: "t" }, { signal: AbortSignal.abort() })).error).toMatchObject({ name: "aborted", outcome: "not_sent" });
    expect(sent).toBe(0);
  });

  test("emails.list: filters in the query string; emails.waitFor polls until sent, delivered or a failure", async () => {
    const { calls, f } = fake(200, { object: "list", data: [], has_more: false, next_cursor: null });
    const mail = new EmberMail("em_x", { baseUrl: "https://mail.test", fetch: f });
    await mail.emails.list({ status: "bounced", tag: "order:42", to: "b@x.test", since: new Date("2026-11-01T00:00:00Z"), limit: 50, cursor: "c1" });
    expect(calls[0]!.url).toBe("https://mail.test/emails?status=bounced&tag=order%3A42&to=b%40x.test&since=2026-11-01T00%3A00%3A00.000Z&limit=50&cursor=c1");

    const seq = ["queued", "sending", "delivered"];
    let i = 0;
    const polling = new EmberMail("em_x", { baseUrl: "https://mail.test", fetch: (async () => Response.json({ id: "e1", last_event: seq[Math.min(i++, seq.length - 1)] })) as typeof fetch });
    expect((await polling.emails.waitFor("e1", { until: ["delivered"], intervalMs: 5 })).data).toMatchObject({ last_event: "delivered" });
    i = 0;
    const bounced = ["queued", "bounced"];
    const failing = new EmberMail("em_x", { baseUrl: "https://mail.test", fetch: (async () => Response.json({ id: "e2", last_event: bounced[Math.min(i++, 1)] })) as typeof fetch });
    expect((await failing.emails.waitFor("e2", { intervalMs: 5 })).data).toMatchObject({ last_event: "bounced" });
    const stuck = new EmberMail("em_x", { baseUrl: "https://mail.test", fetch: (async () => Response.json({ id: "e3", last_event: "queued" })) as typeof fetch });
    expect((await stuck.emails.waitFor("e3", { timeoutMs: 30, intervalMs: 5 })).error).toMatchObject({ name: "timeout", message: expect.stringMatching(/queued/) });
    // A check that hangs is cut at the deadline too (no per-check 30 s wait).
    const hangs = new EmberMail("em_x", { baseUrl: "https://mail.test", fetch: (async (_u: string, init: RequestInit) => new Promise<Response>((_, reject) => init.signal!.addEventListener("abort", () => reject(new Error("aborted"))))) as typeof fetch });
    const t0 = Date.now();
    expect((await hangs.emails.waitFor("e4", { timeoutMs: 50 })).error).toMatchObject({ name: "timeout" });
    expect(Date.now() - t0).toBeLessThan(1000);
    // An already-aborted signal makes no check; a check that answers right at the deadline still counts.
    let checks = 0;
    const counted = new EmberMail("em_x", { baseUrl: "https://mail.test", fetch: (async () => (checks++, Response.json({ id: "e5", last_event: "sent" }))) as typeof fetch });
    expect((await counted.emails.waitFor("e5", { signal: AbortSignal.abort() })).error).toMatchObject({ name: "aborted" });
    expect(checks).toBe(0);
    // (this fetch ignores the abort and answers after the 30 ms deadline: its answer is still used)
    const slow = new EmberMail("em_x", { baseUrl: "https://mail.test", fetch: (async () => (await new Promise((r) => setTimeout(r, 60)), Response.json({ id: "e6", last_event: "delivered" }))) as typeof fetch });
    expect((await slow.emails.waitFor("e6", { timeoutMs: 30 })).data).toMatchObject({ last_event: "delivered" });
  });
});

describe("verifyWebhook (Standard Webhooks)", () => {
  // The spec's own test vector (standard-webhooks/libraries).
  const secret = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
  const id = "msg_p5jXN8AQM9LWM0D4loKWxJek";
  const ts = 1614265330;
  const body = '{"test": 2432232314}';
  const sig = "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=";

  test("accepts the spec's signed request, with several signatures and plain header objects", async () => {
    const ev = await verifyWebhook({ secret, headers: new Headers({ "webhook-id": id, "webhook-timestamp": String(ts), "webhook-signature": `v1,bm9wZQ== ${sig}` }), body, now: ts * 1000 });
    expect(ev).toEqual({ test: 2432232314 });
    await expect(verifyWebhook({ secret, headers: { "Webhook-Id": id, "webhook-timestamp": String(ts), "webhook-signature": [sig] }, body, now: ts * 1000 })).resolves.toBeTruthy();
  });

  test("refuses a changed body, a wrong secret, an old timestamp and missing headers", async () => {
    const headers = { "webhook-id": id, "webhook-timestamp": String(ts), "webhook-signature": sig };
    await expect(verifyWebhook({ secret, headers, body: body + " ", now: ts * 1000 })).rejects.toBeInstanceOf(WebhookVerificationError);
    await expect(verifyWebhook({ secret: "whsec_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", headers, body, now: ts * 1000 })).rejects.toThrow(/no matching/);
    await expect(verifyWebhook({ secret, headers, body, now: (ts + 301) * 1000 })).rejects.toThrow(/timestamp/);
    await expect(verifyWebhook({ secret, headers: { "webhook-id": id }, body })).rejects.toThrow(/missing/);
    await expect(verifyWebhook({ secret: "whsec_not base64!", headers, body, now: ts * 1000 })).rejects.toBeInstanceOf(WebhookVerificationError);
    await expect(verifyWebhook({ secret: "whsec_", headers, body, now: ts * 1000 })).rejects.toThrow(/empty/);
  });
});
