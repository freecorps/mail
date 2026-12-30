// Triggers every shard's engine runs in the transaction of each write (Ember 0.10). Today only the audit log
// (`@freecorps/ember-audit`, installed in ember/ember.config.ts): who granted access to which mailbox, made or revoked an
// API key, changed a domain or a webhook. One audit row per audited write, in the same transaction: a mutation that
// fails leaves none. `actor` is the signed-in subject, or "system" for the HTTP API (admin token, API keys), jobs and
// crons. Rows older than 90 days move to R2 (gzip NDJSON) on the component's daily cron. Read them on the dashboard's
// "Audit log" screen. Secrets are never recorded: an API key's hash and a webhook's signing secret show as
// "[redacted]" (the change itself is kept, so a rotation shows).
import { components, defineTriggers } from "./_generated/server";
import { auditTriggers } from "@freecorps/ember-audit";

// Not audited: `ephemeralInboxes` and `ephemeralMessages`. Their rows name senders and subjects, and nothing of an inbox
// outlives it.
export default defineTriggers({
  ...auditTriggers(components.audit, {
    tables: {
      members: true,
      personal: true,
      quietMailboxes: true,
      apiKeys: { redact: ["hash"] },
      // Its configuration only: the DNS records and notes `domains:sync` rewrites are not a decision anyone made.
      domains: { fields: ["name", "status", "sending", "receiving", "routingStatus", "zoneId"] },
      // Not the delivery counters, which change on every attempt.
      webhooks: { redact: ["secret"], ignore: ["failures", "lastSuccessAt", "lastFailureAt"] },
    },
  }),
});
