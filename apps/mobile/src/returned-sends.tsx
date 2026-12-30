// Shows the sends that came back refused after a restart (src/model/returned.ts), each in the full composer.
import { router, usePathname } from "expo-router";
import { useEffect, useSyncExternalStore } from "react";
import { Alert } from "react-native";
import { useI18n } from "./i18n";
import { useDeviceLock } from "./lock-context";
import { returned } from "./model/returned";
import { keepUndoneCompose } from "./model/undone-compose";
import { useSession } from "./session";

/** Sheets: a composer never opens over one (it may itself be over another composer). */
const SHEETS = ["/compose", "/when", "/assign", "/tags", "/activity"];

export function ReturnedSends() {
  const { t } = useI18n();
  const { locked } = useDeviceLock();
  const { userId } = useSession();
  const next = useSyncExternalStore(returned.subscribe, returned.get, returned.get).find((r) => r.owner === userId);
  const busy = SHEETS.includes(usePathname()) || locked;
  useEffect(() => {
    if (!next || busy) return;
    returned.remove(next);
    Alert.alert(t(next.notice.title), t(next.notice.body));
    router.push({ pathname: "/compose", params: { ...next.params, restore: keepUndoneCompose(next.compose) } });
  }, [next, busy, t]);
  return null;
}
