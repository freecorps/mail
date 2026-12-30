// Ephemeral inboxes: limits, address and token shapes, and the links and codes found in a message. Pure.
import { linksOf, visibleText } from "./spam/extract.ts";

export const TTL_MINUTES = { min: 5, default: 60, max: 24 * 60 } as const;
/** Active inboxes: per API key, and in the whole service. */
export const MAX_PER_KEY = 10;
export const MAX_ACTIVE = 50;
/** Messages one inbox takes; past it, mail is refused at SMTP. */
export const MAX_MESSAGES = 100;
/**
 * What the bodies of one inbox may add up to, as stored: half of what one transaction may read (16 MiB), because reading
 * a message or deleting a conversation reads the whole conversation. Past it, mail is refused too.
 */
export const MAX_STORED_BYTES = 8 * 1024 * 1024;
/**
 * Messages an inbox takes past those `admit` let in, then it closes. A sender with an "allow" or "spam" rule skips
 * `admit`, and one conversation is deleted in one transaction, which reads at most 64 MiB: with too much in it, it could
 * never be deleted. A largest ordinary message costs about 1.5 MB there, and MAX_STORED_BYTES holds 17 of them.
 */
export const MAX_UNCHECKED = 20;
/** Longest `wait` of one request, in seconds (under the usual 60 s of clients and proxies). */
export const MAX_WAIT_S = 55;

/** The inbox's own token. Not `em_`: `authenticate` (src/api.ts) refuses it, so no other route knows it. */
export const INBOX_TOKEN_PREFIX = "emi_";

const LOCAL = /^tmp-[a-z2-7]{16}$/;
const ABC = "abcdefghijklmnopqrstuvwxyz234567";

/** A new address's local part, also the mailbox's name: 80 random bits, so nobody guesses one. */
export function newLocalPart(): string {
  return `tmp-${[...crypto.getRandomValues(new Uint8Array(16))].map((b) => ABC[b & 31]).join("")}`;
}

/**
 * Whether `address` has the shape reserved for ephemeral inboxes (with or without a +tag). Mail to one that is gone is
 * refused by its shape alone: nothing about expired inboxes is kept.
 */
export function isEphemeralAddress(address: string): boolean {
  const at = address.lastIndexOf("@");
  return at > 0 && LOCAL.test(address.slice(0, at).toLowerCase().split("+")[0]!);
}

/** `EPHEMERAL_DOMAINS`: the domains that may hold ephemeral inboxes, the default first. */
export const domainList = (raw: unknown): string[] => (typeof raw === "string" ? raw.split(",").map((d) => d.trim().toLowerCase()).filter(Boolean) : []);

const MAX_FOUND_LINKS = 50;
const MAX_FOUND_CODES = 5;

type Body = { subject: string; text: string; html?: string };

/** The http(s) links of a message, in order, without repeats. */
export function findLinks(m: Pick<Body, "text" | "html">): string[] {
  const out = new Set<string>();
  for (const l of linksOf(m)) {
    if (l.form || !/^https?:\/\//i.test(l.href)) continue;
    // A URL written in a sentence carries its punctuation.
    out.add(l.href.replace(/[.,;:!?]+$/, ""));
    if (out.size >= MAX_FOUND_LINKS) break;
  }
  return [...out];
}

const CODE = /(?<![\w@#.,/:-])(\d{3}[ -]\d{3}|\d{4,8}|(?=[A-Z0-9-]*\d)(?=[A-Z0-9-]*[A-Z])[A-Z0-9]{3,4}-?[A-Z0-9]{3,4})(?![\w@/-]|[.,:]\d)/g;
const NEAR = /c[oó]digo|\bcode\b|\bpin\b|\botp\b|\btoken\b|verifica|passcode|one-time|senha|confirma/i;

/**
 * The likely sign-in or confirmation codes of a message, best guess first: alone on a line, then next to a word such as
 * "código" or "code". A guess to save the reader a step; the text always goes with it.
 */
export function findCodes(m: Body): string[] {
  const text = `${m.subject}\n${visibleText(m)}`.slice(0, 50_000).replace(/https?:\/\/\S+/gi, " ");
  const alone: string[] = [];
  const near: string[] = [];
  for (const hit of text.matchAll(CODE)) {
    const raw = hit[1]!;
    const start = hit.index;
    const end = start + raw.length;
    const lineStart = text.lastIndexOf("\n", start - 1) + 1;
    const lineEnd = text.indexOf("\n", end) < 0 ? text.length : text.indexOf("\n", end);
    const code = /^\d{3}[ -]\d{3}$/.test(raw) ? raw.replace(/[ -]/, "") : raw;
    if (text.slice(lineStart, lineEnd).trim() === raw) alone.push(code);
    // A year is a code only when it stands alone.
    else if (!/^(19|20)\d\d$/.test(raw) && NEAR.test(text.slice(Math.max(0, start - 60), end + 40))) near.push(code);
  }
  return [...new Set([...alone, ...near])].slice(0, MAX_FOUND_CODES);
}
