// One native host per current entry. Unmounting it ends the snackbar at the undo store's deadline.
import { SnackbarHost, type SnackbarHostRef } from "@expo/ui/jetpack-compose";
import { useEffect, useRef } from "react";
import { StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useI18n } from "../../i18n";
import { createShowOnce, undoStore, useUndo } from "../../model/undo";
import { BrandHost as Host } from "./brand-host";
import type { UndoBannerProps } from "./types";

/** The Material navigation bar (or, in Edit mode, the bottom toolbar) it sits above. */
const BAR = 80;

export function useSnackbarShowing() {
  return useUndo() !== null;
}

export function UndoBanner(_: UndoBannerProps) {
  const entry = useUndo();
  const { t } = useI18n();
  const host = useRef<SnackbarHostRef>(null);
  const insets = useSafeAreaInsets();
  // Each entry shows once: a snackbar can't be taken back, so re-running for the same entry (a language change gives a
  // new `t`) would queue a second one. `t` is read through a ref for the action label of the next entry.
  const once = useRef(createShowOnce()).current;
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);
  useEffect(() => {
    if (!entry || !host.current || !once(entry.id)) return;
    host.current
      .showSnackbar({ message: entry.message, ...(entry.undo ? { actionLabel: tRef.current("undo.action") } : {}), duration: "indefinite" })
      .then((r) => {
        if (r === "actionPerformed") undoStore.undo(entry.id);
        else undoStore.dismiss(entry.id);
      })
      .catch(() => {});
  }, [entry, once]);
  if (!entry) return null;
  return (
    <View pointerEvents="box-none" style={[styles.wrap, { bottom: insets.bottom + BAR }]}>
      <Host key={entry.id} matchContents={{ vertical: true }} style={styles.host}>
        <SnackbarHost ref={host} />
      </Host>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { position: "absolute", left: 0, right: 0 },
  host: { width: "100%" },
});
