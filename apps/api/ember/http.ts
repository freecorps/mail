// Resend-compatible-ish HTTP API (same paths and shapes where they overlap, so Resend's DX carries over):
//
//   POST   /emails                 { from, to, subject, html?, text?, cc?, bcc?, reply_to?, headers?, attachments?,
//                                     tags?, scheduled_at?, template?: { name, data } }   Idempotency-Key header
//   POST   /emails/batch           [ ...same ]
//   GET    /emails/:id             POST /emails/:id/cancel
//   GET    /domains                POST /domains { name, receiving?, sending? }
//   GET    /domains/:id            POST /domains/:id/verify { enable_routing? }   DELETE /domains/:id
//   POST   /domains/import         POST /domains/:id/forget (record only; for scripts/domains.ts)
//   GET    /emails?status=&tag=name:value&to=&since=&until=&limit=&cursor=&project=
//   GET    /api-keys               POST /api-keys { name, permission?, project?, domain? }   DELETE /api-keys/:id
//   GET    /templates              POST /templates { name, subject, html, text?, layout? }   DELETE /templates/:name
//   POST   /suppressions { email } DELETE /suppressions/:email
//   GET    /inbox/mailboxes        POST /inbox/mailboxes { name, address, display_name?, auto_reply?, owner?, catch_all?, retention?, quiet? }
//   GET    /inbox/threads?mailbox=&status=&cursor=   GET /inbox/threads/:id   POST /inbox/threads/:id/reply { text }
//   GET    /inbox/search?q=&mailbox=                  POST /inbox/members { user_id, mailboxes, admin?, personal_address? }
//   DELETE /inbox/threads/:id (full_access: the conversation, its messages and files, for good)
//   GET    /inbox/sent?mailbox=&before=&limit=     GET /inbox/members (members + access requests)
//   GET    /inbox/sender-rules?mailbox=            POST /inbox/sender-rules { pattern, action, mailbox?, note? }
//   DELETE /inbox/sender-rules?pattern=&mailbox=   (no mailbox: the rules for every mailbox, full_access keys only)
//   POST   /ephemeral-inboxes { ttl_minutes?, domain?, label? } → address, token     GET /ephemeral-inboxes
//   GET    /ephemeral-inboxes/:id  DELETE /ephemeral-inboxes/:id
//   GET    /ephemeral-inboxes/:id/messages?after=&from=&subject=     GET /ephemeral-inboxes/:id/messages/:message
//   GET    /ephemeral-inboxes/:id/wait?timeout=&after=&from=&subject=  (answers when a message arrives, or null)
//   POST   /mcp                    the same inboxes as MCP tools (Streamable HTTP)
//   GET    /webhooks               POST /webhooks { endpoint, events, project?, mailboxes?, description? } → signing_secret
//   GET    /webhooks/:id (no secret: create and rotate return it)   PATCH /webhooks/:id { endpoint?, events?, project?, mailboxes?, description?, enabled? }
//   DELETE /webhooks/:id           POST /webhooks/:id/rotate | /test     GET /webhooks/:id/deliveries
//   POST   /webhooks/deliveries/:id/retry
//
// Auth: `Authorization: Bearer em_...` (API keys, hashed at rest) or the Worker's EMBER_ADMIN_TOKEN (bootstrap).
// /ephemeral-inboxes/:id also takes the inbox's own token (`emi_...`), which no other route knows.
import { httpRouter, MAX_HTTP_BODY_BYTES, readLimitedText, type FunctionArgs, type FunctionReturnType } from "@freecorps/ember-server";
import { components, httpAction, type ActionCtx } from "./_generated/server";
import { limiter } from "./limits.ts";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { toThreadId } from "./ids.ts";
import { parseAddress, domainOf, type SendInput } from "@freecorps/ember-email";
import { isDomainName } from "@freecorps/ember-email/cloudflare";
import { ApiError, authenticate, body, errorResponse, iso, json, MAX_SEND_BODY_BYTES, need, newToken, ownWords, parseWhen, sha256Hex, type Principal } from "../src/api.ts";
import { domainList, findCodes, findLinks, INBOX_TOKEN_PREFIX, isEphemeralAddress, MAX_MESSAGES, MAX_WAIT_S, newLocalPart, TTL_MINUTES } from "../src/ephemeral.ts";
import { answer } from "../src/mcp.ts";
import { mailServer } from "../src/mcp-tools.ts";
import { newSecret } from "../src/webhooks.ts";
import { isEphemeralOwner } from "./access.ts";

const email = components.email.lib;
const http = httpRouter();

/** The personal mailboxes and their owners (ember/access.ts): no key reads or answers them. */
const personalMailboxes = (ctx: ActionCtx) => ctx.runQuery(internal.access.personalMailboxes, {});
const notPersonal = (personal: Record<string, string>, mailbox: string) => {
  if (Object.hasOwn(personal, mailbox)) throw new ApiError(403, "personal_mailbox", "A personal mailbox is read only in its owner's inbox");
};

async function checkProject(ctx: ActionCtx, project: string) {
  if (project.startsWith("mailbox:")) notPersonal(await personalMailboxes(ctx), project.slice(8));
}

type Handler = (ctx: ActionCtx, request: Request, p: Principal, url: URL) => Promise<Response>;
/** Who calls. A key whose project is a personal mailbox (made before such projects were refused) is of no use. */
const principal = async (ctx: ActionCtx, request: Request): Promise<Principal> => {
  const p = await authenticate(request, ctx.env, (hash) => ctx.runQuery(internal.keys.byHash, { hash }));
  await checkProject(ctx, p.project);
  return p;
};
/** The answer to a failed request. Guessing at keys is slowed down: past the limit of its address, a 401 turns into a 429. */
async function refusal(ctx: ActionCtx, request: Request, e: unknown): Promise<Response> {
  // Cloudflare names the address of every request from outside. Without one (local, another Worker), nobody is counted:
  // a shared count would let one caller lock the others out.
  const address = request.headers.get("cf-connecting-ip");
  if (address && e instanceof ApiError && e.statusCode === 401) {
    const r = await limiter.limit(ctx, "invalidKey", { key: address });
    if (!r.ok) return json({ statusCode: 429, name: "rate_limit_exceeded", message: "Too many invalid keys" }, 429, { "retry-after": String(Math.ceil(r.retryAfter / 1000)) });
  }
  return errorResponse(e);
}
/** A route that finds out who calls by itself. */
const openRoute = (h: (ctx: ActionCtx, request: Request, url: URL) => Promise<Response>) =>
  httpAction(async (ctx, request) => {
    try {
      return await h(ctx, request, new URL(request.url));
    } catch (e) {
      return refusal(ctx, request, e);
    }
  });
