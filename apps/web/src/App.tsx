// Providers and the session gate: signed out → sign-in; signed in but not a member → "ask an admin"; member → inbox.
import { Component, lazy, Suspense, useLayoutEffect, useState, type ReactNode } from "react";
import { EmberProvider, useQuerySnapshot } from "@freecorps/ember-react";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { cancelAll } from "@/model/outbox";
import { useI18n } from "@/i18n/context";
import { Splash } from "@/features/Splash";
import { I18nProvider } from "@/i18n";
import { api } from "@/lib/api";
import { authClient, emberToken } from "@/lib/auth";
import { createMailClient } from "@/lib/ember";
import { multiTab } from "@freecorps/ember-client/multitab";
import { usePrefs } from "@/lib/prefs";

// Signed-in members never see these: their own chunks (the splash covers the moment they load).
const Inbox = lazy(() => import("@/features/Inbox").then((m) => ({ default: m.Inbox })));
const SignIn = lazy(() => import("@/features/SignIn").then((m) => ({ default: m.SignIn })));
const NotMember = lazy(() => import("@/features/NotMember").then((m) => ({ default: m.NotMember })));

export function App() {
  const prefs = usePrefs();
  return (
    <I18nProvider locale={prefs.locale}>
      <Root />
    </I18nProvider>
  );
}

class Boundary extends Component<{ children: ReactNode; fallback: ReactNode }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

function Root() {
  const { t } = useI18n();
  const prefs = usePrefs();
  return (
    <Boundary
      fallback={
        <main role="alert" className="grid h-dvh place-content-center gap-4">
          {t("common.error")}
          <button onClick={() => location.reload()}>{t("common.retry")}</button>
        </main>
      }
    >
      <TooltipProvider delayDuration={500} skipDelayDuration={300}>
        <Suspense fallback={<Splash />}>
          <Gate />
        </Suspense>
        <Toaster theme={prefs.theme} position="bottom-center" />
      </TooltipProvider>
    </Boundary>
  );
}

function Gate() {
  const session = authClient.useSession();
  const id = session.data?.user.id ?? null;
  const [account, setAccount] = useState(id);
  if (id && account === null) setAccount(id);
  const changed = account !== null && account !== id && (!!id || !session.isPending);
  useLayoutEffect(() => {
    if (changed) {
      cancelAll();
      window.history.replaceState(null, "", window.location.pathname);
      window.location.reload();
    }
  }, [changed]);
  if (changed) return <Splash />;
  if (!session.data) return session.isPending ? <Splash /> : <SignIn />;
  return <Account key={id} userId={session.data.user.id} />;
}

function Account({ userId }: { userId: string }) {
  const [client, setClient] = useState<ReturnType<typeof createMailClient> | null>(null);
  useLayoutEffect(() => {
    const connection = createMailClient({
      url: window.location.origin,
      auth: emberToken,
      multiTab: multiTab({ name: "ember-mail-" + userId }),
      zframe: true,
      rum: { sampleRate: 1 },
    });
    setClient(connection);
    return () => {
      cancelAll();
      connection.close();
    };
  }, [userId]);
  return client ? (
    <EmberProvider client={client}>
      <Suspense fallback={<Splash />}>
        <Member />
      </Suspense>
    </EmberProvider>
  ) : (
    <Splash />
  );
}

function Member() {
  const me = useQuerySnapshot(api.inbox.me, {});
  if (me.status === "error") return <NotMember userId={null} error={me.error?.message ?? null} />;
  if (me.value === undefined) return <Splash />;
  if (!me.value || !me.value.member) return <NotMember userId={me.value?.userId ?? null} error={null} />;
  return <Inbox me={me.value} />;
}
