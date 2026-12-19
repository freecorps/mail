// The Caixas tab home, like Mail.app's mailbox list: a "Views" section (all mailboxes, assigned to me, unread,
// waiting: apps/api `inbox:view`) and a "Mailboxes" section (icon, name, the address as subtitle, unread count), as a
// native grouped list (SwiftUI Form / Material 3 list). Compose: a navigation bar button on iOS, a FAB on Android.
// Offline / pending shows as a row of its own.
import { FOLDERS } from "@freecorps/mail-core";
import { FieldGroup, ListItem, Text } from "@expo/ui";
import { BrandHost } from "../components/native/brand-host";
import { router, useIsFocused } from "expo-router";
import type { InboxView, Mailbox, ViewCounts } from "../api";
import { Icons, type IconSpec } from "../components/icons";
import { EmptyState, ListActions, Loading, NativeIcon } from "../components/ui";
import { useI18n } from "../i18n";
import { useShortcuts } from "../keys";
import { useConnectionBanner } from "../model/connection-banner";
import { byMailbox, tagColor } from "../model/tags";
import { badge, useMailboxes, useTagIndex, useViewCounts } from "../model/threads";
import { type, useColors, useTagColors } from "../theme";

const MAILBOX_ICONS: Record<string, IconSpec> = { support: Icons.support, privacy: Icons.privacy };
const mailboxIcon = (b: Mailbox) => (b.personal ? Icons.account : (MAILBOX_ICONS[b.name] ?? Icons.mailbox));

const folderIcons = { starred: Icons.starred, pinned: Icons.pinned, drafts: Icons.compose, scheduled: Icons.scheduled, unassigned: Icons.unassign, sent: Icons.sent, spam: Icons.spam };
const VIEW_ICONS: Record<InboxView, IconSpec> = { all: Icons.viewAll, assigned: Icons.viewAssigned, unread: Icons.viewUnread, waiting: Icons.viewWaiting, snoozed: Icons.snooze };

/**
 * The number beside a view: unread messages for "all" and "unread" (what Mail counts), the threads themselves for
 * "assigned", "waiting" and "snoozed" (a to-do list: they are worked on whether read or not). Nothing when zero.
 */
function viewCount(view: InboxView, counts: ViewCounts | null): string | null {
  const c = counts?.[view];
  if (!c) return null;
  const n = view === "all" || view === "unread" ? c.unread : c.threads;
  return n > 0 ? badge(n, c.capped) : null;
}

/** A tag's number: its unread messages, like a mailbox (its threads are not a to-do list). */
function tagCount(id: string, counts: ViewCounts | null): string | null {
  const c = counts?.tags?.[id];
  const n = c?.unread ?? 0;
  return n > 0 ? badge(n) : null;
}

export function HomeScreen() {
  const c = useColors();
  const { t } = useI18n();
  const vm = useMailboxes();
  const counts = useViewCounts();
  const conn = useConnectionBanner();
  const compose = () => router.push("/compose");
  // ⌘N; ⌘F goes to the search tab (the home has no search bar of its own).
  useShortcuts({ compose, search: () => router.navigate("/search") }, useIsFocused());
  const hue = useTagColors();
  const { tags: allTags } = useTagIndex();
  const order = vm.mailboxes.map((b) => b.name);
  const tags = byMailbox(allTags, order).flatMap((g) => g.tags);
  const manyBoxes = new Set(tags.map((x) => x.mailbox)).size > 1;
  const boxName = (name: string) => {
    const b = vm.mailboxes.find((m) => m.name === name);
    return b ? (b.displayName ?? b.address) : name;
  };

  let body;
  if (vm.status === "loading") body = <Loading />;
  else if (vm.status === "error" && !vm.mailboxes.length) body = <EmptyState icon={Icons.error} title={t("common.error")} body={vm.error?.message} />;
  else if (!vm.mailboxes.length) body = <EmptyState icon={Icons.empty} title={t("mailboxes.empty")} />;
  else {
    const offline = conn.kind !== null;
    const trailing = (s: string | null) => (s ? <Text textStyle={{ color: c.secondaryText }}>{s}</Text> : undefined);
    body = (
      <BrandHost style={{ flex: 1 }}>
        <FieldGroup>
          <FieldGroup.Section title={t("home.views")}>
            {(["all", "assigned", "unread", "waiting", "snoozed"] as const).map((v) => (
              <ListItem
                key={v}
                onPress={() => router.push({ pathname: "/view/[view]", params: { view: v } })}
                leading={<NativeIcon icon={VIEW_ICONS[v]} color={c.tint} />}
                trailing={trailing(viewCount(v, counts))}
                testID={`view-${v}`}
              >
                <Text>{t(`views.${v}`)}</Text>
              </ListItem>
            ))}
            {FOLDERS.map(kind => <ListItem key={kind} onPress={() => router.push({ pathname: "/folder", params: { kind } })} leading={<NativeIcon icon={folderIcons[kind]} color={c.tint} />}>
              <Text>{t(`folders.${kind}`)}</Text>
            </ListItem>)}
          </FieldGroup.Section>
          <FieldGroup.Section title={t("home.mailboxes")}>
            {vm.mailboxes.map((b) => (
              <ListItem
                key={b.name}
                onPress={() => router.push({ pathname: "/mailbox/[mailbox]", params: { mailbox: b.name, title: b.displayName ?? b.address } })}
                leading={<NativeIcon icon={mailboxIcon(b)} color={c.tint} />}
                // A styled node: @expo/ui's own secondary color for a string subtitle does not resolve on iOS.
                supportingText={<Text textStyle={{ color: c.secondaryText, fontSize: type.subheadline.fontSize }}>{b.address}</Text>}
                trailing={trailing(b.unread > 0 ? badge(b.unread) : null)}
                testID={`mailbox-${b.name}`}
              >
                <Text>{b.displayName ?? b.name}</Text>
              </ListItem>
            ))}
          </FieldGroup.Section>
          {tags.length ? (
            <FieldGroup.Section title={t("home.tags")}>
              {tags.map((x) => (
                <ListItem
                  key={x._id}
                  onPress={() => router.push({ pathname: "/view/[view]", params: { view: "all", tag: x._id, title: x.name } })}
                  leading={<NativeIcon icon={Icons.tagFill} color={hue(tagColor(x.color))} />}
                  // The mailbox only when tags of more than one show here (two "Urgente" otherwise read the same).
                  supportingText={manyBoxes ? <Text textStyle={{ color: c.secondaryText, fontSize: type.subheadline.fontSize }}>{boxName(x.mailbox)}</Text> : undefined}
                  trailing={trailing(tagCount(x._id, counts))}
                  testID={`tag-${x._id}`}
                >
                  <Text>{x.name}</Text>
                </ListItem>
              ))}
            </FieldGroup.Section>
          ) : null}
          {offline ? (
            <FieldGroup.Section>
              <ListItem
                leading={<NativeIcon icon={conn.kind === "pending" ? Icons.pending : Icons.offline} color={c.secondaryText} />}
                supportingText={conn.kind === "offline" && conn.pendingMutations > 0 ? t("banner.pending", { count: conn.pendingMutations }) : undefined}
              >
                <Text textStyle={{ color: c.secondaryText }}>{conn.kind === "offline" ? t("banner.offline") : t("banner.pending", { count: Math.max(1, conn.pendingMutations) })}</Text>
              </ListItem>
            </FieldGroup.Section>
          ) : null}
        </FieldGroup>
      </BrandHost>
    );
  }

  return (
    <>
      {body}
      <ListActions compose={{ label: t("threads.compose"), onPress: compose }} />
    </>
  );
}
