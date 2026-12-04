// Better Auth in the browser, against the mail service's own Auth (apps/api/ember/auth.config.ts). The app is served
// from the same origin as the API (Vite proxy in dev, worker/ in production), so the session is Better Auth's
// HttpOnly cookie: no token in localStorage. Ember gets a short JWT from `GET /api/auth/token` (the jwt() plugin
// Ember always installs). The Ember client keeps the token and renews it before it expires (Ember 0.10), so this
// source caches nothing: a call refused with 401 asks again and gets a fresh token, or null once the session is gone.
import { createAuthClient } from "better-auth/react";
import { jwtClient } from "better-auth/client/plugins";

export const authClient = createAuthClient({
  baseURL: typeof window === "undefined" ? "http://localhost" : window.location.origin,
  basePath: "/api/auth",
  plugins: [jwtClient()],
});

export interface TokenSource {
  (): Promise<string | null>;
  /** Drop a request in flight (sign-in, sign-out): its answer belongs to the previous identity. */
  reset(): void;
}

/**
 * The Ember token fetcher: one request at a time (callers during it share its answer), nothing kept after it. `mint`
 * returns the JWT or null when signed out (injectable for tests).
 */
export function jwtSource(mint: () => Promise<string | null>): TokenSource {
  let inFlight: Promise<string | null> | null = null;
  let generation = 0;
  const fetchToken = (async () => {
    if (inFlight) return inFlight;
    const gen = generation;
    inFlight = mint().finally(() => {
      if (gen === generation) inFlight = null;
    });
    return inFlight;
  }) as TokenSource;
  fetchToken.reset = () => {
    generation++;
    inFlight = null;
  };
  return fetchToken;
}

export const emberToken = jwtSource(async () => {
  const r = await authClient.token();
  if (r.error) {
    if (r.error.status === 401) return null;
    throw new Error(r.error.message ?? `token: HTTP ${r.error.status}`);
  }
  return r.data?.token ?? null;
});
