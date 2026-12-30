// Who may see a mailbox. A shared mailbox (support@, a team's address) is seen by the members granted it and by
// admins. A personal mailbox (`personal` table: one owner) is seen only by its owner: not by admins, not by any API
// key, and its pushes go only to the owner. Personal mail is read in the owner's app or web inbox, nowhere else.
// An ephemeral inbox (ember/ephemeral.ts) has an owner too, one who is no member: nobody sees it here.
import { v } from "@freecorps/ember-server";
import { components, internalMutation, internalQuery, type DatabaseReader, type MutationCtx } from "./_generated/server";
import { isEphemeralAddress } from "../src/ephemeral.ts";

export type Member = { userId: string; mailboxes: string[]; admin?: boolean; name?: string };

/** The owner of every ephemeral inbox: no user id has a colon (they come from the auth provider), so it is nobody. */
const EPHEMERAL_OWNER = "ephemeral:inbox";
export const isEphemeralOwner = (owner: string | null | undefined) => owner === EPHEMERAL_OWNER;

/** The owner of a personal mailbox; null for a shared one. */
export function ownerOf(db: DatabaseReader, mailbox: string): string | null {
  if (db.query("ephemeralInboxes").withIndex("by_mailbox", (q) => q.eq("mailbox", mailbox)).first()) return EPHEMERAL_OWNER;
  const row = db.query("personal").withIndex("by_mailbox", (q) => q.eq("mailbox", mailbox)).first();
  return row?.userId ?? null;
}

/** Every mailbox with an owner: the personal ones (one per person) and the ephemeral inboxes (at most MAX_ACTIVE). */
export function owners(db: DatabaseReader): Map<string, string> {
  const out = new Map(db.query("personal").collect().map((r) => [r.mailbox, r.userId]));
  for (const b of db.query("ephemeralInboxes").collect()) out.set(b.mailbox, EPHEMERAL_OWNER);
  return out;
}

/** Whether member `m` may see `mailbox`, given the personal mailboxes' owners. */
export function canSeeWith(personal: Map<string, string>, m: Member, mailbox: string): boolean {
  const owner = personal.get(mailbox);
  if (owner !== undefined) return owner === m.userId;
  return !!m.admin || m.mailboxes.includes(mailbox);
}

export function canSee(db: DatabaseReader, m: Member, mailbox: string): boolean {
  const owner = ownerOf(db, mailbox);
  if (owner !== null) return owner === m.userId;
  return !!m.admin || m.mailboxes.includes(mailbox);
}

/**
 * The mailbox name for a personal address: the first word of its local part, without accents (heitor@ → heitor,
 * wolf.stievano@ → wolf), with -2, -3… when another mailbox has it. Names are what the email component accepts.
 */
export function personalName(address: string, taken: ReadonlySet<string>): string {
  const word = (address.slice(0, address.lastIndexOf("@")).split(/[._-]/)[0] ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .replace(/^[0-9]+/, "")
    .slice(0, 32);
  const base = word || "pessoal";
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) if (!taken.has(`${base}-${i}`)) return `${base}-${i}`;
}

/**
 * Checks that `userId` can get a new personal mailbox at `address` (they have none; the address is free and on a
 * domain that receives here) and returns what `createPersonal` makes. Writes nothing, so a caller checks first and
 * then writes the rest of its change.
 */
export function planPersonal(ctx: MutationCtx, userId: string, rawAddress: string): { name: string; address: string } {
  const own = ctx.db.query("personal").withIndex("by_user", (q) => q.eq("userId", userId)).first();
  // Worded "must be …" like the other refusals, so the HTTP API answers 422 (src/api.ts errorResponse).
  if (own) throw new Error(`the member must be without a personal mailbox: they already own ${own.mailbox}`);
  const address = rawAddress.trim().toLowerCase();
  if (!/^[^\s@+]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(address)) throw new Error(`the personal address must be an email address without + (got ${JSON.stringify(rawAddress)})`);
  if (isEphemeralAddress(address)) throw new Error("the personal address must be other than tmp-…, kept for ephemeral inboxes");
  const domain = address.slice(address.lastIndexOf("@") + 1);
  const d = ctx.db.query("domains").withIndex("by_name", (q) => q.eq("name", domain)).first();
  if (!d?.receiving) throw new Error(`the personal address must be on a domain that receives mail here (${domain} does not)`);
  const boxes = ctx.runQuery(components.email.lib.mailboxes, {});
  const holder = boxes.find((b) => b.address.toLowerCase() === address);
  if (holder) throw new Error(`the personal address must be free: ${address} already belongs to mailbox ${holder.name}`);
  return { name: personalName(address, new Set(boxes.map((b) => b.name))), address };
}

/** Makes the mailbox `planPersonal` checked, personal to `userId` from its first message. */
export function createPersonal(ctx: MutationCtx, userId: string, plan: { name: string; address: string }, displayName: string | null): string {
  ctx.runMutation(components.email.lib.upsertMailbox, { name: plan.name, address: plan.address, ...(displayName ? { displayName } : {}) });
  ctx.db.insert("personal", { mailbox: plan.name, userId });
  return plan.name;
}

/** The personal mailboxes and their owners, for the HTTP API (which never reads or answers them). */
export const personalMailboxes = internalQuery({
  args: {},
  handler: (ctx) => Object.fromEntries(owners(ctx.db)),
});

/**
 * Makes `mailbox` personal to `userId` (HTTP: `POST /inbox/mailboxes { owner }`, full_access keys), or shared again
 * with `userId: null`. The owner is a member: one is made (with no shared mailboxes) when they are not one yet.
 */
export const setOwner = internalMutation({
  args: { mailbox: v.string(), userId: v.union(v.string(), v.null()) },
  handler: (ctx, a) => {
    const prev = ctx.db.query("personal").withIndex("by_mailbox", (q) => q.eq("mailbox", a.mailbox)).first();
    if (a.userId === null) {
      if (prev) ctx.db.delete(prev._id);
      return null;
    }
    if (prev) ctx.db.patch(prev._id, { userId: a.userId });
    else ctx.db.insert("personal", { mailbox: a.mailbox, userId: a.userId });
    const member = ctx.db.query("members").withIndex("by_user", (q) => q.eq("userId", a.userId!)).first();
    // A new member, from their access request if they asked (its name), which is then answered.
    const asked = ctx.db.query("accessRequests").withIndex("by_user", (q) => q.eq("userId", a.userId!)).first();
    if (!member) ctx.db.insert("members", { userId: a.userId, mailboxes: [], ...(asked?.name ? { name: asked.name } : {}) });
    if (asked) ctx.db.delete(asked._id);
    return a.userId;
  },
});
