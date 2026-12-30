// The selected list can be just one mailbox. Today always spans all accessible mailboxes.
import { FieldGroup, ListItem, Text } from "@expo/ui";
import { useQuerySnapshot } from "@freecorps/ember-react-native";
import { TODAY_ROWS, WAITING_SCAN, staleWaiting } from "@freecorps/mail-core/today";
import { router } from "expo-router";
import { useEffect, useState } from "react";
import { api, type InboxView, type Thread } from "../api";
import { useI18n } from "../i18n";
import { badge, useViewCounts } from "../model/threads";
import { useColors } from "../theme";
import { BrandHost } from "./native/brand-host";

export function TodayPane({ onOpen }: { onOpen: (id: string) => void }) {
  const { t } = useI18n();
  const c = useColors();
  const counts = useViewCounts();
  const mine = useQuerySnapshot(api.inbox.view, { view: "assigned", limit: TODAY_ROWS + 1 });
  const waiting = useQuerySnapshot(api.inbox.view, { view: "waiting", limit: WAITING_SCAN });
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  const due = staleWaiting(waiting.value?.page ?? [], now);
  const show = (view: InboxView) => router.push({ pathname: "/view/[view]", params: { view } });
  const secondary = (label: string) => <Text textStyle={{ color: c.secondaryText }}>{label}</Text>;
  const section = (view: "assigned" | "waiting", rows: Thread[], snapshot: typeof mine) => {
    const more = rows.length > TODAY_ROWS || (snapshot.value && (!snapshot.value.isDone || snapshot.value.partial));
    return (
      <FieldGroup.Section title={view === "assigned" ? t("views.assigned") : t("today.overdue")}>
        {rows.slice(0, TODAY_ROWS).map((row) => (
          <ListItem key={row._id} onPress={() => onOpen(row._id)} supportingText={secondary(row.contactName || row.contact)}>
            <Text>{row.subject.trim() || t("threads.noSubject")}</Text>
          </ListItem>
        ))}
        {!rows.length && !more ? (
          <ListItem>{secondary(snapshot.status === "error" ? t("common.error") : snapshot.value ? t("today.empty") : t("common.loading"))}</ListItem>
        ) : null}
        {more ? <ListItem onPress={() => show(view)}><Text>{t("today.more")}</Text></ListItem> : null}
      </FieldGroup.Section>
    );
  };
  return (
    <BrandHost style={{ flex: 1 }}>
      <FieldGroup>
        <FieldGroup.Section title={t("today.title")}>
          {(["unread", "assigned", "waiting", "snoozed"] as const).map((view) => {
            const count = counts?.[view];
            return (
              <ListItem key={view} onPress={() => show(view)} trailing={secondary(count ? badge(view === "unread" ? count.unread : count.threads, count.capped) : "–")}>
                <Text>{t(`views.${view}`)}</Text>
              </ListItem>
            );
          })}
        </FieldGroup.Section>
        {section("assigned", mine.value?.page ?? [], mine)}
        {section("waiting", due, waiting)}
      </FieldGroup>
    </BrandHost>
  );
}
