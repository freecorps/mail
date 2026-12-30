import { useState } from "react";
import { FlatList } from "react-native";
import { ListItem, Text } from "@expo/ui";
import { Stack, router, useLocalSearchParams } from "expo-router";
import { useConnectionState, useQuerySnapshot } from "@freecorps/ember-react-native";
import { FOLDERS, draftRows, type FolderCursor, type FolderRow, type MailFolder } from "@freecorps/mail-core";
import { api, type Draft } from "../api";
import { BrandHost } from "../components/native/brand-host";
import { EmptyState, Loading, NativeButton } from "../components/ui";
import { Icons } from "../components/icons";
import { useI18n } from "../i18n";
import { formatFull } from "../lib/format";
import { openThread } from "../navigation";

function resume(d: Draft) {
  const params = d.kind === "forward" && d.threadId && d.messageId ? { forwardThread: d.threadId, forwardMessage: d.messageId }
    : d.threadId ? { threadId: d.threadId, mode: d.kind } : { draftId: d._id };
  router.push({ pathname: "/compose", params });
}

type Row = FolderRow | ReturnType<typeof draftRows<Draft>>[number];

export default function FolderScreen() {
  const { kind } = useLocalSearchParams<{ kind: MailFolder }>();
  const { t, locale, clock24 } = useI18n();
  const { online } = useConnectionState();
  const [limit, setLimit] = useState(30);
  const [pages, setPages] = useState<FolderCursor[]>([]);
  const after = pages.at(-1);
  const folder = FOLDERS.includes(kind) ? kind : "drafts";
  const drafts = useQuerySnapshot(api.inbox.drafts, folder === "drafts" ? {} : "skip");
  const list = useQuerySnapshot(api.inbox.folder, folder === "drafts" ? "skip" : { kind: folder, limit, ...(after ? { after } : {}) });
  const result = folder === "drafts" ? drafts : list;
  const rows = folder === "drafts" ? draftRows(drafts.value ?? []) : list.value?.rows ?? [];
  const next = list.value?.after;
  return <>
    <Stack.Screen options={{ title: t(`folders.${folder}`) }} />
    {result.status === "error" ? <EmptyState icon={Icons.error} title={t("common.error")} /> :
      !result.value ? online ? <Loading /> : <EmptyState icon={Icons.offline} title={t("common.offline")} /> :
      <FlatList<Row> data={rows} keyExtractor={r => r.id} contentInsetAdjustmentBehavior="automatic"
        ListEmptyComponent={next ? <></> : <EmptyState icon={Icons.mailbox} title={t("folders.empty")} />}
        renderItem={({ item }) => <BrandHost matchContents={{vertical:true}}>
          <ListItem onPress={() => "draft" in item ? resume(item.draft) : openThread(item.threadId, item.mailbox)}
            supportingText={<Text>{`${item.mailbox} · ${formatFull(item.at, locale, clock24)}`}</Text>}>
            <Text>{item.subject || t("compose.draftUntitled")}</Text>
          </ListItem>
        </BrandHost>}
        ListFooterComponent={<>
          {pages.length ? <NativeButton label={t("folders.previous")} onPress={() => setPages(p => p.slice(0,-1))} /> : null}
          {list.value?.more ? <NativeButton label={t(next ? "folders.scan" : "folders.more")} onPress={() => next ? setPages(p => [...p,next]) : setLimit(limit + 30)} /> : null}
        </>}
      />}
  </>;
}
