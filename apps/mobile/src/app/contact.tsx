import { FlatList } from "react-native";
import { ListItem, Text } from "@expo/ui";
import { useConnectionState, useQuerySnapshot } from "@freecorps/ember-react-native";
import { Stack, useLocalSearchParams } from "expo-router";
import { api } from "../api";
import { Icons } from "../components/icons";
import { BrandHost } from "../components/native/brand-host";
import { EmptyState, Loading } from "../components/ui";
import { useI18n } from "../i18n";
import { formatFull } from "../lib/format";
import { openThread } from "../navigation";

export default function ContactHistory() {
  const { threadId } = useLocalSearchParams<{ threadId: string }>();
  const { t, locale, clock24 } = useI18n();
  const { online } = useConnectionState();
  const detail = useQuerySnapshot(api.inbox.thread, { threadId });
  const contact = detail.value?.thread.contact.toLowerCase();
  const hits = useQuerySnapshot(api.inbox.search, contact ? { query: contact } : "skip");
  const seen = new Set([threadId]);
  const rows = hits.value?.filter((hit) => {
    if (seen.has(hit.threadId) || hit.from.email.toLowerCase() !== contact) return false;
    seen.add(hit.threadId);
    return true;
  });
  return <>
    <Stack.Screen options={{ title: t("thread.history") }} />
    {hits.status === "error" || detail.status === "error" ? <EmptyState title={t("common.error")} icon={Icons.error} /> :
      !rows ? online ? <Loading /> : <EmptyState title={t("common.offline")} icon={Icons.offline} /> :
      <FlatList data={rows} keyExtractor={(item) => item.threadId} contentInsetAdjustmentBehavior="automatic"
        ListEmptyComponent={<EmptyState icon={Icons.account} title={t("folders.empty")} />}
        renderItem={({item}) => <BrandHost matchContents={{ vertical: true }}>
          <ListItem supportingText={item.mailbox+" · "+formatFull(item.at,locale,clock24)} onPress={() => openThread(item.threadId,item.mailbox)}>
            <Text>{item.subject || t("threads.noSubject")}</Text>
          </ListItem>
        </BrandHost>} />}
  </>;
}
