// The lock screen on Android: a Modal is a dialog above the activity, so above every screen the app opens in it. (iOS:
// lock-screen.ios.tsx.)
import { Alert, Modal, View } from "react-native";
import { useI18n } from "../../i18n";
import { useColors } from "../../theme";
import { Icons } from "../icons";
import { EmptyState } from "../ui";
import type { LockScreenProps } from "./types";

export function LockScreen({ message, onUnlock, onSignOut }: LockScreenProps) {
  const { t } = useI18n();
  const c = useColors();
  return (
    <Modal visible animationType="none" presentationStyle="fullScreen" onRequestClose={() => {}}>
      <View style={{ flex: 1, backgroundColor: c.background }} accessibilityViewIsModal>
        <EmptyState
          icon={Icons.lock}
          title={t("lock.title")}
          {...(message ? { body: message } : {})}
          actions={[
            { label: t("lock.unlock"), prominent: true, onPress: onUnlock },
            {
              label: t("settings.signOut"),
              onPress: () =>
                Alert.alert(t("settings.signOut"), t("settings.signOutConfirm"), [
                  { text: t("common.cancel"), style: "cancel" },
                  { text: t("settings.signOut"), style: "destructive", onPress: onSignOut },
                ]),
            },
          ]}
        />
      </View>
    </Modal>
  );
}