const route = (h: Handler) => openRoute(async (ctx, request, url) => h(ctx, request, await principal(ctx, request), url));
/** `?limit=`: absent → `fallback`; a positive integer, capped at 100; anything else is a 422 (never NaN downstream). */
const pageLimit = (url: URL, fallback: number) => {
  const raw = url.searchParams.get("limit");
  if (raw === null || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new ApiError(422, "validation_error", "limit must be a positive integer");
  return Math.min(100, n);
};
/** The email component's thread statuses (`@email/lib:setStatus`). */
const THREAD_STATUSES = ["open", "waiting", "closed", "spam"] as const satisfies ReadonlyArray<FunctionArgs<typeof email.setStatus>["status"]>;
const isThreadStatus = (x: unknown): x is (typeof THREAD_STATUSES)[number] => (THREAD_STATUSES as readonly unknown[]).includes(x);
const tail = (url: URL, prefix: string) => decodeURIComponent(url.pathname.slice(prefix.length)).split("/").filter(Boolean);

// ------------------------------------------------------------------------------------------------ emails

type ResendEmail = {
  from: string;
  to: string | string[];
  subject?: string;
  html?: string;
  text?: string;
  cc?: string | string[];
  bcc?: string | string[];
  reply_to?: string | string[];
  headers?: Record<string, string>;
  attachments?: Array<{ filename: string; content?: string; content_type?: string; content_id?: string }>;
  tags?: Array<{ name: string; value: string }>;
  scheduled_at?: string | number;
  template?: { name?: string; id?: string; data?: unknown; variables?: unknown };
};

async function toSendInput(ctx: ActionCtx, p: Principal, e: ResendEmail, key?: string): Promise<SendInput> {
  if (!e || typeof e !== "object") throw new ApiError(422, "validation_error", "each email must be an object");
  if (typeof e.from !== "string" && typeof e.from !== "object") throw new ApiError(422, "missing_required_field", "from is required");
  if (!e.to) throw new ApiError(422, "missing_required_field", "to is required");
  const fromDomain = domainOf(parseAddress(e.from as string).email);
  if (p.domain && fromDomain !== p.domain) throw new ApiError(403, "invalid_from_address", `This API key can only send from ${p.domain}`);
  const d = await ctx.runQuery(internal.domains.get, { name: fromDomain });
  if (!d || !d.sending || d.status === "failed") throw new ApiError(403, "invalid_from_address", `The ${fromDomain} domain is not set up for sending (POST /domains)`);
  const attachments: NonNullable<SendInput["attachments"]> = [];
  for (const a of e.attachments ?? []) {
    if (!a?.filename || typeof a.content !== "string") throw new ApiError(422, "validation_error", "attachments need filename and base64 content");
    let bytes: Uint8Array;
    try {
      const binary = atob(a.content);
      bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    } catch {
      throw new ApiError(422, "validation_error", `attachment ${a.filename}: content must be base64`);
    }
    const contentType = a.content_type ?? "application/octet-stream";
    const file = await ctx.storage.store(bytes, { contentType });
    attachments.push({ filename: a.filename, contentType, file, ...(a.content_id ? { contentId: a.content_id, inline: true } : {}) });
  }
  const replyTo = Array.isArray(e.reply_to) ? e.reply_to[0] : e.reply_to;
  const sendAt = parseWhen(e.scheduled_at);
  const tpl = e.template ? { name: e.template.name ?? e.template.id ?? "", data: e.template.data ?? e.template.variables ?? {} } : undefined;
  return {
    project: p.project,
    from: e.from,
    to: e.to,
    ...(e.cc ? { cc: e.cc } : {}),
    ...(e.bcc ? { bcc: e.bcc } : {}),
    ...(replyTo ? { replyTo } : {}),
    ...(e.subject !== undefined ? { subject: e.subject } : {}),
    ...(e.html !== undefined ? { html: e.html } : {}),
    ...(e.text !== undefined ? { text: e.text } : {}),
    ...(e.headers ? { headers: e.headers } : {}),
    ...(attachments.length ? { attachments } : {}),
    ...(e.tags?.length ? { tags: Object.fromEntries(e.tags.map((t) => [t.name, t.value])) } : {}),
    ...(sendAt ? { sendAt } : {}),
    ...(tpl ? { template: tpl } : {}),
    ...(key ? { idempotencyKey: key } : {}),
  };
}

const idemKey = (request: Request) => {
  const k = request.headers.get("idempotency-key");
  if (k !== null && (!k || k.length > 256)) throw new ApiError(422, "invalid_idempotency_key", "Idempotency-Key must be 1-256 characters");
  return k ?? undefined;
};

http.route({
  path: "/emails",
  method: "POST",
  handler: route(async (ctx, request, p) => {
    need(p, "sending_access");
    const input = await toSendInput(ctx, p, await body<ResendEmail>(request, MAX_SEND_BODY_BYTES), idemKey(request));
    const r = (await ctx.runMutation(email.send, input)) as { id: string; duplicate?: true };
    return json({ id: r.id }, 200, r.duplicate ? { "idempotent-replayed": "true" } : {});
  }),
});

http.route({
  path: "/emails/batch",
  method: "POST",
  handler: route(async (ctx, request, p) => {
    need(p, "sending_access");
    const list = await body<ResendEmail[]>(request, MAX_SEND_BODY_BYTES);
    if (!Array.isArray(list) || !list.length || list.length > 100) throw new ApiError(422, "validation_error", "the body must be an array of 1 to 100 emails");
    const key = idemKey(request);
    const inputs = [];
    for (const [i, e] of list.entries()) inputs.push(await toSendInput(ctx, p, e, key ? `${key}#${i}` : undefined));
    const r = (await ctx.runMutation(email.sendBatch, { emails: inputs })) as Array<{ id: string }>;
    return json({ data: r.map((x) => ({ id: x.id })) });
  }),
});

/** An email of the email component, as `email.get` and the pages of `email.list` return it. */
type EmailDoc = NonNullable<FunctionReturnType<typeof email.get>>;

const emailView = (e: EmailDoc) => ({
  object: "email",
  id: e._id,
  to: e.to.map((a) => a.email),
  from: e.from.name ? `${e.from.name} <${e.from.email}>` : e.from.email,
  created_at: iso(e._creationTime),
  subject: e.subject,
  html: e.html ?? null,
  text: e.text ?? null,
  cc: (e.cc ?? []).map((a) => a.email),
  bcc: (e.bcc ?? []).map((a) => a.email),
  reply_to: e.replyTo ? [e.replyTo.email] : null,
  last_event: e.status,
  /** Email Service's message id (what delivery events refer to). */
  message_id: e.messageId ?? null,
  scheduled_at: e.status === "scheduled" ? iso(e.sendAt) : null,
  tags: e.tags ? Object.entries(e.tags).map(([name, value]) => ({ name, value })) : [],
  ...(e.error ? { error: e.error } : {}),
});

// The project's emails, newest first, filtered (status, tag, recipient, time). Filters apply over pages of the project's
// emails, so a page can come back with fewer than `limit` items and still a `next_cursor`: keep going until it is null.
const LIST_SCAN_PAGES = 20;
http.route({
  path: "/emails",
  method: "GET",
  handler: route(async (ctx, _r, p, url) => {
    need(p, "sending_access");
    const q = url.searchParams;
    const project = q.get("project") && p.permission === "full_access" ? q.get("project")! : p.project;
    await checkProject(ctx, project);
    const limit = pageLimit(url, 20);
    const status = q.get("status");
    const to = q.get("to")?.trim().toLowerCase() || null;
    const tag = q.get("tag");
    const [tagName, tagValue] = tag ? [tag.slice(0, tag.indexOf(":") < 0 ? tag.length : tag.indexOf(":")), tag.includes(":") ? tag.slice(tag.indexOf(":") + 1) : null] : [null, null];
    const when = (k: string) => {
      const raw = q.get(k);
      if (!raw) return null;
      const t = Date.parse(raw);
      if (!Number.isFinite(t)) throw new ApiError(422, "validation_error", `${k} must be an ISO 8601 date`);
      return t;
    };
    const since = when("since");
    const until = when("until");
    const keep = (e: EmailDoc) =>
      (!p.domain || domainOf(e.from.email) === p.domain) &&
      (!status || e.status === status) &&
      (!to || [...e.to, ...(e.cc ?? []), ...(e.bcc ?? [])].some((a) => a.email.toLowerCase() === to)) &&
      (!tagName || (e.tags && Object.hasOwn(e.tags, tagName) && (tagValue === null || e.tags[tagName] === tagValue))) &&
      (since === null || e._creationTime >= since) &&
      (until === null || e._creationTime < until);
    const data: unknown[] = [];
    let cursor: string | null = q.get("cursor");
    let done = false;
    // Each read asks for at most the items still missing, so a page is never cut midway (the cursor would skip the rest).
    for (let i = 0; i < LIST_SCAN_PAGES && data.length < limit && !done; i++) {
      const page = await ctx.runQuery(email.list, { project, paginationOpts: { numItems: limit - data.length, cursor } });
      for (const e of page.page) {
        // Newest first: past `since`, nothing older can match.
        if (since !== null && e._creationTime < since) {
          done = true;
          break;
        }
        if (keep(e)) data.push(emailView(e));
      }
      cursor = page.continueCursor;
      done ||= page.isDone;
    }
    return json({ object: "list", data, has_more: !done, next_cursor: done ? null : cursor });
  }),
});

http.route({
  pathPrefix: "/emails/",
  method: "GET",
  handler: route(async (ctx, _request, p, url) => {
    need(p, "sending_access");
    const [id, sub] = tail(url, "/emails/");
    const e = id ? await ctx.runQuery(email.get, { id }) : null;
    if (!e || (e.project !== p.project && p.permission !== "full_access")) throw new ApiError(404, "not_found", "Email not found");
    await checkProject(ctx, e.project);
    if (sub === "events") {
      const evs = await ctx.runQuery(email.events, { id: e._id });
      return json({ data: evs.map((x) => ({ id: x.eventId, type: x.type, recipient: x.recipient ?? null, at: iso(x.at), received_at: iso(x.receivedAt), terminal: x.terminal, reason: x.reason ?? null, bounce_type: x.bounceType ?? null, smtp_status: x.smtpStatus ?? null, duplicates: x.duplicates ?? 0 })) });
    }
    if (sub) throw new ApiError(404, "not_found", "Not found");
    return json(emailView(e));
  }),
});

http.route({
  pathPrefix: "/emails/",
  method: "POST",
  handler: route(async (ctx, _request, p, url) => {
    need(p, "sending_access");
    const [id, action] = tail(url, "/emails/");
    if (action !== "cancel" || !id) throw new ApiError(404, "not_found", "Not found");
    const e = await ctx.runQuery(email.get, { id });
    if (!e || (e.project !== p.project && p.permission !== "full_access")) throw new ApiError(404, "not_found", "Email not found");
    await checkProject(ctx, e.project);
    const r = (await ctx.runMutation(email.cancel, { id: e._id })) as { ok: boolean; status: string };
    if (!r.ok) throw new ApiError(422, "validation_error", `Email is ${r.status} and cannot be canceled`);
    return json({ object: "email", id: e._id });
  }),
});

// ------------------------------------------------------------------------------------------------ domains

const domainView = (d: Doc<"domains">) => ({
  object: "domain",
  id: d._id,
  name: d.name,
  status: d.status,
  created_at: iso(d.createdAt),
  capabilities: { sending: d.sending ? "enabled" : "disabled", receiving: d.receiving ? "enabled" : "disabled" },
  records: d.records.map((r) => ({ record: r.purpose === "receiving" ? "Receiving" : "Sending", type: r.type, name: r.name, value: r.value, ttl: r.ttl === 1 || !r.ttl ? "Auto" : String(r.ttl), ...(r.priority !== undefined ? { priority: r.priority } : {}) })),
  routing_status: d.routingStatus ?? null,
  /** What onboarding created in Cloudflare (ids only): removed with the domain. */
  cloudflare: { zone_id: d.zoneId ?? null, sending_tag: d.sendingTag ?? null, rule_ids: d.ruleIds, subscription_id: d.subscriptionId ?? null, created_sending: !!d.createdSending, catch_all: d.catchAll ?? null },
  notes: d.notes,
});

http.route({
  path: "/domains",
  method: "GET",
  handler: route(async (ctx, _r, p) => {
    need(p);
    return json({ data: (await ctx.runQuery(internal.domains.list, {})).map(domainView) });
  }),
});
http.route({
  path: "/domains",
  method: "POST",
  handler: route(async (ctx, request, p) => {
    need(p);
    const b = await body<{ name?: string; sending?: boolean; receiving?: boolean; enable_routing?: boolean }>(request);
    if (typeof b.name !== "string") throw new ApiError(422, "missing_required_field", "name is required");
    // Checked here: an error thrown inside the domains:sync action reaches us as an ActionCallError (no status).
    if (!isDomainName(b.name.toLowerCase())) throw new ApiError(422, "validation_error", `Invalid domain name ${JSON.stringify(b.name)}`);
    await ctx.runAction(internal.domains.sync, { name: b.name, ...(b.sending !== undefined ? { sending: b.sending } : {}), ...(b.receiving !== undefined ? { receiving: b.receiving } : {}), ...(b.enable_routing ? { enableRouting: true } : {}) });
    // Just saved by domains:sync.
    return json(domainView((await ctx.runQuery(internal.domains.get, { name: b.name.toLowerCase() }))!), 201);
  }),
});
/** Records a domain onboarded from the operator's machine (scripts/domains.ts): the Worker holds no CF token. */
http.route({
  path: "/domains/import",
  method: "POST",
  handler: route(async (ctx, request, p) => {
    need(p);
    const d = await body<Record<string, unknown>>(request);
    // Same normalization as POST /domains: names are stored lowercase.
    if (typeof d.name === "string") d.name = d.name.toLowerCase();
    if (typeof d.name !== "string" || !isDomainName(d.name)) throw new ApiError(422, "validation_error", `Invalid domain name ${JSON.stringify(d.name)}`);
    // The operator's JSON as it came: domains:save's validators check every field, and their ValidationError is a 422
    // (errorResponse).
    await ctx.runMutation(internal.domains.save, d as FunctionArgs<typeof internal.domains.save>);
    return json(domainView((await ctx.runQuery(internal.domains.get, { name: String(d.name) }))!), 201);
  }),
});
const domainById = async (ctx: ActionCtx, id: string | undefined) => {
  const d = id ? await ctx.runQuery(internal.domains.getById, { id }) : null;
  if (!d) throw new ApiError(404, "not_found", "Domain not found");
  return d;
};
http.route({
  pathPrefix: "/domains/",
  method: "GET",
  handler: route(async (ctx, _r, p, url) => {
    need(p);
    return json(domainView(await domainById(ctx, tail(url, "/domains/")[0])));
  }),
});
http.route({
  pathPrefix: "/domains/",
  method: "POST",
  handler: route(async (ctx, request, p, url) => {
    need(p);
    const [id, action] = tail(url, "/domains/");
    if (action === "forget") {
      // Record only: the operator already deleted the Cloudflare side (scripts/domains.ts remove). DELETE does both.
      const d = await domainById(ctx, id);
      await ctx.runMutation(internal.domains.remove, { name: d.name });
      return json({ object: "domain", id: d._id, deleted: true });
    }
    if (action !== "verify") throw new ApiError(404, "not_found", "Not found");
    const d = await domainById(ctx, id);
    const b = request.headers.get("content-type")?.includes("json") ? await body<{ enable_routing?: boolean }>(request).catch(() => ({}) as { enable_routing?: boolean }) : {};
    await ctx.runAction(internal.domains.sync, { name: d.name, ...(b.enable_routing ? { enableRouting: true } : {}) });
    return json(domainView((await ctx.runQuery(internal.domains.get, { name: d.name }))!));
  }),
});
http.route({
  pathPrefix: "/domains/",
  method: "DELETE",
  handler: route(async (ctx, _r, p, url) => {
    need(p);
    const d = await domainById(ctx, tail(url, "/domains/")[0]);
    const r = await ctx.runAction(internal.domains.destroy, { name: d.name });
    if (!r.deleted) throw new ApiError(502, "application_error", r.errors.join("; "));
    return json({ object: "domain", id: d._id, deleted: true });
  }),
});

// ------------------------------------------------------------------------------------------------ api keys

http.route({
  path: "/api-keys",
  method: "POST",
  handler: route(async (ctx, request, p) => {
    need(p);
    const b = await body<{ name?: string; permission?: string; project?: string; domain_id?: string; domain?: string }>(request);
    if (!b.name) throw new ApiError(422, "missing_required_field", "name is required");
    if (b.project !== undefined && (typeof b.project !== "string" || !/^[a-z0-9][a-z0-9:._-]{0,63}$/.test(b.project))) throw new ApiError(422, "validation_error", "Invalid project");
    const { token, prefix } = newToken();
    const id = await ctx.runMutation(internal.keys.insert, {
      name: b.name,
      prefix,
      hash: await sha256Hex(token),
      permission: b.permission ?? "full_access",
      project: b.project ?? p.project,
      ...(b.domain ? { domain: b.domain.toLowerCase() } : {}),
    });
    return json({ id, token }, 201);
  }),
});
http.route({ path: "/api-keys", method: "GET", handler: route(async (ctx, _r, p) => (need(p), json({ data: await ctx.runQuery(internal.keys.list, {}) }))) });
http.route({
  pathPrefix: "/api-keys/",
  method: "DELETE",
  handler: route(async (ctx, _r, p, url) => {
    need(p);
    const ok = await ctx.runMutation(internal.keys.revoke, { id: tail(url, "/api-keys/")[0] ?? "" });
    if (!ok) throw new ApiError(404, "not_found", "API key not found");
    return json({ deleted: true });
  }),
});

// ------------------------------------------------------------------------------------------------ templates & suppressions

http.route({
  path: "/templates",
  method: "POST",
  handler: route(async (ctx, request, p) => {
    need(p);
    const b = await body<{ name: string; subject: string; html: string; text?: string; layout?: unknown }>(request);
    const id = await ctx.runMutation(email.upsertTemplate, { project: p.project, name: b.name, subject: b.subject, html: b.html, ...(b.text ? { text: b.text } : {}), ...(b.layout ? { layout: b.layout } : {}) });
    return json({ object: "template", id, name: b.name }, 201);
  }),
});
http.route({ path: "/templates", method: "GET", handler: route(async (ctx, _r, p) => (need(p, "sending_access"), json({ data: await ctx.runQuery(email.templates, { project: p.project }) }))) });
http.route({
  pathPrefix: "/templates/",
  method: "DELETE",
  handler: route(async (ctx, _r, p, url) => (need(p), json({ deleted: await ctx.runMutation(email.removeTemplate, { project: p.project, name: tail(url, "/templates/")[0] ?? "" }) }))),
});
http.route({
  path: "/suppressions",
  method: "POST",
  handler: route(async (ctx, request, p) => {
    need(p, "sending_access");
    const b = await body<{ email: string; reason?: string }>(request);
    return json({ id: await ctx.runMutation(email.suppress, { project: p.project, email: b.email, reason: b.reason ?? "manual" }) }, 201);
  }),
});
http.route({
  pathPrefix: "/suppressions/",
  method: "DELETE",
  handler: route(async (ctx, _r, p, url) => (need(p, "sending_access"), json({ deleted: await ctx.runMutation(email.unsuppress, { project: p.project, email: tail(url, "/suppressions/")[0] ?? "" }) }))),
});

// ------------------------------------------------------------------------------------------------ webhooks (full_access)

/** Errors thrown by webhooks:* (an internal mutation) → 404 / 422 with their message. */
const hookError = (e: unknown): never => {
  const m = (e as Error)?.message ?? String(e);
  // Validation first: "mailbox x not found" is a bad field, not a missing webhook.
  if (/^(endpoint|events|at most|mailbox|a personal|.* is a personal|webhook is paused)/.test(m)) throw new ApiError(422, "validation_error", m);
  if (/not found/.test(m)) throw new ApiError(404, "not_found", m);
  throw e;
};
const hookCall = async <T>(f: () => Promise<T>) => {
  try {
    return await f();
  } catch (e) {
    return hookError(e);
  }
};
type HookBody = { endpoint?: string; events?: string[]; project?: string | null; mailboxes?: string[] | null; description?: string | null; enabled?: boolean };
const hookFields = (b: HookBody) => {
  if (b.events !== undefined && (!Array.isArray(b.events) || b.events.some((x) => typeof x !== "string"))) throw new ApiError(422, "validation_error", "events must be an array of event types");
  if (b.mailboxes !== undefined && b.mailboxes !== null && (!Array.isArray(b.mailboxes) || b.mailboxes.some((x) => typeof x !== "string"))) throw new ApiError(422, "validation_error", "mailboxes must be an array of names");
  if (b.enabled !== undefined && typeof b.enabled !== "boolean") throw new ApiError(422, "validation_error", "enabled must be a boolean");
  if (b.project !== undefined && b.project !== null && typeof b.project !== "string") throw new ApiError(422, "validation_error", "project must be a string, or null");
  if (b.description !== undefined && b.description !== null && typeof b.description !== "string") throw new ApiError(422, "validation_error", "description must be a string, or null");
  return {
    ...(b.endpoint !== undefined ? { endpoint: String(b.endpoint) } : {}),
    ...(b.events !== undefined ? { events: b.events } : {}),
    ...(b.project !== undefined ? { project: b.project } : {}),
    ...(b.mailboxes !== undefined ? { mailboxes: b.mailboxes } : {}),
    ...(b.description !== undefined ? { description: b.description } : {}),
    ...(b.enabled !== undefined ? { enabled: b.enabled } : {}),
  };
};

http.route({ path: "/webhooks", method: "GET", handler: route(async (ctx, _r, p) => (need(p), json({ object: "list", data: await ctx.runQuery(internal.webhooks.list, {}) }))) });
http.route({
  path: "/webhooks",
  method: "POST",
  handler: route(async (ctx, request, p) => {
    need(p);
    const b = await body<HookBody>(request);
    const { endpoint, events } = b;
    if (typeof endpoint !== "string") throw new ApiError(422, "missing_required_field", "endpoint is required");
    if (!events) throw new ApiError(422, "missing_required_field", "events is required");
    const secret = newSecret();
    const { enabled: _, ...fields } = hookFields(b);
    // endpoint and events are required here (checked above); the validated fields go last, so they win.
    const id = await hookCall(() => ctx.runMutation(internal.webhooks.create, { endpoint, events, ...fields, secret }));
    return json({ object: "webhook", id, signing_secret: secret }, 201);
  }),
});
http.route({
  pathPrefix: "/webhooks/",
  method: "GET",
  handler: route(async (ctx, _r, p, url) => {
    need(p);
    const [id, sub] = tail(url, "/webhooks/");
    if (sub === "deliveries") return json({ object: "list", data: await hookCall(() => ctx.runQuery(internal.webhooks.deliveries, { id: id ?? "", limit: pageLimit(url, 50) })) });
    if (sub) throw new ApiError(404, "not_found", "Not found");
    return json({ object: "webhook", ...(await hookCall(() => ctx.runQuery(internal.webhooks.get, { id: id ?? "" }))) });
  }),
});
http.route({
  pathPrefix: "/webhooks/",
  method: "PATCH",
  handler: route(async (ctx, request, p, url) => {
    need(p);
    const [id, sub] = tail(url, "/webhooks/");
    if (sub) throw new ApiError(404, "not_found", "Not found");
    const fields = hookFields(await body<HookBody>(request));
    return json({ object: "webhook", ...(await hookCall(() => ctx.runMutation(internal.webhooks.update, { id: id ?? "", ...fields }))) });
  }),
});
http.route({
  pathPrefix: "/webhooks/",
  method: "POST",
  handler: route(async (ctx, _r, p, url) => {
    need(p);
    const [a, b, c] = tail(url, "/webhooks/");
    if (a === "deliveries" && b && c === "retry") return json({ ok: await hookCall(() => ctx.runMutation(internal.webhooks.redeliver, { id: b })) });
    if (b === "rotate") {
      const secret = newSecret();
      await hookCall(() => ctx.runMutation(internal.webhooks.update, { id: a ?? "", secret }));
      return json({ object: "webhook", id: a, signing_secret: secret });
    }
    if (b === "test") return json({ object: "delivery", id: await hookCall(() => ctx.runMutation(internal.webhooks.test, { id: a ?? "" })) }, 201);
    throw new ApiError(404, "not_found", "Not found");
  }),
});
http.route({
  pathPrefix: "/webhooks/",
  method: "DELETE",
  handler: route(async (ctx, _r, p, url) => {
    need(p);
    const [id, sub] = tail(url, "/webhooks/");
    if (sub) throw new ApiError(404, "not_found", "Not found");
    await hookCall(() => ctx.runMutation(internal.webhooks.remove, { id: id ?? "" }));
    return json({ object: "webhook", id, deleted: true });
  }),
});

// ------------------------------------------------------------------------------------------------ inbox (dashboard, scripts)

http.route({
  path: "/inbox/mailboxes",
  method: "GET",
  handler: route(async (ctx, _r, p) => {
    need(p, "inbox");
    const personal = await personalMailboxes(ctx);
    // The ephemeral inboxes have their own routes.
    const boxes = (await ctx.runQuery(email.mailboxes, {})).filter((b) => !isEphemeralOwner(personal[b.name]));
    // A personal mailbox is listed (with its owner) but its counts are its owner's business. The others' counts match
    // GET /inbox/threads: `threads` and `unread` (messages) without the snoozed threads, `snoozed` those apart.
    const shared = boxes.map((b) => b.name).filter((n) => !Object.hasOwn(personal, n));
    const counts = await ctx.runQuery(internal.inbox.mailboxCounts, { mailboxes: shared });
    const quiet = new Set(await ctx.runQuery(internal.quiet.names, {}));
    return json({
      data: boxes.map((b) => ({
        name: b.name,
        address: b.address,
        display_name: b.displayName ?? null,
        owner: personal[b.name] ?? null,
        catch_all: !!b.catchAll,
        quiet: quiet.has(b.name),
        retention: b.retention ? { closed_days: b.retention.closedDays ?? null, spam_days: b.retention.spamDays ?? null } : null,
        ...(counts[b.name] ?? {}),
      })),
    });
  }),
});
/**
 * `retention` of POST /inbox/mailboxes: `{ closed_days?, spam_days? }` (whole days; a missing or null kind is kept
 * forever), null clears the policy, absent keeps it. The component validates the numbers.
 */
function retentionArg(r: unknown): { closedDays?: number; spamDays?: number } | null | undefined {
  if (r === undefined || r === null) return r;
  if (typeof r !== "object" || Array.isArray(r)) throw new ApiError(422, "validation_error", "retention must be { closed_days?, spam_days? } or null");
  const { closed_days, spam_days, ...rest } = r as Record<string, unknown>;
  if (Object.keys(rest).length) throw new ApiError(422, "validation_error", `retention: unknown field ${Object.keys(rest)[0]}`);
  const out: { closedDays?: number; spamDays?: number } = {};
  for (const [k, v, to] of [["closed_days", closed_days, "closedDays"], ["spam_days", spam_days, "spamDays"]] as const) {
    if (v === undefined || v === null) continue;
    if (typeof v !== "number") throw new ApiError(422, "validation_error", `retention.${k} must be a number of days`);
    out[to] = v;
  }
  return out.closedDays === undefined && out.spamDays === undefined ? null : out;
}

http.route({
  path: "/inbox/mailboxes",
  method: "POST",
  handler: route(async (ctx, request, p) => {
    need(p);
    const b = await body<{ name: string; address: string; display_name?: string | null; auto_reply?: { subject: string; text: string; html?: string } | null; owner?: string | null; catch_all?: boolean | null; retention?: { closed_days?: number | null; spam_days?: number | null } | null; quiet?: boolean }>(request);
    if (b.catch_all !== undefined && b.catch_all !== null && typeof b.catch_all !== "boolean") throw new ApiError(422, "validation_error", "catch_all must be a boolean");
    // The shape kept for ephemeral inboxes: one is changed by no other route, and mail to any other such address is refused.
    if (isEphemeralAddress(String(b.address)) || isEphemeralAddress(`${b.name}@`)) throw new ApiError(422, "validation_error", "tmp-… addresses belong to ephemeral inboxes (POST /ephemeral-inboxes)");
    if (b.quiet !== undefined && typeof b.quiet !== "boolean") throw new ApiError(422, "validation_error", "quiet must be a boolean");
    const retention = retentionArg(b.retention);
    if (b.owner !== undefined && b.owner !== null && (typeof b.owner !== "string" || !b.owner)) throw new ApiError(422, "validation_error", "owner must be a user id, or null to make the mailbox shared");
    // Absent fields keep their stored value; null (or "" for display_name) clears them.
    // `quiet`: no pushes and no unread badge (test mailboxes); absent: as it was.
    // `owner`: personal to that user (only they see it); null: shared again; absent: as it was.
    const id = await ctx.runMutation(internal.admin.writeMailbox, { actor: `key:${p.keyId ?? "admin"}`, ...(b.owner !== undefined ? { owner: b.owner } : {}), ...(b.quiet !== undefined ? { quiet: b.quiet } : {}), mailbox: { name: b.name, address: b.address, ...(b.display_name !== undefined ? { displayName: b.display_name || null } : {}), ...(b.auto_reply !== undefined ? { autoReply: b.auto_reply } : {}), ...(b.catch_all !== undefined ? { catchAll: b.catch_all } : {}), ...(retention !== undefined ? { retention } : {}) } });
    return json({ id }, 201);
  }),
});
http.route({
  path: "/inbox/threads",
  method: "GET",
  handler: route(async (ctx, _r, p, url) => {
    need(p, "inbox");
    const mailbox = url.searchParams.get("mailbox");
    if (!mailbox) throw new ApiError(422, "missing_required_field", "mailbox is required");
    notPersonal(await personalMailboxes(ctx), mailbox);
    const status = url.searchParams.get("status");
    // Snoozed threads are out of the default list (Ember 0.7); `snoozed=true` lists only them, soonest to wake first.
    const snoozed = url.searchParams.get("snoozed");
    if (snoozed !== null && snoozed !== "true" && snoozed !== "false") throw new ApiError(422, "validation_error", "snoozed must be true or false");
    const unread = url.searchParams.get("unread");
    if (unread !== null && unread !== "true" && unread !== "false") throw new ApiError(422, "validation_error", "unread must be true or false");
    const assignee = url.searchParams.get("assignee");
    const tag = url.searchParams.get("tag");
    const r = await ctx.runQuery(email.threads, {
      mailbox,
      ...(unread !== null ? { unread: unread === "true" } : {}),
      ...(assignee !== null ? { assignee: assignee || null } : {}),
      ...(tag ? { tag } : {}),
      ...(status ? { status } : {}),
      ...(snoozed === "true" ? { snoozed: true } : {}),
      paginationOpts: { numItems: pageLimit(url, 30), cursor: url.searchParams.get("cursor") },
    });
    return json(r);
  }),
});
// The mailbox's Sent view: conversations it wrote in, newest send first; `next` goes on as `before`.
http.route({
  path: "/inbox/sent",
  method: "GET",
  handler: route(async (ctx, _r, p, url) => {
    need(p, "inbox");
    const mailbox = url.searchParams.get("mailbox");
    if (!mailbox) throw new ApiError(422, "missing_required_field", "mailbox is required");
    notPersonal(await personalMailboxes(ctx), mailbox);
    const before = url.searchParams.get("before");
    return json(await ctx.runQuery(email.sent, { mailbox, limit: pageLimit(url, 30), ...(before ? { before } : {}) }));
  }),
});
http.route({
  pathPrefix: "/inbox/threads/",
  method: "GET",
  handler: route(async (ctx, _r, p, url) => {
    need(p, "inbox");
    const t = await ctx.runQuery(email.thread, { threadId: toThreadId(tail(url, "/inbox/threads/")[0] ?? "") });
    if (!t) throw new ApiError(404, "not_found", "Thread not found");
    notPersonal(await personalMailboxes(ctx), t.thread.mailbox);
    return json(t);
  }),
});
http.route({
  pathPrefix: "/inbox/threads/",
  method: "POST",
  handler: route(async (ctx, request, p, url) => {
    need(p, "inbox");
    const [id, action] = tail(url, "/inbox/threads/");
    if (!id) throw new ApiError(404, "not_found", "Thread not found");
    const b = await body<{ text?: string; status?: string; author?: string }>(request);
    const t = await ctx.runQuery(email.thread, { threadId: toThreadId(id ?? "") });
    if (!t) throw new ApiError(404, "not_found", "Thread not found");
    notPersonal(await personalMailboxes(ctx), t.thread.mailbox);
    if (action === "reply") return json(await ctx.runMutation(email.reply, { threadId: toThreadId(id ?? ""), text: b.text ?? "", ...(b.author ? { author: b.author } : {}) }), 201);
    if (action === "status") {
      const status = b.status;
      if (!isThreadStatus(status)) throw new ApiError(422, "validation_error", `status must be one of ${THREAD_STATUSES.join(", ")}`);
      return json({ status: await ctx.runMutation(internal.inbox.keyStatus, { threadId: id, status, author: `key:${p.keyId ?? "admin"}` }) });
    }
    if (action === "read") return json({ ok: await ctx.runMutation(email.markRead, { threadId: toThreadId(id ?? "") }) });
    throw new ApiError(404, "not_found", "Not found");
  }),
});
http.route({
  pathPrefix: "/inbox/threads/",
  method: "DELETE",
  handler: route(async (ctx, _r, p, url) => {
    need(p);
    const [id, sub] = tail(url, "/inbox/threads/");
    if (!id || sub) throw new ApiError(404, "not_found", "Not found");
    const t = await ctx.runQuery(email.thread, { threadId: toThreadId(id ?? "") });
    if (!t) throw new ApiError(404, "not_found", "Thread not found");
    notPersonal(await personalMailboxes(ctx), t.thread.mailbox);
    return json({ object: "thread", id, ...(await ctx.runMutation(internal.inbox.keyDelete, { threadId: id, actor: `key:${p.keyId ?? "admin"}` })) });
  }),
});
http.route({
  path: "/inbox/search",
  method: "GET",
  handler: route(async (ctx, _r, p, url) => {
    need(p, "inbox");
    const mailbox = url.searchParams.get("mailbox");
    if (mailbox) notPersonal(await personalMailboxes(ctx), mailbox);
    const query = url.searchParams.get("q") ?? "";
    return json({ data: mailbox ? await ctx.runQuery(email.search, { query, mailbox }) : await ctx.runQuery(internal.inbox.searchShared, { query }) });
  }),
});
// Sender rules (block, spam, allow) on an address or a domain, per mailbox; with no `mailbox`, for every mailbox
// (full_access keys: such a rule also screens the personal mailboxes' mail, whose rules no key reads).
const SENDER_ACTIONS = new Set(["reject", "spam", "allow"]);
const isSenderAction = (x: string): x is "reject" | "spam" | "allow" => SENDER_ACTIONS.has(x);
/** A sender rule as the email component returns it. */
type SenderRule = FunctionReturnType<typeof internal.inbox.keySetRule>;
const ruleJson = (r: SenderRule) => ({
  object: "sender_rule",
  id: r._id,
  mailbox: r.mailbox,
  pattern: r.pattern,
  kind: r.kind,
  action: r.action,
  note: r.note ?? null,
  hits: r.hits,
  last_hit_at: r.lastHitAt ? iso(r.lastHitAt) : null,
  created_at: iso(r.createdAt),
  updated_at: iso(r.updatedAt),
});
async function ruleScope(ctx: ActionCtx, p: Principal, mailbox: unknown): Promise<string | null> {
  if (mailbox === undefined || mailbox === null || mailbox === "") {
    need(p);
    return null;
  }
  if (typeof mailbox !== "string") throw new ApiError(422, "validation_error", "mailbox must be a mailbox name");
  need(p, "inbox");
  notPersonal(await personalMailboxes(ctx), mailbox);
  return mailbox;
}
http.route({
  path: "/inbox/sender-rules",
  method: "GET",
  handler: route(async (ctx, _r, p, url) => {
    const mailbox = await ruleScope(ctx, p, url.searchParams.get("mailbox"));
    const action = url.searchParams.get("action");
    if (action !== null && !isSenderAction(action)) throw new ApiError(422, "validation_error", "action must be reject, spam or allow");
    const r = await ctx.runQuery(email.senderRules, { mailbox, ...(action ? { action } : {}), paginationOpts: { numItems: pageLimit(url, 100), cursor: url.searchParams.get("cursor") } });
    return json({ object: "list", data: r.page.map(ruleJson), has_more: !r.isDone, ...(r.isDone ? {} : { cursor: r.continueCursor }) });
  }),
});
http.route({
  path: "/inbox/sender-rules",
  method: "POST",
  handler: route(async (ctx, request, p) => {
    const b = await body<{ pattern?: string; action?: string; mailbox?: string | null; note?: string | null }>(request);
    const mailbox = await ruleScope(ctx, p, b.mailbox);
    if (typeof b.pattern !== "string" || !b.pattern) throw new ApiError(422, "missing_required_field", "pattern is required (an address or a domain)");
    if (typeof b.action !== "string" || !isSenderAction(b.action)) throw new ApiError(422, "validation_error", "action must be reject, spam or allow");
    if (b.note !== undefined && b.note !== null && typeof b.note !== "string") throw new ApiError(422, "validation_error", "note must be a string");
    const r = await ctx.runMutation(internal.inbox.keySetRule, { mailbox, pattern: b.pattern, action: b.action, ...(b.note !== undefined ? { note: b.note } : {}), author: `key:${p.keyId ?? "admin"}` });
    return json(ruleJson(r), 201);
  }),
});
http.route({
  path: "/inbox/sender-rules",
  method: "DELETE",
  handler: route(async (ctx, _r, p, url) => {
    const mailbox = await ruleScope(ctx, p, url.searchParams.get("mailbox"));
    const pattern = url.searchParams.get("pattern");
    if (!pattern) throw new ApiError(422, "missing_required_field", "pattern is required");
    const deleted = (await ctx.runMutation(internal.inbox.keyRemoveRule, { mailbox, pattern, actor: `key:${p.keyId ?? "admin"}` })) as boolean;
    return json({ object: "sender_rule", pattern, mailbox, deleted });
  }),
});

// ------------------------------------------------------------------------------------------------ ephemeral inboxes

type InboxView = NonNullable<FunctionReturnType<typeof internal.ephemeral.get>>;
const inboxJson = (b: InboxView) => ({
  object: "ephemeral_inbox",
  id: b.id,
  address: b.address,
  label: b.label,
  created_at: iso(b.createdAt),
  expires_at: iso(b.expiresAt),
  messages: b.messages,
  max_messages: MAX_MESSAGES,
});

/** Who calls about an inbox: its own token, or an API key that may have ephemeral inboxes. */
async function inboxCaller(ctx: ActionCtx, request: Request): Promise<{ who: { hash: string } | { key: string }; full: boolean }> {
  const token = /^bearer\s+(\S+)\s*$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  if (token?.startsWith(INBOX_TOKEN_PREFIX)) return { who: { hash: await sha256Hex(token) }, full: false };
  const p = await principal(ctx, request);
  need(p, "ephemeral");
  return { who: { key: createdBy(p) }, full: p.permission === "full_access" };
}
/** The same answer whether it expired, was deleted, never existed or is someone else's. */
const noInbox = () => new ApiError(404, "not_found", "Ephemeral inbox not found: it expired, was deleted, or is not yours");

type InboxEntry = { id: string; at: number; from: string; subject: string; spam: boolean };
const entryJson = (m: InboxEntry) => ({ object: "inbound_message", id: m.id, from: m.from, subject: m.subject, received_at: iso(m.at), spam: m.spam });

async function inboxMessage(ctx: ActionCtx, id: string, who: { hash: string } | { key: string }, message: string) {
  const r = await ctx.runQuery(internal.ephemeral.message, { id, who, message });
  if (!r) throw new ApiError(404, "not_found", "Message not found");
  const m = r.message;
  const body = { subject: m.subject, text: m.text, ...(m.html ? { html: m.html } : {}) };
  return {
    object: "inbound_message",
    id: m._id,
    from: m.from,
    to: m.to.map((a) => a.email),
    cc: m.cc.map((a) => a.email),
    subject: m.subject,
    received_at: iso(m.at),
    /** Filed as spam by the service's filter: it arrived all the same. */
    spam: r.spam,
    spam_reason: m.spam ? { reason: m.spam.reason, category: m.spam.category ?? null, score: m.spam.score ?? null, signals: m.spam.signals ?? [] } : null,
    auth: m.auth ?? null,
    text: m.text,
    html: m.html ?? null,
    truncated: !!m.truncated,
    attachments: m.attachments.map((a) => ({ filename: a.filename, content_type: a.contentType, size: a.size ?? null })),
    /** Found in the text and the HTML, to save the reader a step: guesses, never more trustworthy than the message. */
    links: findLinks(body),
    codes: findCodes(body),
  };
}

const optional = (url: URL, k: string) => url.searchParams.get(k) || undefined;
const inboxFilter = (url: URL) => {
  const [after, from, subject] = [optional(url, "after"), optional(url, "from"), optional(url, "subject")];
  return { ...(after ? { after } : {}), ...(from ? { from } : {}), ...(subject ? { subject } : {}) };
};
async function inboxMessages(ctx: ActionCtx, args: FunctionArgs<typeof internal.ephemeral.messages>): Promise<InboxEntry[]> {
  const r = await ctx.runQuery(internal.ephemeral.messages, args);
  if (!r) throw noInbox();
  if ("unknownAfter" in r) throw new ApiError(422, "validation_error", "after must be the id of a message of this inbox");
  return r.messages;
}

async function createInbox(ctx: ActionCtx, p: Principal, b: { ttl_minutes?: unknown; domain?: unknown; label?: unknown }) {
  const ttl = b.ttl_minutes ?? TTL_MINUTES.default;
  if (typeof ttl !== "number" || !Number.isInteger(ttl) || ttl < TTL_MINUTES.min || ttl > TTL_MINUTES.max) throw new ApiError(422, "validation_error", `ttl_minutes must be a whole number from ${TTL_MINUTES.min} to ${TTL_MINUTES.max}`);
  if (b.domain !== undefined && (typeof b.domain !== "string" || !b.domain)) throw new ApiError(422, "validation_error", "domain must be a domain name");
  if (b.label !== undefined && (typeof b.label !== "string" || b.label.length > 100)) throw new ApiError(422, "validation_error", "label must be a string of at most 100 characters");
  const token = newToken().token.replace(/^em_/, INBOX_TOKEN_PREFIX);
  const r = await ctx.runMutation(internal.ephemeral.create, {
    name: newLocalPart(),
    hash: await sha256Hex(token),
    createdBy: createdBy(p),
    ttlMs: ttl * 60_000,
    domains: domainList(ctx.env.EPHEMERAL_DOMAINS),
    ...(b.domain ? { domain: b.domain.toLowerCase() } : {}),
    ...(b.label ? { label: b.label } : {}),
  });
  // Revoked while the request was coming in.
  if (!r.ok && r.error === "key") throw new ApiError(401, "invalid_api_key", r.message);
  if (!r.ok) throw r.error === "limit" ? new ApiError(429, "ephemeral_inbox_limit", r.message) : new ApiError(422, "validation_error", r.message);
  return { ...inboxJson(r.inbox), token };
}

const createdBy = (p: Principal) => p.keyId ?? "admin";
const inboxesOf = async (ctx: ActionCtx, p: Principal) => (await ctx.runQuery(internal.ephemeral.list, { key: p.permission === "full_access" ? null : createdBy(p) })).map(inboxJson);

/** The first message that matches, as soon as there is one; null after `seconds`, or once `signal` says the caller left. */
async function waitForMessage(ctx: ActionCtx, args: FunctionArgs<typeof internal.ephemeral.messages>, seconds: number, signal?: AbortSignal | null) {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    // Each check asks again whether the caller may read it: an inbox that expires meanwhile ends the wait (404).
    const first = (await inboxMessages(ctx, args))[0];
    if (first) return inboxMessage(ctx, args.id, args.who, first.id);
    const left = end - Date.now();
    if (left <= 0 || signal?.aborted) return null;
    await new Promise((r) => setTimeout(r, Math.min(1000, left)));
  }
}

