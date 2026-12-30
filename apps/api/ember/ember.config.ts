// The mail service = the email component + push (the mobile inbox gets a push per new message) + the audit log of
// who changed access, keys, domains and webhooks (ember/triggers.ts).
//
// Push: Expo tokens go through Expo; native APNs/FCM tokens go straight from the Worker, sealed end to end to the
// device's key (`encryption: "required"`): subject and sender never reach Apple or Google in clear, only the fallback
// text. Secrets: APNS_KEY, APNS_KEY_ID, APNS_TEAM_ID, FCM_SERVICE_ACCOUNT; APNS_TOPIC (the bundle id) is a plain var.
import { createFunctionHandle, defineApp, v } from "@freecorps/ember-server";
import { email } from "@freecorps/ember-email";
import { pushComponent } from "@freecorps/ember-push";
import { audit } from "@freecorps/ember-audit";
import { rateLimit } from "@freecorps/ember-rate-limit";
import { internal } from "./_generated/api";

// Declared env (Ember 0.10): `ember deploy` stops when a required one is neither a Worker secret nor a var in ember.json
// (`--allow-missing-env` to go ahead anyway, e.g. the dev environment, which has no push keys), and `ember dev` warns
// when `.dev.vars` lacks one. Optional ones are only typed in `ctx.env`.
export default defineApp({
  env: {
    // Push (read by the push component at send time): without them every APNs/FCM device is skipped.
    APNS_KEY: v.string(),
    APNS_KEY_ID: v.string(),
    APNS_TEAM_ID: v.string(),
    APNS_TOPIC: v.string(),
    FCM_SERVICE_ACCOUNT: v.string(),
    // Domain onboarding from the console (ember/console.ts); without them `bun run domains add` does it from a laptop.
    CLOUDFLARE_API_TOKEN: v.optional(v.string()),
    CLOUDFLARE_ACCOUNT_ID: v.optional(v.string()),
    // The spam filter's switches (ember/spam.ts): "off" turns it off / keeps it local.
    SPAM_FILTER: v.optional(v.string()),
    SPAM_LOOKUPS: v.optional(v.string()),
    // Domains that may hold ephemeral inboxes, comma-separated, the default first (ember/ephemeral.ts). Every address of
    // theirs must reach this Worker (the zone's catch-all).
    EPHEMERAL_DOMAINS: v.optional(v.string()),
  },
  // New tables in the format Ember 0.12 reads: production can still go back to it. To drop once 0.13 has proved itself.
  storage: { compactFormat: 3 },
})
  .use(email, {
    config: {
      // Per sending project (API key tenant). Mailbox replies use the project "mailbox:<name>".
      rateLimit: { rate: 600, period: 60_000, capacity: 600 },
      // onRoute: an ephemeral inbox that is gone or full refuses its mail (ember/ephemeral.ts); onScreen: the spam and
      // phishing filter, before a message is stored (ember/spam.ts); onInbound: push and webhooks; onEvent: delivery
      // events → webhooks (ember/webhooks.ts).
      hooks: { onRoute: createFunctionHandle(internal.ephemeral.route), onScreen: createFunctionHandle(internal.spam.screen), onInbound: createFunctionHandle(internal.support.onInbound), onEvent: createFunctionHandle(internal.support.onEvent) },
    },
  })
  .use(pushComponent, {
    config: {
      encryption: "required",
      fallback: { title: "Novo email", body: "Abra o Ember Mail para ler." },
    },
  })
  // Audit rows are kept 90 days in the shard, then archived to the files bucket (R2) by the component's daily cron.
  .use(audit, { config: { retainDays: 90 } })
  // The MCP server's calls per key (ember/ephemeral.ts).
  .use(rateLimit);
