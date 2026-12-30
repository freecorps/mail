// The lock screen on iOS: a native window above every sheet and alert (modules/mail-system/ios/LockWindow.swift).
import { useEffect, useLayoutEffect, useRef } from "react";
import { useI18n } from "../../i18n";
import { hideLock, onLock, showLock } from "../../lib/system";
import { useColors } from "../../theme";
import type { LockScreenProps } from "./types";

export function LockScreen(props: LockScreenProps) {
  const { t } = useI18n();
  const { tint } = useColors();
  const last = useRef(props);
  last.current = props;
  const { message } = props;
  useLayoutEffect(() => {
    showLock({ title: t("lock.title"), unlock: t("lock.unlock"), signOut: t("settings.signOut"), signOutConfirm: t("settings.signOutConfirm"), cancel: t("common.cancel"), message, tint });
  }, [t, tint, message]);
  useEffect(() => {
    const offs = [onLock("onLockUnlock", () => last.current.onUnlock()), onLock("onLockSignOut", () => last.current.onSignOut())];
    return () => {
      for (const off of offs) off();
      hideLock();
    };
  }, []);
  return null;
}