http.route({
  path: "/ephemeral-inboxes",
  method: "POST",
  handler: route(async (ctx, request, p) => (need(p, "ephemeral"), json(await createInbox(ctx, p, await body(request)), 201))),
});
http.route({
  path: "/ephemeral-inboxes",
  method: "GET",
  handler: route(async (ctx, _r, p) => (need(p, "ephemeral"), json({ object: "list", data: await inboxesOf(ctx, p) }))),
});
http.route({
  pathPrefix: "/ephemeral-inboxes/",
  method: "GET",
  handler: openRoute(async (ctx, request, url) => {
    const { who } = await inboxCaller(ctx, request);
    const [id = "", sub, message, extra] = tail(url, "/ephemeral-inboxes/");
    if (sub === undefined) {
      const box = await ctx.runQuery(internal.ephemeral.get, { id, who });
      if (!box) throw noInbox();
      return json(inboxJson(box));
    }
    if (sub === "messages" && extra === undefined) {
      if (message) return json(await inboxMessage(ctx, id, who, message));
      return json({ object: "list", data: (await inboxMessages(ctx, { id, who, ...inboxFilter(url) })).map(entryJson) });
    }
    if (sub === "wait" && message === undefined) {
      const raw = url.searchParams.get("timeout");
      const seconds = raw === null || raw === "" ? 25 : Number(raw);
      if (!Number.isFinite(seconds) || seconds < 0 || seconds > MAX_WAIT_S) throw new ApiError(422, "validation_error", `timeout must be a number of seconds from 0 to ${MAX_WAIT_S}`);
      return json({ object: "wait", message: await waitForMessage(ctx, { id, who, ...inboxFilter(url) }, seconds, request.signal) });
    }
    throw new ApiError(404, "not_found", "Not found");
  }),
});
http.route({
  pathPrefix: "/ephemeral-inboxes/",
  method: "DELETE",
  handler: openRoute(async (ctx, request, url) => {
    const { who, full } = await inboxCaller(ctx, request);
    const [id = "", sub] = tail(url, "/ephemeral-inboxes/");
    if (sub) throw new ApiError(404, "not_found", "Not found");
    if (!(await ctx.runMutation(internal.ephemeral.remove, { id, who: full ? null : who }))) throw noInbox();
    return json({ object: "ephemeral_inbox", id, deleted: true });
  }),
});

