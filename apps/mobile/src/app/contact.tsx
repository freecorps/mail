import { useState } from "react";
import type { SearchCursor } from "@freecorps/mail-core";
import { FlatList } from "react-native";
import { ListItem, Text } from "@expo/ui";
import { useConnectionState, useQuerySnapshot } from "@freecorps/ember-react-native";
import { Stack, useLocalSearchParams } from "expo-router";
import { api } from "../api";
import { Icons } from "../components/icons";
import { BrandHost } from "../components/native/brand-host";
import { EmptyState, Loading, NativeButton } from "../components/ui";
import { useI18n } from "../i18n";
import { formatFull } from "../lib/format";
import { openThread } from "../navigation";

export default function ContactHistory() {
  const { threadId } = useLocalSearchParams<{ threadId: string }>();
  const { t, locale, clock24 } = useI18n();
  const { online } = useConnectionState();
  const detail = useQuerySnapshot(api.inbox.thread, { threadId });
  const contact = detail.value?.thread.contact.toLowerCase();
  const [history, setHistory] = useState<{ key: string; pages: SearchCursor[] }>({ key: "", pages: [] });
  const key = JSON.stringify([threadId, contact]);
  const pages = history.key === key ? history.pages : [];
  const after = pages.at(-1);
  const hits = useQuerySnapshot(api.inbox.searchPage, contact ? { query: "", contact, ...(after ? { after } : {}) } : "skip");
  const rows = hits.value?.page.filter((hit) => hit.threadId !== threadId);
  const next = hits.value?.after;
  return <>
    <Stack.Screen options={{ title: t("thread.history") }} />
    {hits.status === "error" || detail.status === "error" ? <EmptyState title={t("common.error")} icon={Icons.error} /> :
      detail.value && !contact ? <EmptyState icon={Icons.account} title={t("folders.empty")} /> :
      !rows ? online ? <Loading /> : <EmptyState title={t("common.offline")} icon={Icons.offline} /> :
      <FlatList data={rows} keyExtractor={(item) => item.threadId} contentInsetAdjustmentBehavior="automatic"
        ListHeaderComponent={pages.length ? <NativeButton label={t("folders.previous")} onPress={() => setHistory({ key, pages: pages.slice(0,-1) })} /> : undefined}
        ListFooterComponent={next ? <NativeButton label={t("folders.scan")} onPress={() => setHistory({ key, pages: [...pages, next] })} /> : undefined}
        ListEmptyComponent={next ? undefined : <EmptyState icon={Icons.account} title={t("folders.empty")} />}
        renderItem={({item}) => <BrandHost matchContents={{ vertical: true }}>
          <ListItem supportingText={item.mailbox+" · "+formatFull(item.at,locale,clock24)} onPress={() => openThread(item.threadId,item.mailbox)}>
            <Text>{item.subject || t("threads.noSubject")}</Text>
          </ListItem>
        </BrandHost>} />}
  </>;
}
