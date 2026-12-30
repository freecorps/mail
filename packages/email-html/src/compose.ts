// Composer helpers shared by the web inbox, the mobile app and the API (pure: no server code, no DOM). Imported as
// `@freecorps/mail-email-html/compose`, so a client pulls in none of the inbound-mail sanitizer.
//
// - COMPOSER_LIMITS: the sizes the API enforces on signatures, drafts and saved replies (apps/api/ember/composer.ts
//   imports them from here), so a client can warn before the server refuses.
// - fillSavedReply: fills a saved reply's variables. The server stores templates as written; each client fills them
//   when the member inserts one, from what it already shows (the thread's contact, the mailbox, the member).

/** Limits of the composer's data (the email component's own for body and signature). */
export const COMPOSER_LIMITS = {
  text: 50_000,
  /** `bodyHtml` of a draft, a saved reply or a send (Ember's `bodyHtml` cap). */
  body: 200_000,
  /** A signature's text part. */
  signatureText: 5_000,
  /** A signature's HTML part. */
  signatureHtml: 20_000,
  /** A saved reply's title. */
  title: 200,
  /** A draft's subject (an RFC 5322 line). */
  subject: 998,
  /** The localized "Em {data}, {nome} escreveu:" line of a reply (Ember's cap). */
  quoteHeader: 1_000,
  /** Addresses in a draft, to + cc + bcc (Ember's cap per email). */
  recipients: 50,
  /** One address as typed (RFC 5321 path plus a display name). */
  address: 320,
  /** Files a draft or a send carries. */
  attachments: 20,
  /** Drafts a member keeps (saving one more refuses; sending or deleting frees room). */
  draftsPerMember: 200,
  /** Saved replies in one mailbox. */
  savedRepliesPerMailbox: 500,
} as const;

/**
 * Variables of a saved reply, written in braces (`Olá, {primeiro_nome}!`):
 *
 *   {nome}           the contact's name (the thread's contact; their address when there is no name)
 *   {primeiro_nome}  the first word of {nome}, when not given
 *   {email}          the contact's address
 *   {caixa}          the mailbox's display name (its name when it has none)
 *   {agente}         the member writing (their name)
 *   {numero}         the thread's number (#123 without the #)
 */
export const SAVED_REPLY_VARIABLES = ["nome", "primeiro_nome", "email", "caixa", "agente", "numero"] as const;
export type SavedReplyVariable = (typeof SAVED_REPLY_VARIABLES)[number];
export type SavedReplyVars = Partial<Record<SavedReplyVariable, string | number | null | undefined>>;

const KNOWN = new Set<string>(SAVED_REPLY_VARIABLES);
const VARIABLE = /\{\s*([a-z_]+)\s*\}/g;

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/** The first word of a name ("Marina Costa" → "Marina"); an address gives its local part's first word. */
export function firstName(name: string): string {
  const s = name.trim();
  const word = (s.includes("@") && !/\s/.test(s) ? s.slice(0, s.indexOf("@")) : s).split(/[\s._+-]+/).find(Boolean) ?? "";
  return word;
}

function valueOf(vars: SavedReplyVars, key: SavedReplyVariable): string {
  const raw = vars[key];
  if (raw !== null && raw !== undefined && String(raw).trim() !== "") return String(raw);
  if (key === "primeiro_nome" && vars.nome != null) return firstName(String(vars.nome));
  return "";
}

/**
 * Fills the variables of a saved reply. A known variable with no value becomes empty; anything else in braces stays
 * as written (`{pedido}` is left for the member to fill). With a string, `html: true` escapes the values (for
 * `bodyHtml`); with a saved reply's `{ text, bodyHtml }`, its text is filled as is and its HTML escaped.
 */
export function fillSavedReply(template: string, vars: SavedReplyVars, opts?: { html?: boolean }): string;
export function fillSavedReply(template: { text: string; bodyHtml?: string | null }, vars: SavedReplyVars): { text: string; bodyHtml?: string };
export function fillSavedReply(template: string | { text: string; bodyHtml?: string | null }, vars: SavedReplyVars, opts?: { html?: boolean }) {
  if (typeof template !== "string") {
    const text = fillSavedReply(template.text, vars);
    return template.bodyHtml ? { text, bodyHtml: fillSavedReply(template.bodyHtml, vars, { html: true }) } : { text };
  }
  return template.replace(VARIABLE, (whole, key: string) => {
    if (!KNOWN.has(key)) return whole;
    const value = valueOf(vars, key as SavedReplyVariable);
    return opts?.html ? escapeHtml(value) : value;
  });
}

