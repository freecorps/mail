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

/** Marks `mailbox` quiet, or not any more. */
export const set = internalMutation({
  args: { mailbox: v.string(), quiet: v.boolean() },
  handler: (ctx, a) => {
    const box = ctx.runQuery(email.mailboxes, {}).find((b) => b.name === a.mailbox);
    if (!box) throw new Error(`mailbox ${a.mailbox} not found`);
    if (a.quiet && box.catchAll) throw new Error("quiet must be false for a catch-all mailbox");
    const row = ctx.db.query("quietMailboxes").withIndex("by_mailbox_id", (q) => q.eq("mailboxId", box._id)).first();
    if (a.quiet && !row) ctx.db.insert("quietMailboxes", { mailboxId: box._id, mailbox: a.mailbox });
    if (!a.quiet && row) ctx.db.delete(row._id);
    return a.quiet;
  },
});
