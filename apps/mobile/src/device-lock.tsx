import * as SecureStore from "expo-secure-store";
import { createContext, use, useEffect, useRef, useState, type ReactNode } from "react";
import { Alert, AppState, Modal, View } from "react-native";
import { Icons } from "./components/icons";
import { EmptyState } from "./components/ui";
import { useI18n } from "./i18n";
import { lockKey, lockState, pickerOpen } from "./model/lock";
import { useSession } from "./session";
import { useColors } from "./theme";

type DeviceLock = { enabled: boolean; locked: boolean; change: (next: boolean) => void };
const Lock = createContext<DeviceLock>({ enabled: false, locked: false, change: () => {} });
export const useDeviceLock = () => use(Lock);

export function DeviceLockProvider({ children }: { children: ReactNode }) {
  const { userId, phase } = useSession();
  if (!userId || phase !== "member") return <>{children}</>;
  return <AccountLock key={userId} storageKey={lockKey(userId)}>{children}</AccountLock>;
}

function AccountLock({ storageKey, children }: { storageKey: string; children: ReactNode }) {
  const { t } = useI18n();
  const { signOut } = useSession();
  const c = useColors();
  const [state] = useState(() => {
    try { return lockState(SecureStore.getItem(storageKey) === "1"); }
    catch { return lockState(true); }
  });
  const [view, setView] = useState(state.snapshot);
  const busy = useRef(false);
  useEffect(() => {
    const sub = AppState.addEventListener("change", (next) => {
      if (next === "active") state.returned(Date.now());
      else if (next !== "background") return;
      else if (process.env.EXPO_OS === "android" && pickerOpen()) state.picking(Date.now());
      else state.background();
      setView(state.snapshot());
    });
    return () => { sub.remove(); state.background(); };
  }, [state]);

  async function authenticate(next?: boolean) {
    if (busy.current) return;
    busy.current = true;
    const at = state.begin();
    try {
      const auth = await import("expo-local-authentication");
      if (next && !(await auth.isEnrolledAsync())) return Alert.alert(t("lock.enroll"));
      const result = await auth.authenticateAsync({ promptMessage: t("lock.unlock"), cancelLabel: t("common.cancel"), biometricsSecurityLevel: "strong" });
      if (!result.success || at !== state.begin()) return;
      if (next !== undefined) SecureStore.setItem(storageKey, next ? "1" : "0", { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY });
      if (state.authenticated(at, next)) setView(state.snapshot());
    } catch {
      Alert.alert(t("common.error"));
    } finally {
      busy.current = false;
    }
  }

  return <Lock value={{ ...view, change: (next) => void authenticate(next) }}>
    <View style={{flex:1}} accessibilityElementsHidden={view.locked} importantForAccessibility={view.locked ? "no-hide-descendants" : "auto"} pointerEvents={view.locked ? "none" : "auto"}>
      {children}
    </View>
    {view.locked ? <Modal visible animationType="none" presentationStyle="fullScreen" onRequestClose={() => {}}>
      <View style={{flex:1, backgroundColor:c.background}} accessibilityViewIsModal>
        <EmptyState icon={Icons.lock} title={t("lock.title")} actions={[
          { label:t("lock.unlock"), prominent:true, onPress:()=>void authenticate() },
          { label:t("settings.signOut"), onPress:()=>Alert.alert(t("settings.signOut"),t("settings.signOutConfirm"),[
            {text:t("common.cancel"),style:"cancel"},
            {text:t("settings.signOut"),style:"destructive",onPress:()=>void signOut()},
          ]) },
        ]} />
      </View>
    </Modal> : null}
  </Lock>;
}
