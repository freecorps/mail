// The signed-in session shared by the routes: auth, membership, push registration, language and sign-out.
import { useEmberAuthToken, useMutation, useQuerySnapshot, type UseEmberAuthTokenResult } from "@freecorps/ember-react-native";
import { createContext, use, useCallback, useMemo, type ReactNode } from "react";
import { api } from "./api";
import { PUSH_TRANSPORT } from "./config";
import { authClient, clearReplica } from "./ember";
import { setReplicaUser } from "./offline/replica";
import type { Locale } from "./i18n";
import { Directory, Paths } from "expo-file-system";
import { outbox } from "./model/outbox";
import { undoStore } from "./model/undo";
import { returned } from "./model/returned";
import { clearSentFrom } from "./model/sent-from";
import { clearUndoneCompose } from "./model/undone-compose";
import { clearScheduledForwards } from "./model/scheduled-forwards";
import { clearDropped } from "./offline/optimistic";
import { clearImageSenders, type LanguagePref } from "./prefs";
import { resetNotificationSurface, resetPushState } from "./push/actions";
import { pushTransport, type PushRegistration } from "./push/transport";
import { clearQuickActions } from "./quick-actions";
import { usePushRegistration } from "./push/usePush";
import { clearWidgets } from "./widgets";

const transport = pushTransport(PUSH_TRANSPORT);
/** How long sign-out waits for the server to forget this device's push token. */
const UNREGISTER_WAIT_MS = 3000;

export type Lang = { pref: LanguagePref; locale: Locale; setPref(v: LanguagePref): void };
/** Which part of the app is reachable: drives the root `Stack.Protected` guards. */
export type Phase = "loading" | "signedOut" | "notMember" | "member";

export interface Session {
  phase: Phase;
  auth: UseEmberAuthTokenResult;
  userId: string | null;
  push: PushRegistration | null;
  lang: Lang;
  signOut(): Promise<void>;
}

const Ctx = createContext<Session | null>(null);

export function useSession(): Session {
  const s = use(Ctx);
  if (!s) throw new Error("useSession outside SessionProvider");
  return s;
}

export function SessionProvider({ lang, children }: { lang: Lang; children: ReactNode }) {
  const auth = useEmberAuthToken(authClient);
  if (auth.isLoading || !auth.isAuthenticated) {
    const value: Session = { phase: auth.isLoading ? "loading" : "signedOut", auth, userId: null, push: null, lang, signOut: async () => {} };
    return <Ctx value={value}>{children}</Ctx>;
  }
  return (
    <Member auth={auth} lang={lang}>
      {children}
    </Member>
  );
}

function Member({ auth, lang, children }: { auth: UseEmberAuthTokenResult; lang: Lang; children: ReactNode }) {
  const me = useQuerySnapshot(api.inbox.me, {});
  const member = me.value?.member ? me.value.userId : null;
  // The offline twin of "assigned to me" needs to know who "me" is (local queries carry no identity). Set before the
  // children render (idempotent), so their first local answer already has it.
  setReplicaUser(member);
  const push = usePushRegistration(member, transport);
  const unregister = useMutation(api.inbox.unregisterDevice);

  const signOut = useCallback(async () => {
    outbox.cancelAll();
    undoStore.reset();
    clearUndoneCompose();
    returned.clear();
    clearDropped();
    await Promise.allSettled([clearScheduledForwards(), clearSentFrom(), clearImageSenders(), Promise.resolve().then(() => {
      const dir = new Directory(Paths.cache, "attachments");
      if (dir.exists) dir.delete();
    })]);
    // Push's state of this member first: a response still running stops, a waiting tap never opens for the next one.
    await resetPushState();
    // Bounded: offline, the write waits in the queue, and sign-out must not wait with it (`clearReplica` drops it).
    if (push.token) await Promise.race([unregister({ token: push.token }).catch(() => {}), new Promise((r) => setTimeout(r, UNREGISTER_WAIT_MS))]);
    await transport.forget();
    // No badge, notifications, mailbox channels, icon shortcuts or home-screen widget content of this account left behind.
    clearWidgets(lang.locale);
    await Promise.all([resetNotificationSurface(), clearQuickActions()]);
    await clearReplica();
    // Also what was refused while this ran.
    returned.clear();
    await auth.signOut().catch(() => {});
  }, [push.token, unregister, auth, lang.locale]);

  const phase: Phase = !me.value ? "loading" : me.value.member ? "member" : "notMember";
  const value = useMemo<Session>(
    () => ({ phase, auth, userId: me.value?.userId ?? null, push: push.result, lang, signOut }),
    [phase, auth, me.value?.userId, push.result, lang, signOut],
  );
  return <Ctx value={value}>{children}</Ctx>;
}
