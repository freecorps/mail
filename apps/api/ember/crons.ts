// The System Durable Object evaluates these once a minute and runs each due one on its shard.
//
// The email component brings its own crons, which run next to these with no entry here: `lib:sweep` (every 10 min),
// `lib:purge` (retention, daily 04:00 UTC) and, since Ember 0.7, `lib:maintain` (every 10 min: fills `hasUnread` on
// threads from before 0.7 once the new indexes are built, and wakes any snooze whose job never ran). Until that
// backfill ends, threads from before 0.7 are missing from the `unread` view and the unread-thread counts.
import { cronJobs } from "@freecorps/ember-server";
import { internal } from "./_generated/api";

const crons = cronJobs({ shard: "global:main" });

// Webhook deliveries are kept 30 days (ember/webhooks.ts).
crons.daily("webhook-deliveries", { hour: 4, minute: 30 }, internal.webhooks.prune);
// Ephemeral inboxes delete themselves when they expire; this takes any whose job failed (ember/ephemeral.ts).
crons.daily("ephemeral-inboxes", { hour: 4, minute: 30 }, internal.ephemeral.sweep);
// Drafts untouched for 30 days are removed (ember/composer.ts).
crons.daily("drafts", { hour: 4, minute: 45 }, internal.inbox.pruneDrafts);
// Send ids (`requestId`) are remembered 7 days (ember/inbox.ts).
crons.daily("send-requests", { hour: 5, minute: 0 }, internal.inbox.pruneSendRequests);
// Stars and pins of conversations the retention purge deleted (ember/inbox.ts).
crons.daily("bookmarks", { hour: 5, minute: 5 }, internal.inbox.pruneBookmarks);
// Delivery markers with no provider event for 30 days are removed (ember/inbox.ts).
crons.daily("delivery-markers", { hour: 5, minute: 10 }, internal.inbox.pruneDeliveryMarkers);
// Push devices that stopped registering for 60 days are removed (ember/inbox.ts, the push component's pruneStale).
crons.daily("push-devices", { hour: 5, minute: 15 }, internal.inbox.prunePushDevices);

export default crons;
