export type SearchCursor = { mailbox: string; cursor: string | null; snoozed: boolean };
export type SearchPageArgs = { query: string; contact?: string; limit?: number; mailbox?: string; after?: SearchCursor };
export type SearchPage<T> = { page: T[]; after?: SearchCursor };
export const foldSearch = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

const operators = ["from","to","status","tag","assignee","direction","has","before","after","is","unread"] as const;
type Operator = (typeof operators)[number];
export function searchFilters(query: string, allowEmpty = false) {
  const fields: Partial<Record<Operator,string>> = {};
  const terms: string[] = [];
  for (const part of query.match(/(?:[^\s"]+|"[^"]*")+/g) ?? []) {
    const at = part.indexOf(":");
    const key = part.slice(0,at).toLowerCase() as Operator;
    const value = part.slice(at+1).replace(/^"|"$/g, "");
    if (at <= 0 || !operators.includes(key) || !value ||
        (key === "is" && !/^(unread|read)$/i.test(value)) ||
        (key === "has" && value.toLowerCase() !== "attachment")) {
      terms.push(foldSearch(part.replace(/^"|"$/g,"")));
    } else fields[key] = value;
  }
  if (!allowEmpty && !Object.keys(fields).length) return null;
  const unread = fields.is?.toLowerCase() ?? fields.unread?.toLowerCase();
  const date = (s: string) => {
    const value = Date.parse(s);
    if (!Number.isFinite(value)) return NaN;
    return /^\d{4}-\d{2}-\d{2}$/.test(s) && new Date(value).toISOString().slice(0, 10) !== s ? NaN : value;
  };
  return {
    terms, from:fields.from?.toLowerCase(), to:fields.to?.toLowerCase(), status:fields.status?.toLowerCase(),
    tag:fields.tag, assignee:fields.assignee, direction:fields.direction?.toLowerCase(),
    attachment:!!fields.has, unread:unread === undefined ? undefined : !["false","read","0"].includes(unread),
    before:fields.before ? date(fields.before) : Infinity, after:fields.after ? date(fields.after) : -Infinity,
  };
}
