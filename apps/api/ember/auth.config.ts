// Better Auth for the mail service's own Auth Durable Object (PLAN §9): members sign in on the web and
// on mobile with email + password. Ember injects the database, the secret, jwt() + bearer() and the
// cookie prefix. Signing up gives no access by itself: an admin grants mailboxes with POST /inbox/members
// { user_id, mailboxes } (user_id = the Better Auth user id, the identity subject).
//
// To sign in through another Ember project instead (SSO, `auth.from` in ember.json), delete this file.
import { defineAuth } from "@freecorps/ember-auth";

export default defineAuth({
  // The Worker can answer /token and /get-session with a session-bound grant. Use Ember's
  // shortest feed window. Mailbox access is still checked against members on every operation.
  ember: { refresh: { mode: "worker", feedMaxAge: "2s" } },
  emailAndPassword: { enabled: true },
  // The Auth object reads the session from its database, not from a copy in a cookie.
  session: { cookieCache: { enabled: false } },
});
