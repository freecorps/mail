import { v } from "@freecorps/ember-server";
import { Audit } from "@freecorps/ember-audit";
import { internal } from "./_generated/api";
import { components, internalMutation, internalQuery, type MutationCtx } from "./_generated/server";
import { createPersonal, planPersonal } from "./access.ts";
import { mailboxArgs } from "./quiet.ts";

/**
 * Grants a user (identity subject) access to mailboxes (HTTP: POST /inbox/members, full_access keys). Patch
 * semantics: a field that is absent keeps its stored value (a new member starts with no mailboxes, not admin);
 * `name: null` clears the name. `personalAddress`: also a new mailbox at that address, personal to them (named after it,
 * shown with their name); refused, with nothing written, when they already own one or the address cannot be theirs.
 */
export const upsertMember = internalMutation({
  args: { userId: v.string(), name: v.optional(v.union(v.null(), v.string())), mailboxes: v.optional(v.array(v.string())), admin: v.optional(v.boolean()), personalAddress: v.optional(v.string()) },
  handler: (ctx, a) => {
    const plan = a.personalAddress !== undefined ? planPersonal(ctx, a.userId, a.personalAddress) : null;
    const id = writeMember(ctx, a);
    if (plan) {
      const name = ctx.db.query("members").withIndex("by_user", (q) => q.eq("userId", a.userId)).first()?.name ?? null;
      createPersonal(ctx, a.userId, plan, name);
    }
    return id;
  },
});

/** The member row (created from their access request, which is then answered, or patched). */
function writeMember(ctx: MutationCtx, a: { userId: string; name?: string | null; mailboxes?: string[]; admin?: boolean }) {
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
}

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

/** The console and HTTP API share a write transaction for the mailbox, its quiet mark, its optional owner and the audit entry. */
export const writeMailbox = internalMutation({
  args: { actor: v.string(), mailbox: mailboxArgs, quiet: v.optional(v.boolean()), owner: v.optional(v.union(v.string(), v.null())) },
  handler: (ctx, { owner, actor, ...box }): string => {
    const id: string = ctx.runMutation(internal.quiet.saveMailbox, box);
    if (owner !== undefined) ctx.runMutation(internal.access.setOwner, { mailbox: box.mailbox.name, userId: owner });
    new Audit(components.audit).log(ctx, { action: "mailbox.save", actor, target: id });
    return id;
  },
});
