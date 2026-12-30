// Test-only Worker: the mail app on workerd (Miniflare): send_email is simulated, the events queue and R2 are local.
import { emberAuth } from "@freecorps/ember-auth/worker";
import authConfig from "../ember/auth.config.ts";
import { createEmberWorker } from "@freecorps/ember-runtime";
import { anyComponents, mutationGeneric, queryGeneric, v } from "@freecorps/ember-server";
import { app, functions, http, schema, triggers } from "../src/app.ts";
import { train } from "../ember/spam.ts";
import { mentionPushesFor } from "../ember/inbox.ts";
import { pushesFor } from "../ember/support.ts";
import { emit } from "../ember/webhooks.ts";
import { Audit } from "@freecorps/ember-audit";

export { Shard, System } from "@freecorps/ember-runtime";

// Real Better Auth for the session tests. The inbox fixtures below still use synthetic subjects.
export const mailAuth = emberAuth(authConfig, { project: "mail" });
export const Auth = mailAuth.Auth;

export default createEmberWorker({
  schema,
  functions: {
    ...functions,
    // Test-only: a domain as `domains:sync` would leave it (the real one calls the Cloudflare API).
    testing: {
      relabel: mutationGeneric({
        args: {},
        handler: (ctx: any) => {
          const message = { _id: "test-relabel", direction: "inbound", fromEmail: "relabel@example.test", html: "<p>relabelonly</p>" };
          train(ctx, [message], "spam");
          train(ctx, [message], "ham");
          train(ctx, [message], "ham");
          return ctx.db.query("trainingQueue").withIndex("by_message", (q: any) => q.eq("messageId", message._id)).collect().length;
        },
      }),
      learned: queryGeneric({
        args: {},
        handler: (ctx: any) => ctx.db.query("spamTokens").withIndex("by_token", (q: any) => q.eq("token", "relabelonly")).first(),
      }),
      // Test-only: spam → ham → never trained, before the job runs; and what that word and its queue ended with.
      relabelToNull: mutationGeneric({
        args: {},
        handler: (ctx: any) => {
          const message = { _id: "test-forget", direction: "inbound", fromEmail: "forget@example.test", text: "forgetonly" };
          for (const as of ["spam", "ham", null] as const) train(ctx, [message], as);
          return ctx.db.query("trainingQueue").withIndex("by_message", (q: any) => q.eq("messageId", message._id)).collect().length;
        },
      }),
      forgotten: queryGeneric({
        args: {},
        handler: (ctx: any) => ({
          pending: ctx.db.query("trainingQueue").withIndex("by_message", (q: any) => q.eq("messageId", "test-forget")).collect().length,
          word: ctx.db.query("spamTokens").withIndex("by_token", (q: any) => q.eq("token", "forgetonly")).first(),
          sender: ctx.db.query("spamReputation").withIndex("by_key", (q: any) => q.eq("key", "forget@example.test")).first(),
        }),
      }),
      deliveryMarkers: queryGeneric({
        args: { threadId: v.string() },
        handler: (ctx: any, a: { threadId: string }) => ctx.db.query("deliveryMarkers").withIndex("by_thread", (q: any) => q.eq("threadId", a.threadId)).collect().flatMap((r: any) => r.markers),
      }),
      // Test-only: a conversation's markers as if their last event were at `at`, then the daily prune.
      ageDeliveryMarkers: mutationGeneric({
        args: { threadId: v.string(), at: v.number() },
        handler: (ctx: any, { threadId, at }: { threadId: string; at: number }) => {
          for (const r of ctx.db.query("deliveryMarkers").withIndex("by_thread", (q: any) => q.eq("threadId", threadId)).collect()) ctx.db.patch(r._id, { at });
          return ctx.runMutation("inbox:pruneDeliveryMarkers", {});
        },
      }),
      seedDomain: mutationGeneric({
        args: { name: v.string() },
        handler: (ctx: any, { name }: { name: string }) =>
          ctx.runMutation("domains:save", { name, status: "verified", sending: true, receiving: true, records: [], ruleIds: [], notes: [] }),
      }),
      // Test-only: an email row of the component (status, attachments), whatever project sent it.
      email: queryGeneric({ args: { id: v.string() }, handler: (ctx: any, { id }: { id: string }) => ctx.runQuery(anyComponents.email.lib.get, { id }) }),
      // Test-only: the component's removeMailbox (its threads stay).
      removeMailbox: mutationGeneric({ args: { name: v.string() }, handler: (ctx: any, a: { name: string }) => ctx.runMutation(anyComponents.email.lib.removeMailbox, a) }),
      // Test-only, ephemeral inboxes: one with any lifetime; one expired with its job not run; one with `upTo` messages
      // noted; the daily sweep; and what is left of one.
      ephemeral: mutationGeneric({
        args: { ttlMs: v.number() },
        handler: (ctx: any, { ttlMs }: { ttlMs: number }) => {
          const mailbox = `tmp-${Array.from({ length: 16 }, () => "abcdefgh"[Math.floor(ctx.random() * 8)]).join("")}`;
          const r = ctx.runMutation("ephemeral:create", { name: mailbox, hash: mailbox, createdBy: "admin", ttlMs, domains: [] });
          return { id: r.inbox.id, address: r.inbox.address, mailbox };
        },
      }),
      expireInbox: mutationGeneric({ args: { id: v.string() }, handler: (ctx: any, { id }: { id: string }) => (ctx.db.patch(id, { expiresAt: ctx.now - 1 }), null) }),
      fillInbox: mutationGeneric({
        args: { id: v.string(), upTo: v.number(), admitted: v.optional(v.number()), at: v.optional(v.number()) },
        handler: (ctx: any, { id, upTo, admitted, at }: { id: string; upTo: number; admitted?: number; at?: number }) => {
          for (let i = 0; i < upTo; i++) ctx.db.insert("ephemeralMessages", { inbox: id, message: `m${i}`, threadId: "t", at: at ?? ctx.now, from: "x", subject: "x", spam: false });
          ctx.db.patch(id, { admitted: admitted ?? upTo, received: upTo });
          return null;
        },
      }),
      setReceived: mutationGeneric({ args: { id: v.string(), received: v.number() }, handler: (ctx: any, a: { id: string; received: number }) => (ctx.db.patch(a.id, { received: a.received }), null) }),
      expireNow: mutationGeneric({ args: { id: v.string() }, handler: (ctx: any, a: { id: string }) => ctx.runMutation("ephemeral:expire", a) }),
      sweepInboxes: mutationGeneric({ args: {}, handler: (ctx: any) => ctx.runMutation("ephemeral:sweep", {}) }),
      left: queryGeneric({
        args: { id: v.string(), mailbox: v.string(), address: v.optional(v.string()) },
        handler: (ctx: any, a: { id: string; mailbox: string }) => ({
          row: !!ctx.db.get(a.id),
          notes: ctx.db.query("ephemeralMessages").withIndex("by_inbox", (q: any) => q.eq("inbox", a.id)).collect().length,
          admitted: ctx.db.query("ephemeralAdmitted").withIndex("by_key", (q: any) => q.eq("inbox", a.id)).collect().length,
          mailbox: ctx.runQuery(anyComponents.email.lib.mailboxes, {}).some((b: any) => b.name === a.mailbox),
          threads: ctx.runQuery(anyComponents.email.lib.threads, { mailbox: a.mailbox, paginationOpts: { numItems: 100, cursor: null } }).page.length,
        }),
      }),
      // Test-only: who a message to `mailbox` would push to.
      pushesTo: queryGeneric({
        args: { mailbox: v.string() },
        handler: (ctx: any, { mailbox }: { mailbox: string }) => pushesFor(ctx, { threadId: "t", messageId: "m", mailbox, number: 1, from: { email: "a@b.test" }, subject: "s", snippet: "s" }).map((p) => p.userId),
      }),
      // Test-only: a member's drafts as if untouched since `at`, then the daily prune (ember/crons.ts).
      ageDrafts: mutationGeneric({
        args: { userId: v.string(), at: v.number() },
        handler: (ctx: any, { userId, at }: { userId: string; at: number }) => {
          for (const d of ctx.db.query("drafts").withIndex("by_user", (q: any) => q.eq("userId", userId)).collect()) ctx.db.patch(d._id, { updatedAt: at });
          return null;
        },
      }),
      // Test-only: a conversation deleted by the component alone, as its retention purge does, then the daily prune.
      purgeThread: mutationGeneric({
        args: { threadId: v.string() },
        handler: (ctx: any, a: { threadId: string }) => {
          ctx.runMutation(anyComponents.email.lib.deleteThread, a);
          return ctx.runMutation("inbox:pruneBookmarks", {});
        },
      }),
      pruneDrafts: mutationGeneric({ args: {}, handler: (ctx: any) => ctx.runMutation("inbox:pruneDrafts", {}) }),
      // Test-only: how many notificationPrefs rows a member has.
      prefsRows: queryGeneric({
        args: { userId: v.string() },
        handler: (ctx: any, { userId }: { userId: string }) => ctx.db.query("notificationPrefs").withIndex("by_user", (q: any) => q.eq("userId", userId)).collect().length,
      }),
      // Test-only: a member's send ids as if recorded at `at`, then the daily prune.
      ageSendRequests: mutationGeneric({
        args: { userId: v.string(), at: v.number() },
        handler: (ctx: any, { userId, at }: { userId: string; at: number }) => {
          for (const r of ctx.db.query("sendRequests").collect()) if (r.userId === userId) ctx.db.patch(r._id, { at });
          return ctx.runMutation("inbox:pruneSendRequests", {});
        },
      }),
      // Test-only: the pushes `support:onInbound` would send for a message of `threadId` (who, and what each gets).
      mentionPushes: mutationGeneric({
        args: { mailbox: v.string(), text: v.string() },
        handler: (ctx: any, a: { mailbox: string; text: string }) => mentionPushesFor(ctx, a.mailbox, "t", a.text, "heitor"),
      }),
      inboundPushes: mutationGeneric({
        args: { threadId: v.string() },
        handler: (ctx: any, { threadId }: { threadId: string }) => {
          const t = ctx.runQuery(anyComponents.email.lib.thread, { threadId });
          const m = t.messages.findLast((x: any) => x.direction === "inbound");
          return pushesFor(ctx, { threadId, messageId: m._id, mailbox: t.thread.mailbox, number: t.thread.number, from: m.from, subject: t.thread.subject, snippet: t.thread.snippet });
        },
      }),
      // Test-only: emit through the real webhooks queue, recording what it schedules; returns those jobs and the
      // webhook's delivery rows as written.
      emitWebhook: mutationGeneric({
        args: { webhookId: v.string(), type: v.string() },
        handler: (ctx: any, { webhookId, type }: { webhookId: string; type: string }) => {
          const scheduled: Array<{ fn: string; args: any; jobId: string }> = [];
          const scheduler = {
            runAfter: (ms: number, fn: any, args: unknown) => {
              const jobId = ctx.scheduler.runAfter(ms, fn, args);
              scheduled.push({ fn: String(fn), args, jobId });
              return jobId;
            },
            cancel: (id: string) => ctx.scheduler.cancel(id),
          };
          const queued = emit({ ...ctx, db: ctx.db, now: ctx.now, scheduler, runQuery: ctx.runQuery }, type as any, { test: true }, {});
          const id = ctx.db.normalizeId("webhooks", webhookId);
          const rows = ctx.db.query("webhookDeliveries").collect().filter((d: any) => d.webhookId === id);
          return { queued, scheduled, rows };
        },
      }),
      // Test-only: the daily prune of push devices (ember/crons.ts), and a member's devices as the push component has them.
      prunePushDevices: mutationGeneric({ args: {}, handler: (ctx: any) => ctx.runMutation("inbox:prunePushDevices", {}) }),
      pushDevices: queryGeneric({
        args: { userId: v.string() },
        handler: (ctx: any, { userId }: { userId: string }) => ctx.runQuery(anyComponents.push.lib.devices, { userId }).map((d: any) => d.token),
      }),
      // Test-only: the audit log of a table (ember/triggers.ts), newest first.
      audit: queryGeneric({
        args: { table: v.string() },
        handler: (ctx: any, { table }: { table: string }) => new Audit(anyComponents.audit).list(ctx, { table, paginationOpts: { numItems: 100, cursor: null } }).page,
      }),
      member: mutationGeneric({
        args: { userId: v.string() },
        handler: (ctx: any, { userId }: { userId: string }) => ctx.db.query("members").withIndex("by_user", (q: any) => q.eq("userId", userId)).first(),
      }),
    },
  },
  app,
  http,
  triggers,
  auth: {
    // "user:<subject>[|<email>|<name>]" tokens stand in for the auth provider (Ember auth / SSO) in tests.
    verify: (token) => {
      if (!token.startsWith("user:")) return null;
      const [subject, email, name] = token.slice(5).split("|");
      return { subject: subject!, ...(email || name ? { claims: { ...(email ? { email } : {}), ...(name ? { name } : {}) } } : {}) };
    },
  },
  scheduler: { maxAttempts: 3, backoffBaseMs: 20, backoffMaxMs: 100 },
  files: { gcGraceMs: 60_000 },
});
