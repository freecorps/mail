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
