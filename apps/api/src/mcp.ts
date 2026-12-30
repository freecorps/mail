// A small MCP server over Streamable HTTP: tools only, no session, one JSON answer per POST. Pure: ember/http.ts gives it
// the request and the tools. It speaks the 2026-07-28 revision (each request says its version in `_meta`) and the older
// ones that open with `initialize`, told apart by the request itself.

export const MODERN = ["2026-07-28"];
/** Not 2025-03-26: it wants batches of messages, which later revisions dropped. */
export const LEGACY = ["2025-11-25", "2025-06-18"];
const SUPPORTED = [...MODERN, ...LEGACY];

const META = "io.modelcontextprotocol/";
const CODE = { parse: -32700, invalid: -32600, method: -32601, params: -32602, internal: -32603, headers: -32020, version: -32022 } as const;

export interface ToolResult {
  content: Array<{ type: "text"; text: string }>;
  isError?: true;
}
export interface Tool {
  name: string;
  title: string;
  description: string;
  inputSchema: { type: "object"; properties: Record<string, Record<string, unknown>>; required?: string[]; additionalProperties: false };
  annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };
  /** Its own failures come back as a result with `isError`, for the model to read. */
  run: (args: Record<string, unknown>) => Promise<ToolResult>;
}
export interface Server {
  name: string;
  version: string;
  instructions: string;
  tools: Tool[];
}

/** What to answer: `body` absent, an empty response. */
export type Answer = { status: number; body?: unknown };

const record = (x: unknown): Record<string, unknown> | null => (x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : null);

/** `Mcp-Name` as sent: plain, or `=?base64?…?=` over UTF-8. Null when it is not valid base64. */
function decodeHeader(value: string): string | null {
  const b64 = /^=\?base64\?(.*)\?=$/.exec(value)?.[1];
  if (b64 === undefined) return value;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}

/** Answers one POST to the MCP endpoint. `text`: its body. */
export async function answer(server: Server, headers: Headers, text: string): Promise<Answer> {
  let id: string | number | null = null;
  const fail = (status: number, code: number, message: string, data?: unknown): Answer => ({ status, body: { jsonrpc: "2.0", ...(id !== null ? { id } : {}), error: { code, message, ...(data !== undefined ? { data } : {}) } } });

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return fail(400, CODE.parse, "Parse error: the body must be JSON");
  }
  const m = record(raw);
  if (!m || m.jsonrpc !== "2.0" || typeof m.method !== "string") return fail(400, CODE.invalid, "Invalid request: send one JSON-RPC 2.0 request or notification");
  const said = headers.get("mcp-protocol-version");
  const unsupported = (requested: unknown) => fail(400, CODE.version, "Unsupported protocol version", { supported: SUPPORTED, requested });
  // Nothing a client notifies changes anything here.
  if (!("id" in m)) return said !== null && !SUPPORTED.includes(said) ? unsupported(said) : { status: 202 };
  if (typeof m.id !== "string" && !Number.isSafeInteger(m.id)) return fail(400, CODE.invalid, "Invalid request: id must be a string or an integer");
  id = m.id as string | number;

  const params = record(m.params) ?? {};
  const meta = record(params._meta) ?? {};
  const version = meta[`${META}protocolVersion`];
  const modern = version !== undefined || (said !== null && MODERN.includes(said));

  if (modern) {
    if (typeof version !== "string") return fail(400, CODE.params, `Invalid params: _meta["${META}protocolVersion"] is required`);
    if (said !== version) return fail(400, CODE.headers, "Header mismatch: MCP-Protocol-Version does not match the body");
    if (!MODERN.includes(version)) return unsupported(version);
    if (!record(meta[`${META}clientCapabilities`])) return fail(400, CODE.params, `Invalid params: _meta["${META}clientCapabilities"] is required`);
    if (headers.get("mcp-method") !== m.method) return fail(400, CODE.headers, "Header mismatch: Mcp-Method does not match the body");
    if (m.method === "tools/call" && decodeHeader(headers.get("mcp-name") ?? "") !== params.name) return fail(400, CODE.headers, "Header mismatch: Mcp-Name does not match the body");
  } else if (said !== null && m.method !== "initialize" && !LEGACY.includes(said)) return unsupported(said);

  const info = { name: server.name, version: server.version };
  const ok = (result: Record<string, unknown>): Answer => ({
    status: 200,
    body: { jsonrpc: "2.0", id, result: modern ? { resultType: "complete", ...result, _meta: { [`${META}serverInfo`]: info } } : result },
  });
  /** The tools and the server's own data are the same for everyone, until a deploy. */
  const cache = modern ? { ttlMs: 300_000, cacheScope: "public" } : {};

  switch (m.method) {
    case "server/discover":
      if (modern) return ok({ supportedVersions: SUPPORTED, capabilities: { tools: {} }, instructions: server.instructions, ...cache });
      break;
    case "initialize":
      if (modern) break;
      return ok({
        protocolVersion: LEGACY.includes(params.protocolVersion as string) ? params.protocolVersion : LEGACY[0],
        capabilities: { tools: {} },
        serverInfo: info,
        instructions: server.instructions,
      });
    case "ping":
      if (modern) break;
      return ok({});
    case "tools/list":
      return ok({ tools: server.tools.map(({ run: _run, ...t }) => t), ...cache });
    case "tools/call": {
      if (typeof params.name !== "string") return fail(modern ? 400 : 200, CODE.params, "Invalid params: name must be a string");
      const tool = server.tools.find((t) => t.name === params.name);
      if (!tool) return fail(modern ? 400 : 200, CODE.params, `Unknown tool: ${params.name.slice(0, 100)}`);
      const args = params.arguments === undefined ? {} : record(params.arguments);
      if (!args) return fail(modern ? 400 : 200, CODE.params, "Invalid params: arguments must be an object");
      const wrong = badArgument(tool, args);
      return ok({ ...(wrong ? { content: [{ type: "text", text: wrong }], isError: true } : await tool.run(args)) });
    }
  }
  return fail(modern ? 404 : 200, CODE.method, `Method not found: ${m.method.slice(0, 100)}`);
}

/** The first argument that does not fit the tool's schema, said to the model; null when all do. */
function badArgument(tool: Tool, args: Record<string, unknown>): string | null {
  const { properties, required = [] } = tool.inputSchema;
  for (const k of required) if (args[k] === undefined) return `${k} is required`;
  for (const [k, v] of Object.entries(args)) {
    const p = Object.hasOwn(properties, k) ? properties[k]! : null;
    if (!p) return `unknown argument ${k.slice(0, 50)}: ${tool.name} takes ${Object.keys(properties).join(", ") || "none"}`;
    if (p.type === "integer" ? !Number.isInteger(v) : typeof v !== p.type) return `${k} must be ${p.type === "integer" ? "a whole number" : `a ${String(p.type)}`}`;
    if (typeof v === "number" && ((typeof p.minimum === "number" && v < p.minimum) || (typeof p.maximum === "number" && v > p.maximum))) return `${k} must be from ${String(p.minimum)} to ${String(p.maximum)}`;
  }
  return null;
}