/**
 * Opt-in mobile formatting. Keep the readable Markdown source as text/plain and store the escaped HTML
 * alongside it. Exact regeneration lets another device recognize editable drafts without guessing from text.
 * Inline tokens are single-line and bounded. Only absolute HTTPS links can introduce an href.
 */
export function formattedBody(text: string): string {
  const inline = (line: string) => {
    const token = /\*\*([^*\n]{1,1000})\*\*|_([^_\n]{1,1000})_|\[([^\]\n]{1,300})\]\((https:\/\/[^\s()]{1,2048})\)/g;
    let out = "";
    let pos = 0;
    for (let m = token.exec(line); m; m = token.exec(line)) {
      // A literal underscore cannot consume later markup, e.g. a link with an underscore in its path.
      if (m[2] && (/[\p{L}\p{N}]/u.test(line[m.index - 1] ?? "") || /[\p{L}\p{N}]/u.test(line[m.index + m[0].length] ?? ""))) {
        token.lastIndex = m.index + 1;
        continue;
      }
      out += escapeHtml(line.slice(pos, m.index));
      if (m[1]) out += "<strong>" + escapeHtml(m[1]) + "</strong>";
      else if (m[2])
        out += "<em>" + escapeHtml(m[2]) + "</em>";
      else if (m[3] && m[4]) {
        try {
          const url = new URL(m[4]);
          if (url.username || url.password || !url.hostname) throw new Error("invalid link");
          out += '<a href="' + escapeHtml(url.href) + '">' + escapeHtml(m[3]) + "</a>";
        } catch {
          out += escapeHtml(m[0]);
        }
      } else out += escapeHtml(m[0]);
      pos = m.index + m[0].length;
    }
    return out + escapeHtml(line.slice(pos));
  };
  let list = false;
  let out = "";
  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    const item = line.startsWith("- ");
    if (item !== list) out += item ? "<ul>" : "</ul>";
    list = item;
    out += item ? "<li>" + inline(line.slice(2)) + "</li>" : "<p>" + (inline(line) || "<br>") + "</p>";
  }
  return out + (list ? "</ul>" : "");
}

export function editableFormat(text: string, html?: string | null): boolean {
  return !!html && html === formattedBody(text);
}

/**
 * The block a send appends for the files that went as links (over the size an email carries): `head` is its first line.
 * Only the API writes it (`withAttachments`); `withoutFileLinks` takes it off again.
 */
export const fileLinksHead = (until: string) => `Arquivos para baixar (links válidos até ${until}):`;
const LINKS_HEAD = "Arquivos para baixar \\(links válidos até \\d{4}-\\d{2}-\\d{2}\\):";
const LINKS_TEXT = new RegExp(`^\\n\\n—\\n${LINKS_HEAD}\\n(?:.* \\([\\d.]+ [KM]B\\): \\S+(?:\\n|$))+$`);
const LINKS_HTML = new RegExp(`^<p>—<br\\s*/?>${LINKS_HEAD}<br\\s*/?>`);

/** The text without the blocks at its end (two, when an older composer sent one back). Looks at each end once. */
function withoutTextLinks(text: string): string {
  for (;;) {
    const at = text.lastIndexOf("\n\n—\n");
    if (at < 0 || !LINKS_TEXT.test(text.slice(at))) return text;
    text = text.slice(0, at);
  }
}

function withoutHtmlLinks(html: string): string {
  for (;;) {
    const at = html.lastIndexOf("<p>");
    const last = at < 0 ? "" : html.slice(at).trimEnd();
    if (!LINKS_HTML.test(last) || last.indexOf("</p>") !== last.length - 4) return html;
    html = html.slice(0, at);
  }
}

/**
 * A sent body as the member wrote it, to edit it: without the links of its files, which the new send writes again with
 * fresh ones. For a message that has linked files (`attachments` with `link`); any other is returned as it is.
 */
export function withoutFileLinks(m: { text: string; html?: string | undefined; attachments: ReadonlyArray<{ link?: boolean }> }): { text: string; html?: string } {
  const html = m.html === undefined ? {} : { html: m.html };
  if (!m.attachments.some((a) => a.link)) return { text: m.text, ...html };
  return { text: withoutTextLinks(m.text), ...(m.html === undefined ? {} : { html: withoutHtmlLinks(m.html) }) };
}
