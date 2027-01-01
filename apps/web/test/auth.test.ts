import { afterEach, expect, it, vi } from "vite-plus/test";
import { api } from "@/lib/api";
import { createMailClient } from "@/lib/ember";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

it("uses the grant normally and bypasses the grant when Ember retries a revoked JWT", async () => {
  const grants: (string | null)[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    expect(req.url).toBe(`${window.location.origin}/api/auth/token`);
    grants.push(req.headers.get("x-ember-grant"));
    return Response.json({ token: grants.length === 1 ? "old" : "renewed" });
  });
  const { emberToken } = await import("@/lib/auth");
  const sent: (string | null)[] = [];
  const client = createMailClient({
    url: window.location.origin,
    auth: emberToken,
    fetch: async (_, init) => {
      const token = new Headers(init?.headers).get("authorization");
      sent.push(token);
      if (token === "Bearer old") return Response.json({ error: { code: "unauthenticated", revoked: true } }, { status: 400 });
      return Response.json({ ok: true, value: null });
    },
  });
  try {
    expect(await client.query(api.inbox.me, {})).toBeNull();
    expect(sent).toEqual(["Bearer old", "Bearer renewed"]);
    expect(grants).toEqual([null, "none"]);
  } finally {
    client.close();
  }
});

it("passes the token endpoint's retry delay to Ember on a 429", async () => {
  vi.stubGlobal("fetch", async () => Response.json({}, { status: 429, headers: { "Retry-After": "12" } }));
  const { emberToken } = await import("@/lib/auth");
  await expect(emberToken()).rejects.toMatchObject({ code: "RateLimited", data: { retryAfterMs: 12_000 } });
});

it("treats only a 401 as signed out and retries after temporary auth failures", async () => {
  const mint = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ message: "busy" }, { status: 503 }))
    .mockResolvedValueOnce(Response.json({}, { status: 401 }));
  vi.stubGlobal("fetch", mint);
  const { emberToken } = await import("@/lib/auth");
  await expect(emberToken()).rejects.toThrow("busy");
  await expect(emberToken()).resolves.toBeNull();
});

it("bypasses the grant after a write of its own, until a request sent after the write has answered", async () => {
  const sent: [string, string | null][] = [];
  const answers: (Response | Promise<Response>)[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    sent.push([new URL(req.url).pathname.replace("/api/auth", ""), req.headers.get("x-ember-grant")]);
    return answers.shift()!;
  });
  const token = () => Response.json({ token: "t" }, { headers: { "set-auth-grant": "g" } });
  const write = () => Response.json({ status: true }, { headers: { "set-auth-grant": "" } });
  const { authClient, emberToken } = await import("@/lib/auth");

  answers.push(token(), write(), Response.json({}, { status: 503 }), token(), token());
  await emberToken();
  await authClient.updateUser({ name: "Bia" });
  await expect(emberToken()).rejects.toThrow();
  await authClient.getSession();
  await emberToken();
  expect(sent.splice(0)).toEqual([
    ["/token", null],
    ["/update-user", null],
    ["/token", "none"],
    ["/get-session", "none"],
    ["/token", null],
  ]);

  // The answer to a request from between two writes does not end the second one's.
  let answer!: (r: Response) => void;
  answers.push(write(), new Promise<Response>((r) => (answer = r)), write(), token(), token());
  await authClient.updateUser({ name: "Bia R" });
  const between = emberToken();
  await vi.waitFor(() => expect(sent).toHaveLength(2));
  await authClient.updateUser({ name: "Bia Reis" });
  answer(token());
  await between;
  await emberToken();
  await emberToken();
  expect(sent.map(([, grant]) => grant)).toEqual([null, "none", null, "none", null]);
});