// The same inboxes as MCP tools for an AI agent (src/mcp.ts, src/mcp-tools.ts): Streamable HTTP, no session, an
// `ephemeral` key as the bearer. It only ever acts on the inboxes that key made, whatever else the key may do.
const mcpHeaders = { "www-authenticate": "Bearer", "cache-control": "no-store" };
http.route({
  path: "/mcp",
  method: "POST",
  handler: openRoute(async (ctx, request) => {
    // Only browsers send one, and a page has no business here (DNS rebinding included, which makes it look same-origin).
    if (request.headers.get("origin") !== null) throw new ApiError(403, "invalid_origin", "Origin not allowed");
    let p: Principal;
    try {
      p = await principal(ctx, request);
      need(p, "ephemeral");
    } catch (e) {
      const r = await refusal(ctx, request, e);
      return new Response(r.body, { status: r.status, headers: { ...Object.fromEntries(r.headers), ...mcpHeaders } });
    }
    const who = { key: createdBy(p) };
    const server = mailServer({
      create: (o) => createInbox(ctx, p, o),
      list: async () => (await ctx.runQuery(internal.ephemeral.list, who)).map(inboxJson),
      messages: async (id, after) => (await inboxMessages(ctx, { id, who, ...(after ? { after } : {}) })).map(entryJson),
      message: (id, message) => inboxMessage(ctx, id, who, message),
      wait: (o, seconds) => waitForMessage(ctx, { ...o, who }, seconds, request.signal),
      remove: async (id) => {
        if (!(await ctx.runMutation(internal.ephemeral.remove, { id, who }))) throw noInbox();
      },
      allow: () => ctx.runMutation(internal.ephemeral.allowCall, who),
      explain: ownWords,
    });
    const text = await readLimitedText(request, MAX_HTTP_BODY_BYTES);
    if (text === null) throw new ApiError(413, "payload_too_large", "The body is larger than 1 MiB");
    const r = await answer(server, request.headers, text);
    return r.body === undefined ? new Response(null, { status: r.status }) : json(r.body, r.status, { "cache-control": "no-store" });
  }),
});
// No stream to open and no session to end: older clients ask, and take 405 for "not offered".
for (const method of ["GET", "DELETE"] as const) http.route({ path: "/mcp", method, handler: httpAction(async () => json({ statusCode: 405, name: "method_not_allowed", message: "Use POST" }, 405, { allow: "POST" })) });

