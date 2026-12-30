import { Button, FieldGroup, ListItem, Text, TextInput } from "@expo/ui";
import { useConnectionState, useMutation } from "@freecorps/ember-react-native";
import { useLive } from "../live";
import { COMPOSER_LIMITS } from "@freecorps/mail-email-html/compose";
import { Stack, router, useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { Alert } from "react-native";
import { api, type SavedReply } from "../api";
import { Icons } from "../components/icons";
import { BrandHost } from "../components/native/brand-host";
import { EmptyState, Loading } from "../components/ui";
import { useI18n } from "../i18n";
import { notify } from "../model/undo";
import { useColors } from "../theme";

export default function SavedReplies() {
  const { t } = useI18n();
  const { mailbox, id } = useLocalSearchParams<{ mailbox?: string; id?: string }>();
  const { online } = useConnectionState();
  const me = useLive(api.inbox.me, {});
  const boxes = useLive(api.inbox.mailboxes, {});
  const allowed = boxes?.some((box) => box.name === mailbox);
  const replies = useLive(api.inbox.savedReplies, mailbox && allowed ? { mailbox } : "skip");
  const open = (name: string, key?: string) =>
    router.push({ pathname: "/saved-replies", params: { mailbox: name, ...(key ? { id: key } : {}) } });
  const selected = replies?.find((r) => r._id === id);
  const loading = !me || !boxes || (allowed && !replies);
  return <>
    <Stack.Screen options={{ title: t("compose.savedReplies") }} />
    {loading ? online ? <Loading /> : <EmptyState icon={Icons.offline} title={t("common.offline")} /> :
      mailbox && (!allowed || (id && id !== "new" && !selected)) ? <EmptyState icon={Icons.error} title={t("common.error")} /> :
      <BrandHost style={{ flex: 1 }}>
        <FieldGroup>
          {!mailbox ? <FieldGroup.Section>
            {boxes.map((b) => <ListItem key={b.name} onPress={() => open(b.name)}><Text>{b.address}</Text></ListItem>)}
          </FieldGroup.Section> : !id ? <FieldGroup.Section title={mailbox}>
            <Button variant="text" label={t("saved.add")} onPress={() => open(mailbox, "new")} />
            {replies?.map((r) => <ListItem key={r._id} supportingText={r.text.slice(0, 80)} onPress={() => open(mailbox, r._id)}>
              <Text>{r.title}</Text>
            </ListItem>)}
          </FieldGroup.Section> : <Editor mailbox={mailbox} reply={selected} editable={!selected || me.admin || selected.createdBy === me.userId} />}
        </FieldGroup>
      </BrandHost>}
  </>;
}

function Editor({ mailbox, reply, editable }: { mailbox: string; reply?: SavedReply; editable: boolean }) {
  const { t } = useI18n();
  const c = useColors();
  const { online } = useConnectionState();
  const save = useMutation(api.inbox.saveSavedReply);
  const remove = useMutation(api.inbox.deleteSavedReply);
  const [title, setTitle] = useState(reply?.title ?? "");
  const [text, setText] = useState(reply?.text ?? "");
  const [busy, setBusy] = useState(false);
  const valid = title.trim() && text.trim() && title.length <= COMPOSER_LIMITS.title && text.length <= COMPOSER_LIMITS.text;
  const submit = async (deleting: boolean) => {
    if (busy || !online || !editable) return;
    setBusy(true);
    try {
      if (deleting && reply) await remove({ id: reply._id });
      else await save({ mailbox, title, text, ...(reply ? { id: reply._id } : {}) });
      router.back();
    } catch {
      notify(t("common.error"));
      setBusy(false);
    }
  };
  // Preserve the HTML variant of templates from other clients.
  if (!editable || reply?.bodyHtml) return <FieldGroup.Section title={title}><Text>{text}</Text></FieldGroup.Section>;
  return <FieldGroup.Section title={mailbox}>
    <TextInput defaultValue={reply?.title ?? ""} placeholder={t("saved.title")} accessibilityLabel={t("saved.title")} onChangeText={setTitle} />
    <TextInput multiline numberOfLines={5} defaultValue={reply?.text ?? ""} placeholder={t("saved.text")} accessibilityLabel={t("saved.text")} onChangeText={setText} />
    <Button variant="filled" label={t("common.done")} disabled={!online || busy || !valid} onPress={() => void submit(false)} />
    {reply ? <Button variant="text" disabled={!online || busy} onPress={() => Alert.alert(t("saved.delete"), reply.title, [
      { text: t("common.cancel"), style: "cancel" },
      { text: t("saved.delete"), style: "destructive", onPress: () => void submit(true) },
    ])}><Text textStyle={{ color: c.dangerText }}>{t("saved.delete")}</Text></Button> : null}
  </FieldGroup.Section>;
}
