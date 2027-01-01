// Better Auth's session and Ember's grant stay in same-origin HttpOnly cookies.
import { rateLimited, type AuthTokenFetcher } from "@freecorps/ember-client";
import { createAuthClient } from "better-auth/react";
import { jwtClient } from "better-auth/client/plugins";

// After a write of this page's own (a new name, say: Ember answers it with an empty `set-auth-grant`), the Worker's
// cache may still hold a grant from before it. `/token` and `/get-session` send `none`, so the Auth DO answers, until
// one sent after the last write has answered.
let writes = 0;
let renewed = 0;
const sentAfter = new WeakMap<Headers, number>();

export const authClient = createAuthClient({
  baseURL: typeof window === "undefined" ? "http://localhost" : window.location.origin,
  basePath: "/api/auth",
  plugins: [jwtClient()],
  fetchOptions: {
    onRequest: ({ url, headers }) => {
      if (renewed === writes || !/\/(token|get-session)$/.test(new URL(url).pathname)) return;
      headers.set("x-ember-grant", "none");
      sentAfter.set(headers, writes);
    },
    onResponse: ({ request, response }) => {
      if (response.headers.get("set-auth-grant") === "") writes++;
      else if (response.ok) renewed = Math.max(renewed, sentAfter.get(request.headers) ?? 0);
    },
  },
});

// Ember 0.11 handles concurrent requests and discards old answers on setAuth. A revoked JWT
// needs a fresh read at the Auth DO, even if a normal Worker refresh is already in flight.
export const emberToken: AuthTokenFetcher = async (opts) => {
  const r = await authClient.token({
    fetchOptions: {
      ...(opts?.fresh ? { headers: { "x-ember-grant": "none" } } : {}),
      onResponse: ({ response }) => {
        if (response.status === 429) throw rateLimited(response);
      },
    },
  });
  if (r.error) {
    if (r.error.status === 401) return null;
    throw new Error(r.error.message ?? `token: HTTP ${r.error.status}`);
  }
  return r.data?.token ?? null;
};
