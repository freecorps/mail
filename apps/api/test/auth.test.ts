import { expect, it } from "vitest";
import { mailAuth } from "./worker.ts";

const origin = "https://mail.test";

async function auth(path: string, headers: Record<string, string>, body?: unknown) {
  const response = await mailAuth.fetch(new Request(`${origin}/api/auth/${path}`, {
    headers: { origin, "content-type": "application/json", ...headers },
    ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
  }));
  if (!response) throw new Error(`Unhandled auth route: ${path}`);
  return response;
}

it("renews a signed-in session at the Worker and checks the session at Auth on a fresh request", async () => {
  const signup = await auth("sign-up/email", {}, { name: "Bia", email: "bia@example.com", password: crypto.randomUUID() });
  expect(signup.status).toBe(200);
  const session = signup.headers.get("set-auth-token");
  if (!session) throw new Error("Sign-up did not issue a session");
  const bearer = { authorization: `Bearer ${session}` };
  const first = await auth("get-session", bearer);
  expect(first.status).toBe(200);
  const grant = first.headers.get("set-auth-grant");
  if (!grant) throw new Error("Session validation did not issue a grant");

  const before = mailAuth.workerStats();
  const renewed = await auth("token", { ...bearer, "x-ember-grant": grant });
  expect(renewed.status).toBe(200);
  expect(mailAuth.workerStats().refreshes).toBe(before.refreshes + 1);
  expect((await auth("sign-out", bearer, {})).status).toBe(200);
  expect((await auth("token", { ...bearer, "x-ember-grant": "none" })).status).toBe(401);
});

it("serves the browser session with the HttpOnly grant and honors an explicit bypass after logout", async () => {
  const jar = new Map<string, string>();
  const cookies = () => ({ cookie: [...jar.values()].join("; ") });
  function store(response: Response) {
    for (const setCookie of response.headers.getSetCookie()) {
      const pair = setCookie.split(";")[0]!;
      jar.set(pair.slice(0, pair.indexOf("=")), pair);
    }
  }
  const signup = await auth("sign-up/email", {}, { name: "Ana", email: "ana@example.com", password: crypto.randomUUID() });
  expect(signup.status).toBe(200);
  store(signup);
  const token = await auth("token", cookies());
  expect(token.status).toBe(200);
  expect(token.headers.getSetCookie().some((c) => c.includes("mail.session_grant=") && /; HttpOnly/i.test(c))).toBe(true);
  store(token);

  const before = mailAuth.workerStats().getSessions;
  const session = await auth("get-session", cookies());
  expect(session.status).toBe(200);
  expect(mailAuth.workerStats().getSessions).toBe(before + 1);
  expect((await auth("sign-out", cookies(), {})).status).toBe(200);
  // Replay the previous cookies, as another tab with a request already in flight could.
  expect((await auth("token", { ...cookies(), "x-ember-grant": "none" })).status).toBe(401);
});
