// Quiet mailboxes: test mailboxes (`bun run ops e2e`, a mailbox made for a test) whose mail pushes to no one and adds
// nothing to the unread badges. The mail is stored, listed and sent to webhooks as usual.
//
// Only a full_access key marks one (`POST /inbox/mailboxes { quiet }`). Nothing in a message (its sender, subject or
// headers) makes it quiet: whoever writes to a mailbox must not be able to hide their mail from the team. A domain's
// catch-all is never quiet: it takes mail for addresses nobody listed, real mail included.
import { v } from "@freecorps/ember-server";
import { components, internalMutation, internalQuery, type QueryCtx } from "./_generated/server";

const email = components.email.lib;

/** The names of the quiet mailboxes. */
export function quietNames(ctx: Pick<QueryCtx, "db" | "runQuery">): Set<string> {
  const ids = new Set(ctx.db.query("quietMailboxes").collect().map((r) => r.mailboxId));
  if (!ids.size) return new Set();
  return new Set(ctx.runQuery(email.mailboxes, {}).filter((b) => ids.has(b._id) && !b.catchAll).map((b) => b.name));
}

/** The quiet mailboxes' names, for the HTTP API. */
export const names = internalQuery({ args: {}, handler: (ctx) => [...quietNames(ctx)] });

/** `upsertMailbox`'s arguments: an absent field keeps its value, null clears it. */
export const mailboxArgs = v.object({
  name: v.string(),
  address: v.string(),
  displayName: v.optional(v.union(v.string(), v.null())),
  autoReply: v.optional(v.union(v.object({ subject: v.string(), text: v.string(), html: v.optional(v.string()) }), v.null())),
  catchAll: v.optional(v.union(v.boolean(), v.null())),
  retention: v.optional(v.union(v.object({ closedDays: v.optional(v.number()), spamDays: v.optional(v.number()) }), v.null())),
});

/**
 * Saves a mailbox (`upsertMailbox`'s arguments) with its quiet mark: true or false sets it, absent keeps it. One
 * transaction, so a refused mark leaves the mailbox as it was. Becoming the catch-all drops the mark for good: a
 * mailbox that stops being the catch-all later still notifies.
 */
export const saveMailbox = internalMutation({
  args: { mailbox: mailboxArgs, quiet: v.optional(v.boolean()) },
  handler: (ctx, a): string => {
    const id = ctx.runMutation(email.upsertMailbox, a.mailbox);
    const box = ctx.runQuery(email.mailboxes, {}).find((b) => b.name === a.mailbox.name);
    if (!box) throw new Error(`mailbox ${a.mailbox.name} not found`);
    if (a.quiet && box.catchAll) throw new Error("quiet must be false for a catch-all mailbox");
    const quiet = box.catchAll ? false : a.quiet;
    const row = ctx.db.query("quietMailboxes").withIndex("by_mailbox_id", (q) => q.eq("mailboxId", box._id)).first();
    if (quiet === true && !row) ctx.db.insert("quietMailboxes", { mailboxId: box._id, mailbox: box.name });
    if (quiet === false && row) ctx.db.delete(row._id);
    return id;
  },
});
