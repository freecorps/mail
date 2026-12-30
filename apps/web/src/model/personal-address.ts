// The address the grant dialog suggests for a new member's personal mailbox. The person signed in with their own
// email; when that is already on a domain that receives mail here it is theirs, otherwise the address is made from
// their name as first.last (heitor@, wolf.stievano@, vinicius.menis@) on the domain the other personal mailboxes use.

/** Lowercase ASCII words of a name: accents dropped, anything that is not a letter or a digit splits. */
const words = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

/**
 * `receiving`: the domains that receive mail here. `personal`: the addresses of the personal mailboxes there are. Null
 * when no domain receives mail (nothing to suggest) or neither the name nor the email gives a local part.
 */
export function suggestPersonalAddress(p: {
  name: string | null;
  email: string | null;
  receiving: string[];
  personal: string[];
}): string | null {
  if (!p.receiving.length) return null;
  const email = p.email?.trim().toLowerCase() ?? "";
  const at = email.lastIndexOf("@");
  const emailDomain = at > 0 ? email.slice(at + 1) : "";
  if (emailDomain && p.receiving.includes(emailDomain) && !email.includes("+")) return email;
  // The domain most personal mailboxes are on (it receives mail here), else the first receiving one.
  const seen = new Map<string, number>();
  for (const a of p.personal) {
    const d = a.slice(a.lastIndexOf("@") + 1).toLowerCase();
    if (p.receiving.includes(d)) seen.set(d, (seen.get(d) ?? 0) + 1);
  }
  const domain = [...seen].sort((a, b) => b[1] - a[1])[0]?.[0] ?? p.receiving[0]!;
  const w = words(p.name ?? "");
  const local = w.length >= 2 ? `${w[0]}.${w[w.length - 1]}` : (w[0] ?? words(at > 0 ? email.slice(0, at) : "").join("."));
  return local ? `${local}@${domain}` : null;
}