// Members, and who signed in asking for access (their email and name), for full-access keys and the admin token.
http.route({
  path: "/inbox/members",
  method: "GET",
  handler: route(async (ctx, _r, p) => (need(p), json(await ctx.runQuery(internal.admin.listMembers, {})))),
});
http.route({
  path: "/inbox/members",
  method: "POST",
  handler: route(async (ctx, request, p) => {
    need(p);
    const b = await body<{ user_id?: string; name?: string | null; mailboxes?: string[]; admin?: boolean; personal_address?: string }>(request);
    if (typeof b.user_id !== "string" || !b.user_id) throw new ApiError(422, "missing_required_field", "user_id is required");
    if (b.mailboxes !== undefined && (!Array.isArray(b.mailboxes) || b.mailboxes.some((m) => typeof m !== "string"))) throw new ApiError(422, "validation_error", "mailboxes must be an array of names");
    if (b.admin !== undefined && typeof b.admin !== "boolean") throw new ApiError(422, "validation_error", "admin must be a boolean");
    if (b.personal_address !== undefined && typeof b.personal_address !== "string") throw new ApiError(422, "validation_error", "personal_address must be an email address");
    // Patch: only the fields sent change (admin: false revokes; name: null clears). `personal_address`: their own
    // mailbox too, created personal (refused if they have one, or the address is taken or not on a receiving domain).
    return json({ id: await ctx.runMutation(internal.admin.upsertMember, { userId: b.user_id, ...(b.mailboxes !== undefined ? { mailboxes: b.mailboxes } : {}), ...(b.name !== undefined ? { name: b.name || null } : {}), ...(b.admin !== undefined ? { admin: b.admin } : {}), ...(b.personal_address !== undefined ? { personalAddress: b.personal_address } : {}) }) }, 201);
  }),
});

export default http;
