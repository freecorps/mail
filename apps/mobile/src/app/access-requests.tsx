import { Button, FieldGroup, Switch, Text } from "@expo/ui";
import { useConnectionState, useMutation } from "@freecorps/ember-react-native";
import { useLive } from "../live";
import { Stack } from "expo-router";
import { useState } from "react";
import { Alert } from "react-native";
import { api, type AccessRequest, type Mailbox } from "../api";
import { Icons } from "../components/icons";
import { BrandHost } from "../components/native/brand-host";
import { EmptyState, Loading } from "../components/ui";
import { useI18n } from "../i18n";
import { notify } from "../model/undo";

export default function AccessRequests() {
  const { t } = useI18n();
  const { online } = useConnectionState();
  const me = useLive(api.inbox.me, {});
  const pending = useLive(api.console.pendingAccess, me?.admin && online ? {} : "skip");
  const boxes = useLive(api.inbox.mailboxes, me?.admin && online ? {} : "skip");
  const shared = boxes?.filter((b) => !b.personal);
  return <>
    <Stack.Screen options={{ title: t("requests.title") }} />
    {!online ? <EmptyState icon={Icons.offline} title={t("common.offline")} /> :
      me && !me.admin ? <EmptyState icon={Icons.error} title={t("common.error")} /> :
      !pending || !shared ? <Loading /> :
      !pending.length ? <EmptyState icon={Icons.account} title={t("requests.empty")} /> :
      <BrandHost style={{ flex: 1 }}>
        <FieldGroup>
          {pending.map((r) => <Request key={JSON.stringify([r.id, r.email])} request={r} boxes={shared} />)}
        </FieldGroup>
      </BrandHost>}
  </>;
}

function Request({ request, boxes }: { request: AccessRequest; boxes: Mailbox[] }) {
  const { t } = useI18n();
  const decide = useMutation(api.console.decideAccess);
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const chosen = boxes.filter((box) => selected.includes(box.name));
  const identity = request.email || request.userId;
  const confirm = (grant: boolean) => {
    const label = t(grant ? "requests.grant" : "requests.decline");
    Alert.alert(label, [identity, ...(grant ? chosen.map((box) => box.address) : [])].join("\n"), [
      { text: t("common.cancel"), style: "cancel" },
      { text: label, style: grant ? "default" : "destructive", onPress: async () => {
        setBusy(true);
        try {
          await decide({ id: request.id, email: request.email, mailboxes: grant ? chosen.map((box) => box.name) : null });
        } catch {
          notify(t("common.error"));
        } finally {
          setBusy(false);
        }
      } },
    ]);
  };
  return <FieldGroup.Section title={identity}>
    {request.name ? <Text>{request.name}</Text> : null}
    {boxes.map(({ name, address }) => <Switch key={name} label={address} value={selected.includes(name)}
      onValueChange={(on) => setSelected((prev) => on ? [...prev, name] : prev.filter((n) => n !== name))} />)}
    <Button label={t("requests.grant")} disabled={busy || !chosen.length} onPress={() => confirm(true)} />
    <Button variant="text" label={t("requests.decline")} disabled={busy} onPress={() => confirm(false)} />
  </FieldGroup.Section>;
}
