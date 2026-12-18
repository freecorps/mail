// Better Auth's session and Ember's grant stay in same-origin HttpOnly cookies.
import type { AuthTokenFetcher } from "@freecorps/ember-client";
import { createAuthClient } from "better-auth/react";
import { jwtClient } from "better-auth/client/plugins";

export const authClient = createAuthClient({
  baseURL: typeof window === "undefined" ? "http://localhost" : window.location.origin,
  basePath: "/api/auth",
  plugins: [jwtClient()],
});

// Ember 0.11 handles concurrent requests and discards old answers on setAuth. A revoked JWT
// needs a fresh read at the Auth DO, even if a normal Worker refresh is already in flight.
export const emberToken: AuthTokenFetcher = async (opts) => {
  const r = await authClient.token(opts?.fresh ? { fetchOptions: { headers: { "x-ember-grant": "none" } } } : {});
  if (r.error) {
    if (r.error.status === 401) return null;
    throw new Error(r.error.message ?? `token: HTTP ${r.error.status}`);
  }
  return r.data?.token ?? null;
};
