import { v } from "@freecorps/ember-server";
import { Audit } from "@freecorps/ember-audit";
import { internal } from "./_generated/api";
import { components, internalMutation, internalQuery } from "./_generated/server";

/**
 * Grants a user (identity subject) access to mailboxes (HTTP: POST /inbox/members, full_access keys). Patch
 * semantics: a field that is absent keeps its stored value (a new member starts with no mailboxes, not admin);
 * `name: null` clears the name.
 */
export const upsertMember = internalMutation({
  args: { userId: v.string(), name: v.optional(v.union(v.null(), v.string())), mailboxes: v.optional(v.array(v.string())), admin: v.optional(v.boolean()) },
  handler: (ctx, a) => {
    const prev = ctx.db.query("members").withIndex("by_user", (q) => q.eq("userId", a.userId)).first();
    if (prev) {
      ctx.db.patch(prev._id, {
        ...(a.name !== undefined ? { name: a.name ?? undefined } : {}),
        ...(a.mailboxes !== undefined ? { mailboxes: a.mailboxes } : {}),
        ...(a.admin !== undefined ? { admin: a.admin } : {}),
      });
      return prev._id;
    }
    // Granted: no longer waiting for access.
    const asked = ctx.db.query("accessRequests").withIndex("by_user", (q) => q.eq("userId", a.userId)).first();
    if (asked) ctx.db.delete(asked._id);
    // Absent `name`: the one they signed in with, from their request.
    const name = a.name !== undefined ? a.name : (asked?.name ?? null);
    return ctx.db.insert("members", { userId: a.userId, mailboxes: a.mailboxes ?? [], ...(name ? { name } : {}), ...(a.admin !== undefined ? { admin: a.admin } : {}) });
  },
});

/** Members (with their personal mailbox, if any) and the people waiting for access, newest first (GET /inbox/members). */
export const listMembers = internalQuery({
  args: {},
  handler: (ctx) => {
    const own = new Map<string, string>();
    for (const p of ctx.db.query("personal").collect()) own.set(p.userId, p.mailbox);
    const members = ctx.db
      .query("members")
      .collect()
      .map((m) => ({ user_id: m.userId, name: m.name ?? null, mailboxes: m.mailboxes, admin: !!m.admin, personal_mailbox: own.get(m.userId) ?? null }));
    const requests = ctx.db
      .query("accessRequests")
      .collect()
      .sort((a, b) => b.at - a.at)
      .map((r) => ({ user_id: r.userId, email: r.email ?? null, name: r.name ?? null, requested_at: new Date(r.at).toISOString() }));
    return { data: members, requests };
  },
});


/** The console and HTTP API share a write transaction for the mailbox, its optional owner and the audit entry. */
export const writeMailbox = internalMutation({
  args: {
    name: v.string(), address: v.string(), actor: v.string(),
    owner: v.optional(v.union(v.string(), v.null())),
    displayName: v.optional(v.union(v.string(), v.null())),
    autoReply: v.optional(v.union(v.object({ subject: v.string(), text: v.string(), html: v.optional(v.string()) }), v.null())),
    retention: v.optional(v.union(v.object({ closedDays: v.optional(v.number()), spamDays: v.optional(v.number()) }), v.null())),
    catchAll: v.optional(v.union(v.boolean(), v.null())),
  },
  handler: (ctx, { owner, actor, ...box }): string => {
    const id = ctx.runMutation(components.email.lib.upsertMailbox, box);
    if (owner !== undefined) ctx.runMutation(internal.access.setOwner, { mailbox: box.name, userId: owner });
    new Audit(components.audit).log(ctx, { action: "mailbox.save", actor, target: id });
    return id;
  },
});
