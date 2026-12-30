import * as SecureStore from "expo-secure-store";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Alert, AppState, Platform, View } from "react-native";
import { LockScreen } from "./components/native/lock-screen";
import { useI18n } from "./i18n";
import { setCover } from "./lib/system";
import { Lock } from "./lock-context";
import { lockKey, lockState, withPicker } from "./model/lock";
import { useSession } from "./session";

export function DeviceLockProvider({ children }: { children: ReactNode }) {
  const { userId, phase } = useSession();
  if (!userId || phase !== "member") return <>{children}</>;
  return <AccountLock key={userId} storageKey={lockKey(userId)}>{children}</AccountLock>;
}

function AccountLock({ storageKey, children }: { storageKey: string; children: ReactNode }) {
  const { t } = useI18n();
  const { signOut } = useSession();
  const [state] = useState(() => {
    try { return lockState(SecureStore.getItem(storageKey) === "1"); }
    catch { return lockState(true); }
  });
  const [view, setView] = useState(state.snapshot);
  const [failed, setFailed] = useState(false);
  const busy = useRef(false);
  useEffect(() => {
    const sub = AppState.addEventListener("change", (next) => {
      if (next === "active") state.returned(Date.now());
      else if (next !== "background") return;
      else state.left(Date.now());
      setView(state.snapshot());
    });
    return () => { sub.remove(); state.background(); };
  }, [state]);

  // The app switcher shows no mail while the lock is on.
  useEffect(() => {
    if (!view.enabled) return;
    setCover(true);
    return () => setCover(false);
  }, [view.enabled]);

  async function authenticate(next?: boolean) {
    if (busy.current) return;
    busy.current = true;
    setFailed(false);
    const at = state.begin();
    try {
      const auth = await import("expo-local-authentication");
      if (next && !(await auth.isEnrolledAsync())) return Alert.alert(t("lock.enroll"));
      // Android 10 (API 29) and older: the PIN screen is another activity, which pauses the app like a picker does, and
      // "strong" biometrics with the PIN as the fallback is a combination it refuses.
      const strong = Number(Platform.Version) >= 30 || process.env.EXPO_OS !== "android";
      const result = await withPicker(() =>
        auth.authenticateAsync({ promptMessage: t("lock.unlock"), cancelLabel: t("common.cancel"), ...(strong ? { biometricsSecurityLevel: "strong" as const } : {}) }),
      );
      if (!result.success || at !== state.begin()) return;
      if (next !== undefined) SecureStore.setItem(storageKey, next ? "1" : "0", { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY });
      if (state.authenticated(at, next)) setView(state.snapshot());
    } catch {
      if (state.snapshot().locked) setFailed(true);
      else Alert.alert(t("common.error"));
    } finally {
      busy.current = false;
    }
  }

  // iOS draws the lock in a window of its own; the content goes away with it, in case it shows a frame earlier.
  const hidden = view.locked && process.env.EXPO_OS === "ios";
  return <Lock value={{ ...view, change: (next) => void authenticate(next) }}>
    <View style={{ flex: 1, opacity: hidden ? 0 : 1 }} accessibilityElementsHidden={view.locked} importantForAccessibility={view.locked ? "no-hide-descendants" : "auto"} pointerEvents={view.locked ? "none" : "auto"}>
      {children}
    </View>
    {view.locked ? <LockScreen message={failed ? t("common.error") : null} onUnlock={() => void authenticate()} onSignOut={() => void signOut()} /> : null}
  </Lock>;
}
