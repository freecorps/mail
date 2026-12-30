// A list of conversations: one mailbox, a view across the member's mailboxes, or search across all of them. A
// virtualized list (FlatList) of rows (D2: unread dot, neutral monogram, status as small glyphs). A tap opens the
// thread (on the root stack, without the tab bar); long-press shows the system context menu over a preview of the
// thread (iOS) / a Material menu (Android); swipes run the actions picked in Settings (read, archive, assign); Edit mode
// selects several rows for a bottom toolbar (archive, read/unread, assign). Pull to refresh resyncs the Ember client;
// archiving offers "Desfazer". The chrome follows the platform: on iOS the filter menu, "Editar" and compose in the
// navigation bar and the header search bar; on Android FilterChips, a select action in the top app bar and a FAB.
// A wide window (iPad, a large Android screen) shows the list and the selected conversation side by side: a tap selects
// (highlighted), the detail pane shows it (ThreadPane), J/K and the arrows move the selection.
import { inSteps } from "@freecorps/mail-core";
import { useMutation } from "@freecorps/ember-react-native";
import { router, Stack, useIsFocused, useLocalSearchParams, useNavigation } from "expo-router";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BackHandler, FlatList, Pressable, RefreshControl, StyleSheet, useWindowDimensions, View, type ListViewToken } from "react-native";
import type { SearchBarCommands } from "react-native-screens";
import Animated, { FadeIn, FadeOut, LinearTransition } from "react-native-reanimated";
import { api, INBOX_VIEWS, type InboxView, type Tag, type ThreadStatus } from "../api";
import { Icons, Symbol, useToolbarIcon } from "../components/icons";
import { SwipeGroupProvider, SwipeRow, useSwipeGroup, type SwipeAction } from "../components/swipe-row";
import { TodayPane } from "../components/today-pane";
import { SplitLayout } from "../components/split-layout";
import { SkeletonRows, textInset, ThreadRowContent } from "../components/thread-row";
import { ConnectionBanner, EmptyState, ListActions, ListFilters, NativeButton, RowMenu, Separator, ThemedText } from "../components/ui";
import type { RowMenuAction } from "../components/native";
import { refreshNow } from "../ember";
import { useI18n, type I18n } from "../i18n";
import { displaySubject, formatWhen } from "../lib/format";
import { haptics } from "../lib/haptics";
import { hideTabBar } from "../model/chrome";
import { actionable, archivable, bulkReadTarget, keepsArchived, keepsSnoozed, keepsSpam, pruneSelection, spammable, spamTarget, swipeKinds, toggleSelected, type ListPrefs, type SwipeKind } from "../model/list-actions";
import { filterLabelKey, filtersFor, useDebounced, useMailboxes, useTagIndex, useThreadList, type ListSource, type ThreadFilter, type ThreadRow } from "../model/threads";
import { useSnooze } from "../model/snooze";
import { threadTags } from "../model/tags";
import { formatLater, type LaterChoice } from "../lib/when";
import { setThreadOrder } from "../model/thread-order";
import { isSharedDomainRefusal } from "../model/senders";
import { notify, offerUndoArchive, undoStore } from "../model/undo";
import { deviceTimeZone, useListPrefs } from "../prefs";
import { useKeyStill, useShortcuts } from "../keys";
import { afterListChange, leaveFrom, listEndInset, paneLayout, stepFrom } from "../model/split";
import { ThreadPane, type ThreadHost } from "./ThreadScreen";
import { disabledTint, EASE_IN_OUT, EASE_OUT, motion, screenEdge, spacing, type Palette, useColors } from "../theme";

/** Route: `/mailbox/[mailbox]` (one mailbox). */
export function MailboxThreadsScreen() {
  const { mailbox, title } = useLocalSearchParams<{ mailbox: string; title?: string }>();
  // A link from a widget or a notification carries only the name: the title is the mailbox's own once it is known.
  const { mailboxes } = useMailboxes();
  const box = mailboxes.find((b) => b.name === mailbox);
  return <ThreadsScreen source={{ mailbox }} title={title ?? (box ? box.displayName?.trim() || box.address : mailbox)} />;
}

/** Route: `/view/[view]` (a view across the member's mailboxes). */
export function ViewThreadsScreen() {
  const { view, tag, title } = useLocalSearchParams<{ view: string; tag?: string; title?: string }>();
  const { t } = useI18n();
  const v: InboxView = (INBOX_VIEWS as readonly string[]).includes(view) ? (view as InboxView) : "all";
  // `tag`: one tag's conversations (from the home's Etiquetas), titled with the tag's name (a link without one: the
  // tag's name once the tags are known).
  // While the tags load, a link without a title says "Etiquetas", not the view's name it would then replace.
  const { index, loading } = useTagIndex();
  const tagName = tag ? (title ?? index.get(tag)?.name ?? (loading ? t("tags.title") : undefined)) : undefined;
  return <ThreadsScreen source={{ view: v, ...(tag ? { tag } : {}) }} title={tagName ?? t(`views.${v}`)} />;
}

/** The "Minhas" tab: assigned to me. */
export function MineScreen() {
  const { t } = useI18n();
  return <ThreadsScreen source={{ view: "assigned" }} title={t("tabs.mine")} />;
}

/** The search tab: every mailbox, search only (its search bar joins the tab bar on iOS 26). */
export function SearchScreen() {
  const { t } = useI18n();
  return <ThreadsScreen source={{ view: "all" }} title={t("search.title")} searchOnly />;
}

/** Row operations, stable across renders so memoized rows only re-render for their own data. */
interface RowOps {
  t: I18n["t"];
  c: Palette;
  prefs: ListPrefs;
  /** The list still shows a thread after it is archived (the swipe springs back instead of sliding out). */
  keepsArchived: boolean;
  canAssign(row: ThreadRow): boolean;
  /** The list still shows a thread after it is snoozed ("Adiadas"). */
  keepsSnoozed: boolean;
  /** The list still shows a thread after it moves to Spam or out of it ("Todas"). */
  keepsSpam: boolean;
  tagIndex: ReadonlyMap<string, Tag>;
  snoozeAt(row: ThreadRow, until: number): void;
  /** The snooze sheet (presets and the date picker; `custom`: straight to the picker). */
  askSnooze(row: ThreadRow, custom?: boolean): void;
  snoozeChoices(): LaterChoice[];
  tags(row: ThreadRow): void;
  toggleRead(row: ThreadRow): void;
  archive(rows: ThreadRow[]): void;
  unarchive(row: ThreadRow): void;
  assign(rows: ThreadRow[]): void;
  /** To Spam (Desfazer puts them back), or out of it when every one is spam already. */
  spam(rows: ThreadRow[]): void;
  /**
   * To Spam and the sender blocked, by address or by their whole (registrable) domain: their next mail goes to Spam
   * too (Desfazer removes the rule). A free-mail domain or ours is refused by the server: the toast says so.
   */
  blockSender(row: ThreadRow, how?: "address" | "domain"): void;
}

/** Rows closing an archived row's gap (or making room): on-screen movement, ease-in-out. Off with Reduce Motion. */
const ROW_LAYOUT = LinearTransition.duration(motion.base).easing(EASE_IN_OUT);
/**
 * The first answer replacing the skeleton: the placeholder fades out over the rows, an empty or error state fades in
 * (opacity only, so it holds with Reduce Motion), so the first load does not cut.
 */
const SKELETON_OUT = FadeOut.duration(motion.fast).easing(EASE_OUT);
const STATE_IN = FadeIn.duration(motion.base).easing(EASE_OUT);

export function ThreadsScreen({ source, title, searchOnly = false }: { source: ListSource; title: string; searchOnly?: boolean }) {
  const c = useColors();
  const { t, locale, clock24 } = useI18n();
  const prefs = useListPrefs();
  const filters = searchOnly ? [] : filtersFor(source);
  const [picked, setFilter] = useState<ThreadFilter>("all");
  const filter = filters.includes(picked) ? picked : "all";
  const [query, setQuery] = useState("");
  const debounced = useDebounced(query, 250);
  const vm = useThreadList({ ...source, filter, query: debounced, searchOnly } as ListSource & { filter: ThreadFilter; query: string; searchOnly: boolean });
  const markRead = useMutation(api.inbox.markRead);
  const markUnread = useMutation(api.inbox.markUnread);
  const bulkStatus = useMutation(api.inbox.bulkSetStatus);
  const bulkRead = useMutation(api.inbox.bulkMarkRead);
  const setStatus = useMutation(api.inbox.setStatus);
  const reportSpam = useMutation(api.inbox.reportSpam);
  const notSpam = useMutation(api.inbox.notSpam);
  const removeRule = useMutation(api.inbox.removeSenderRule);
  const setRule = useMutation(api.inbox.setSenderRule);
  const { mailboxes } = useMailboxes();
  const { index: tagIndex } = useTagIndex();
  const snoozer = useSnooze();
  const group = useSwipeGroup();
  const showRows = !searchOnly || vm.searching;
  const android = process.env.EXPO_OS === "android";

  // In your own (personal) mailbox there is nobody to assign to.
  const personal = useMemo(() => new Set(mailboxes.filter((b) => b.personal).map((b) => b.name)), [mailboxes]);
  const keeps = keepsArchived(source, filter);

  // Rows acted on from the list (archive, snooze, unarchive): if the pane shows one and it leaves, the pane moves on.
  const acted = useRef(new Set<string>());
  const ops = useMemo<RowOps>(() => {
    const quiet = (p: Promise<unknown>) => void p.catch(() => {});
    const mark = (ids: readonly string[]) => {
      for (const id of ids) acted.current.add(id);
    };
    return {
      t,
      c,
      prefs,
      keepsArchived: keeps,
      keepsSnoozed: keepsSnoozed(source),
      keepsSpam: keepsSpam(source, filter),
      tagIndex,
      canAssign: (row) => !personal.has(row.mailbox),
      snoozeAt: (row, until) => (mark([row.threadId]), snoozer.run([{ threadId: row.threadId, until: row.snoozedUntil }], until)),
      // Marked once a time is picked (`then` runs in the same tick as the snooze, before the list re-renders): a
      // cancelled sheet leaves nothing behind.
      askSnooze: (row, custom) => snoozer.ask([{ threadId: row.threadId, until: row.snoozedUntil }], { ...(custom ? { custom } : {}), then: () => mark([row.threadId]) }),
      snoozeChoices: snoozer.choices,
      tags: (row) => router.push({ pathname: "/tags", params: { threadId: row.threadId, mailbox: row.mailbox } }),
      toggleRead: (row) => quiet(row.unread ? markRead({ threadId: row.threadId }) : markUnread({ threadId: row.threadId })),
      archive: (rows) => {
        const records = archivable(rows);
        mark(records.map((r) => r.threadId));
        if (records.length > 1) quiet(inSteps(records.map((r) => r.threadId), (threadIds) => bulkStatus({ threadIds, status: "closed" })));
        else for (const r of records) quiet(setStatus({ threadId: r.threadId, status: "closed" }));
        offerUndoArchive(t("undo.archived", { count: records.length }), records, (threadId, status) => quiet(setStatus({ threadId, status })));
      },
      unarchive: (row) => (mark([row.threadId]), quiet(setStatus({ threadId: row.threadId, status: "open" }))),
      spam: (rows) => {
        const ok = rows.filter(actionable);
        if (spamTarget(ok) === "notSpam") {
          mark(ok.map((r) => r.threadId));
          const done = ok.map((r) => notSpam({ threadId: r.threadId, unblock: true }).catch(() => null));
          // Desfazer: back to Spam, and the blocking rules "Não é spam" removed are set again.
          undoStore.show(t("undo.notSpam", { count: ok.length }), () => {
            for (const r of ok) quiet(setStatus({ threadId: r.threadId, status: "spam" }));
            void Promise.all(done).then((rs) => {
              for (const x of rs) for (const rule of x?.rules ?? []) quiet(setRule(rule));
            });
          });
          return;
        }
        const records = spammable(ok);
        mark(records.map((r) => r.threadId));
        for (const r of records) quiet(reportSpam({ threadId: r.threadId }));
        offerUndoArchive(t("undo.spam", { count: records.length }), records, (threadId, status) => quiet(setStatus({ threadId, status })));
      },
      blockSender: (row, how = "address") => {
        if (!actionable(row)) return;
        const before = row.status as ThreadStatus;
        mark([row.threadId]);
        reportSpam({ threadId: row.threadId, block: how })
          .then((r) => {
            const pattern = r.rule?.pattern;
            if (!pattern) return;
            undoStore.show(t("spam.blocked", { pattern }), () => {
              quiet(removeRule({ mailbox: row.mailbox, pattern }));
              if (before !== "spam") quiet(setStatus({ threadId: row.threadId, status: before }));
            });
          })
          .catch((e: unknown) => notify(how === "domain" && isSharedDomainRefusal(e) ? t("spam.domainShared") : t("common.error")));
      },
      assign: (rows) => {
        const first = rows[0];
        if (!first || rows.some((r) => r.mailbox !== first.mailbox)) return;
        const current = rows.length === 1 ? (first.assignee ?? "") : "";
        router.push({ pathname: "/assign", params: { threadId: first.threadId, threadIds: rows.map((r) => r.threadId).join(","), mailbox: first.mailbox, current } });
      },
    };
  }, [t, c, prefs, keeps, personal, markRead, markUnread, bulkStatus, setStatus, reportSpam, notSpam, removeRule, setRule, source, filter, tagIndex, snoozer]);

  // ---- Edit mode -------------------------------------------------------------------------------------------------
  const [editing, setEditing] = useState(false);
  const [picks, setPicks] = useState<Set<string>>(() => new Set());
  const selected = useMemo(() => pruneSelection(picks, vm.rows), [picks, vm.rows]);
  const selectedRows = useMemo(() => vm.rows.filter((r) => selected.has(r.threadId)), [vm.rows, selected]);
  const selectable = useMemo(() => vm.rows.filter(actionable), [vm.rows]);
  const allSelected = selectable.length > 0 && selected.size === selectable.length;
  const startEditing = useCallback(() => {
    group.closeAll();
    setPicks(new Set());
    setEditing(true);
  }, [group]);
  const stopEditing = useCallback(() => {
    setEditing(false);
    setPicks(new Set());
  }, []);
  const toggle = useCallback((threadId: string) => setPicks((p) => toggleSelected(p, threadId)), []);
  // iOS: the tab bar gives way to the edit toolbar (Android keeps it: its actions are in the contextual top bar).
  // Android's Back leaves Edit mode first.
  useEffect(() => (editing && process.env.EXPO_OS === "ios" ? hideTabBar() : undefined), [editing]);
  useEffect(() => {
    if (!editing) return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => (stopEditing(), true));
    return () => sub.remove();
  }, [editing, stopEditing]);
  const bulk = (fn: () => void) => () => {
    fn();
    haptics.light();
    stopEditing();
  };
  const readTarget = bulkReadTarget(selectedRows);
  const oneMailbox = selectedRows.length > 0 && selectedRows.every((r) => r.mailbox === selectedRows[0]!.mailbox);
  const canBulkAssign = oneMailbox && ops.canAssign(selectedRows[0]!);

  // The conversation opened from here steps through these rows with its previous / next arrows.
  const focused = useIsFocused();
  useEffect(() => {
    if (focused && showRows) setThreadOrder(vm.rows.filter((r) => !r.pending).map((r) => ({ threadId: r.threadId, mailbox: r.mailbox })));
  }, [focused, showRows, vm.rows]);

  // ---- Split (wide window) ---------------------------------------------------------------------------------------
  const { width } = useWindowDimensions();
  const layout = paneLayout(width);
  const split = layout.split;
  const openable = useMemo(() => (showRows ? vm.rows.filter((r) => !r.pending) : []), [showRows, vm.rows]);
  const [current, setCurrent] = useState<string | null>(null);
  // A new list (another filter, a search) starts with nothing open; a conversation acted on that left this one passes
  // the selection to its neighbor, one that left otherwise (read in "Não lidas") stays open (`afterListChange`).
  useEffect(() => setCurrent(null), [filter, debounced, searchOnly]);
  const shown = useRef(openable);
  const rowsRef = useRef(openable);
  useEffect(() => {
    rowsRef.current = openable;
    if (vm.status !== "ready") return;
    const before = shown.current;
    shown.current = openable;
    setCurrent((cur) => afterListChange(before, openable, cur, acted.current));
  }, [openable, vm.status]);
  // The list the open conversation was last seen in: once it is kept open off the list, the pane's next and J/K go on
  // from where it was.
  const where = useRef<readonly ThreadRow[] | null>(null);
  useEffect(() => {
    if (current && openable.some((r) => r.threadId === current)) where.current = openable;
  }, [current, openable]);
  const paneHost = useMemo<ThreadHost>(
    () => ({
      pane: true,
      leave: () => setCurrent((cur) => (cur ? (leaveFrom(rowsRef.current, where.current, cur)?.threadId ?? null) : null)),
      go: (to) => {
        acted.current.clear();
        setCurrent(to.threadId);
      },
    }),
    [],
  );
  const open = useCallback((row: ThreadRow) => {
    acted.current.clear();
    setCurrent(row.threadId);
  }, []);
  const listRef = useRef<FlatList<ThreadRow>>(null);
  const visible = useRef(new Set<string>());
  const onViewable = useRef(({ viewableItems }: { viewableItems: ListViewToken[] }) => {
    visible.current = new Set(viewableItems.map((v) => (v.item as ThreadRow).threadId));
  }).current;
  // J/K and the arrows: the next row, scrolled into view without animation (nothing the keyboard does animates).
  const move = (dir: 1 | -1) => {
    const to = stepFrom(openable, where.current, current, dir);
    if (!to) return;
    acted.current.clear();
    setCurrent(to.threadId);
    const index = vm.rows.findIndex((r) => r.threadId === to.threadId);
    if (index >= 0 && !visible.current.has(to.threadId)) listRef.current?.scrollToIndex({ index, animated: false, viewPosition: 0.5 });
  };
  const search = useRef<SearchBarCommands>(null);
  const navigation = useNavigation();
  useShortcuts(
    {
      compose: !searchOnly && (() => compose()),
      search: () => search.current?.focus(),
      // Edit mode owns the keys like it owns taps: no moving the pane's selection, and Esc leaves it first.
      next: split && !editing && (() => move(1)),
      previous: split && !editing && (() => move(-1)),
      close: editing ? stopEditing : split && current ? () => setCurrent(null) : navigation.canGoBack() && (() => navigation.goBack()),
    },
    focused,
  );

  // ---- Pull to refresh -------------------------------------------------------------------------------------------
  // Right after a hardware shortcut (E archives the open conversation), rows close the gap in place.
  const still = useKeyStill();
  const [refreshing, setRefreshing] = useState(false);
  const onRefresh = useCallback(() => {
    setRefreshing(true);
    void refreshNow().finally(() => setRefreshing(false));
  }, []);

  const filterProps = {
    filters: filters.map((f) => ({ value: f, label: t(filterLabelKey(source, f)) })),
    value: filter,
    onChange: setFilter,
    label: t("threads.filterMenu"),
  };
  const compose = () => router.push({ pathname: "/compose", params: source.mailbox ? { mailbox: source.mailbox } : {} });

  const now = Date.now();
  const zone = deviceTimeZone();
  const header = (
    <View>
      <ConnectionBanner />
      {searchOnly && !vm.searching ? <View style={styles.note}><ThemedText variant="footnote" tone="secondary">{t("threads.operators")}</ThemedText></View> : null}
      {vm.searchPrev ? <NativeButton label={t("folders.previous")} onPress={vm.searchPrev} /> : null}
      {vm.searchNext ? <NativeButton label={t("folders.scan")} onPress={vm.searchNext} /> : null}
      {!vm.searching && !editing ? <ListFilters<ThreadFilter> {...filterProps} /> : null}
      {vm.searching && vm.source !== "server" && (
        <View style={styles.note}>
          <Symbol icon={Icons.device} size={14} color={c.secondaryLabel} />
          <ThemedText variant="footnote" tone="secondary">
            {t("threads.offlineResults")}
          </ThemedText>
        </View>
      )}
      {vm.partial ? (
        <View style={styles.note}>
          <ThemedText variant="footnote" tone="secondary">
            {t("threads.partial")}
          </ThemedText>
        </View>
      ) : null}
    </View>
  );

  // Never "empty" while loading: skeleton rows shaped like the real ones until the first answer.
  const empty =
    searchOnly && !vm.searching ? (
      <EmptyState icon={Icons.search} title={t("search.title")} body={t("search.hint")} />
    ) : vm.status === "loading" ? (
      // Keyed per state: a different element, so the skeleton's exit and the next state's entrance run (the same
      // Animated.View reused across states would do neither).
      <Animated.View key="skeleton" exiting={SKELETON_OUT}>
        <SkeletonRows avatars={prefs.avatars} previewLines={prefs.previewLines} />
      </Animated.View>
    ) : vm.status === "error" ? (
      <Animated.View key="error" entering={STATE_IN} style={styles.state}>
        <EmptyState icon={Icons.error} title={t("common.error")} body={vm.error?.message} />
      </Animated.View>
    ) : vm.searching ? (
      // Typed: the answer to a query appears as it is, without a fade per keystroke.
      <EmptyState icon={Icons.search} title={t("threads.emptySearch", { query: debounced })} />
    ) : (
      <Animated.View key="empty" entering={STATE_IN} style={styles.state}>
        <EmptyState
          icon={source.view === "snoozed" ? Icons.snooze : Icons.empty}
          title={source.view === "assigned" ? t("mine.empty") : source.view === "snoozed" ? t("snooze.empty") : t("threads.empty")}
          body={source.view === "snoozed" ? t("snooze.emptyBody") : undefined}
        />
      </Animated.View>
    );

  const inset = textInset(prefs.avatars, editing);
  const RowSeparator = useCallback(() => <Separator inset={inset} />, [inset]);

  return (
    <SwipeGroupProvider value={group}>
      {/* Android's contextual app bar has room for the count only (Material: "3" beside the close button). */}
      <Stack.Screen
        options={{ title: editing ? (android ? String(selected.size) : selected.size ? t("threads.selected", { count: selected.size }) : t("threads.selectNone")) : title }}
      />
      {android && editing && !query ? null : (
        <Stack.SearchBar
          ref={search}
          placeholder={searchOnly || source.view ? t("search.placeholder") : t("threads.search")}
          hideWhenScrolling={false}
          autoCapitalize="none"
          onChangeText={(e) => setQuery(e.nativeEvent.text)}
          onCancelButtonPress={() => setQuery("")}
        />
      )}
      <SplitLayout
        split={split}
        listWidth={layout.split ? layout.listWidth : 0}
        detail={current ? <ThreadPane threadId={current} host={paneHost} /> : focused && !editing && !vm.searching && !searchOnly ? (
          <TodayPane onOpen={(id) => {
            acted.current.clear();
            where.current = null;
            setCurrent(id);
          }} />
        ) : <EmptyState icon={Icons.mail} title={t("split.empty")} />}
      >
      <Animated.FlatList
        ref={listRef as never}
        style={{ backgroundColor: c.background }}
        contentInsetAdjustmentBehavior="automatic"
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        data={showRows ? vm.rows : []}
        keyExtractor={(r) => r.key}
        windowSize={9}
        maxToRenderPerBatch={8}
        extraData={editing}
        itemLayoutAnimation={still ? undefined : ROW_LAYOUT}
        ListHeaderComponent={header}
        ItemSeparatorComponent={RowSeparator}
        renderItem={({ item }) => (
          <ThreadItem
            row={item}
            // "Adiadas": when it comes back, not when it last moved.
            when={item.snoozedUntil && source.view === "snoozed" ? formatLater(item.snoozedUntil, now, locale, clock24, zone) : formatWhen(item.at, now, locale, clock24)}
            ops={ops}
            showAssignee={source.view !== "assigned"}
            editing={editing}
            selected={selected.has(item.threadId)}
            onToggle={toggle}
            current={split && item.threadId === current}
            onOpen={split && !editing ? open : undefined}
          />
        )}
        ListEmptyComponent={empty}
        ListFooterComponent={
          vm.canLoadMore ? (
            <View style={styles.more}>
              <NativeButton label={t("threads.loadMore")} onPress={vm.loadMore} />
            </View>
          ) : undefined
        }
        onEndReached={vm.canLoadMore ? vm.loadMore : undefined}
        onEndReachedThreshold={0.5}
        onScrollBeginDrag={group.closeAll}
        refreshControl={showRows ? <RefreshControl refreshing={refreshing} onRefresh={onRefresh} colors={[c.tint]} /> : undefined}
        onViewableItemsChanged={onViewable}
        // Far rows have no measured layout yet: jump by the average row height instead.
        onScrollToIndexFailed={(info) => listRef.current?.scrollToOffset({ offset: info.averageItemLength * info.index, animated: false })}
      />
      </SplitLayout>
      {searchOnly ? null : editing ? (
        <EditChrome
          allSelected={allSelected}
          count={selected.size}
          readTarget={readTarget}
          canAssign={canBulkAssign}
          onSelectAll={() => setPicks(allSelected ? new Set() : new Set(selectable.map((r) => r.threadId)))}
          onDone={stopEditing}
          onArchive={bulk(() => ops.archive(selectedRows))}
          onRead={bulk(() => {
            const read = readTarget === "read";
            const threadIds = selectedRows.filter(r => r.unread === read).map(r => r.threadId);
            if (threadIds.length) void inSteps(threadIds, (step) => bulkRead({ threadIds: step, read })).catch(() => notify(t("common.error")));
          })}
          onAssign={() => {
            ops.assign(selectedRows);
            stopEditing();
          }}
          spamTarget={spamTarget(selectedRows)}
          onSpam={bulk(() => ops.spam(selectedRows))}
        />
      ) : (
        // After the list: on Android the compose FAB floats over it.
        <ListActions<ThreadFilter>
          filter={filters.length ? filterProps : undefined}
          compose={{ label: t("threads.compose"), onPress: compose }}
          endInset={listEndInset(layout, width)}
          edit={vm.rows.some(actionable) ? { label: process.env.EXPO_OS === "ios" ? t("threads.edit") : t("threads.select"), onPress: startEditing } : undefined}
        />
      )}
    </SwipeGroupProvider>
  );
}

/**
 * Edit mode chrome. iOS (Mail): "Selecionar tudo" and "OK" in the navigation bar and a bottom toolbar with archive,
 * read/unread and assign in place of the tab bar. Android (Material 3): a contextual top app bar with close, the count
 * and the same actions plus select-all.
 */
function EditChrome(p: {
  allSelected: boolean;
  count: number;
  readTarget: "read" | "unread";
  canAssign: boolean;
  onSelectAll(): void;
  onDone(): void;
  onArchive(): void;
  onRead(): void;
  onAssign(): void;
  spamTarget: "spam" | "notSpam";
  onSpam(): void;
}) {
  const c = useColors();
  const { t } = useI18n();
  const ios = process.env.EXPO_OS === "ios";
  const color = ios ? c.tint : c.secondaryText;
  const archive = useToolbarIcon(Icons.archive, color);
  const read = useToolbarIcon(p.readTarget === "read" ? Icons.markRead : Icons.markUnread, color);
  const assign = useToolbarIcon(Icons.assign, color);
  const spam = useToolbarIcon(p.spamTarget === "notSpam" ? Icons.notSpam : Icons.spam, color);
  const spamLabel = p.spamTarget === "notSpam" ? t("thread.notSpam") : t("thread.spam");
  const close = useToolbarIcon(Icons.close, c.secondaryText);
  const all = useToolbarIcon(Icons.selectAll, c.secondaryText);
  const none = p.count === 0;
  const selectAllLabel = p.allSelected ? t("threads.deselectAll") : t("threads.selectAll");
  // Android: header items need a Material Symbol image, which loads asynchronously; mount them once it has.
  if (!archive || !read || !assign || !spam || (!ios && (!close || !all))) return null;
  if (!ios)
    // Material 3: a contextual top app bar while selecting (close, the count as title, then the actions), no bottom bar.
    return (
      <>
        <Stack.Toolbar placement="left">
          <Stack.Toolbar.Button icon={close} accessibilityLabel={t("common.done")} onPress={p.onDone}>
            {t("common.done")}
          </Stack.Toolbar.Button>
        </Stack.Toolbar>
        <Stack.Toolbar placement="right">
          <Stack.Toolbar.Button icon={archive} accessibilityLabel={t("thread.archive")} tintColor={disabledTint(c, none)} disabled={none} onPress={p.onArchive}>
            {t("thread.archive")}
          </Stack.Toolbar.Button>
          <Stack.Toolbar.Button icon={read} accessibilityLabel={p.readTarget === "read" ? t("thread.markRead") : t("thread.markUnread")} tintColor={disabledTint(c, none)} disabled={none} onPress={p.onRead}>
            {p.readTarget === "read" ? t("thread.markRead") : t("thread.markUnread")}
          </Stack.Toolbar.Button>
          <Stack.Toolbar.Button icon={assign} accessibilityLabel={t("thread.assign")} tintColor={disabledTint(c, none || !p.canAssign)} disabled={none || !p.canAssign} onPress={p.onAssign}>
            {t("thread.assign")}
          </Stack.Toolbar.Button>
          <Stack.Toolbar.Button icon={spam} accessibilityLabel={spamLabel} tintColor={disabledTint(c, none)} disabled={none} onPress={p.onSpam}>
            {spamLabel}
          </Stack.Toolbar.Button>
          <Stack.Toolbar.Button icon={all} accessibilityLabel={selectAllLabel} onPress={p.onSelectAll}>
            {selectAllLabel}
          </Stack.Toolbar.Button>
        </Stack.Toolbar>
      </>
    );
  return (
    <>
      <Stack.Toolbar placement="left">
        <Stack.Toolbar.Button onPress={p.onSelectAll}>{selectAllLabel}</Stack.Toolbar.Button>
      </Stack.Toolbar>
      <Stack.Toolbar placement="right">
        <Stack.Toolbar.Button variant="done" onPress={p.onDone}>
          {t("common.done")}
        </Stack.Toolbar.Button>
      </Stack.Toolbar>
      <Stack.Toolbar placement="bottom">
        <Stack.Toolbar.Button icon={archive} accessibilityLabel={t("thread.archive")} disabled={none} onPress={p.onArchive}>
          {t("thread.archive")}
        </Stack.Toolbar.Button>
        <Stack.Toolbar.Spacer />
        <Stack.Toolbar.Button icon={read} accessibilityLabel={p.readTarget === "read" ? t("thread.markRead") : t("thread.markUnread")} disabled={none} onPress={p.onRead}>
          {p.readTarget === "read" ? t("thread.markRead") : t("thread.markUnread")}
        </Stack.Toolbar.Button>
        <Stack.Toolbar.Spacer />
        <Stack.Toolbar.Button icon={assign} accessibilityLabel={t("thread.assign")} disabled={none || !p.canAssign} onPress={p.onAssign}>
          {t("thread.assign")}
        </Stack.Toolbar.Button>
        <Stack.Toolbar.Spacer />
        <Stack.Toolbar.Button icon={spam} accessibilityLabel={spamLabel} disabled={none} onPress={p.onSpam}>
          {spamLabel}
        </Stack.Toolbar.Button>
      </Stack.Toolbar>
    </>
  );
}

/** The context menu's title: one or two lines, not a wall (a 200-character subject wraps over the whole menu). */
const menuTitle = (s: string) => {
  const chars = Array.from(s); // never cut an emoji in half
  return chars.length > 60 ? `${chars.slice(0, 57).join("").trimEnd()}…` : s;
};

function swipeAction(kind: SwipeKind, row: ThreadRow, ops: RowOps): SwipeAction | null {
  const { t, c } = ops;
  switch (kind) {
    case "read":
      return {
        key: "read",
        label: row.unread ? t("swipe.read") : t("swipe.unread"),
        icon: row.unread ? Icons.markRead : Icons.markUnread,
        color: c.swipeRead,
        onColor: c.onSwipeRead,
        onPress: () => ops.toggleRead(row),
      };
    case "archive":
      return row.status === "closed"
        ? { key: "archive", label: t("swipe.unarchive"), icon: Icons.unarchive, color: c.swipeArchive, onColor: c.onSwipeArchive, onPress: () => ops.unarchive(row) }
        : { key: "archive", label: t("swipe.archive"), icon: Icons.archive, color: c.swipeArchive, onColor: c.onSwipeArchive, removes: !ops.keepsArchived, onPress: () => ops.archive([row]) };
    case "snooze":
      return {
        key: "snooze",
        label: t("swipe.snooze"),
        icon: Icons.snooze,
        color: c.swipeSnooze,
        onColor: c.onSwipeSnooze,
        // The sheet picks the time; the row stays until then (it leaves once snoozed, like an archive).
        onPress: () => ops.askSnooze(row),
      };
    case "assign":
      return { key: "assign", label: t("swipe.assign"), icon: Icons.assign, color: c.swipeAssign, onColor: c.onSwipeAssign, onPress: () => ops.assign([row]) };
    case "spam":
      return row.status === "spam"
        ? { key: "spam", label: t("swipe.notSpam"), icon: Icons.notSpam, color: c.swipeSpam, onColor: c.onSwipeSpam, removes: !ops.keepsSpam, onPress: () => ops.spam([row]) }
        : { key: "spam", label: t("swipe.spam"), icon: Icons.spam, color: c.swipeSpam, onColor: c.onSwipeSpam, removes: !ops.keepsSpam, onPress: () => ops.spam([row]) };
    case "none":
      return null;
  }
}

const ThreadItem = memo(function ThreadItem({
  row,
  when,
  ops,
  showAssignee,
  editing,
  selected,
  onToggle,
  current,
  onOpen,
}: {
  row: ThreadRow;
  when: string;
  ops: RowOps;
  showAssignee: boolean;
  editing: boolean;
  selected: boolean;
  onToggle(threadId: string): void;
  /** Shown in the detail pane (split): highlighted like Mail's selected row. */
  current: boolean;
  /** Split: a tap selects the row for the detail pane instead of opening the conversation's route. */
  onOpen: ((row: ThreadRow) => void) | undefined;
}) {
  const { t, c, prefs } = ops;
  const canAssign = ops.canAssign(row);
  const rowTags = useMemo(() => threadTags(row.tags, ops.tagIndex), [row.tags, ops.tagIndex]);
  // The context menu (and the accessibility actions, which mirror the swipes) has every row action.
  const actions = useMemo<RowMenuAction[]>(() => {
    if (!actionable(row)) return [];
    const list: RowMenuAction[] = [
      row.unread
        ? { label: t("thread.markRead"), icon: Icons.markRead, onPress: () => ops.toggleRead(row) }
        : { label: t("thread.markUnread"), icon: Icons.markUnread, onPress: () => ops.toggleRead(row) },
      row.status === "closed"
        ? { label: t("thread.unarchive"), icon: Icons.unarchive, onPress: () => ops.unarchive(row) }
        : { label: t("thread.archive"), icon: Icons.archive, onPress: () => ops.archive([row]) },
    ];
    if (canAssign) list.push({ label: t("thread.assign"), icon: Icons.assign, onPress: () => ops.assign([row]) });
    // "Adiar ›" with its presets (iOS submenu); on Android the item opens the sheet with the same choices.
    list.push({
      label: t("thread.snooze"),
      icon: Icons.snooze,
      onPress: () => ops.askSnooze(row),
      submenu: [
        ...ops.snoozeChoices().map((x) => ({ label: x.label, subtitle: x.detail, icon: Icons.snooze, onPress: () => ops.snoozeAt(row, x.at) })),
        { label: t("when.pick"), icon: Icons.calendar, onPress: () => ops.askSnooze(row, true) },
      ],
    });
    list.push({ label: t("thread.tags"), icon: Icons.tag, onPress: () => ops.tags(row) });
    // Spam, and blocking the sender: their address, or their whole domain (a spam wave rotates addresses).
    if (row.status === "spam") list.push({ label: t("thread.notSpam"), icon: Icons.notSpam, onPress: () => ops.spam([row]) });
    else {
      list.push({ label: t("thread.spam"), icon: Icons.spam, onPress: () => ops.spam([row]) });
      list.push({ label: t("thread.blockSender"), icon: Icons.block, destructive: true, onPress: () => ops.blockSender(row, "address") });
      list.push({ label: t("thread.blockSenderDomain"), icon: Icons.block, destructive: true, onPress: () => ops.blockSender(row, "domain") });
    }
    return list;
  }, [row, t, ops, canAssign]);
  const swipes = useMemo(() => {
    const k = swipeKinds(row, prefs, canAssign);
    return {
      leading: k.leading ? swipeAction(k.leading, row, ops) : null,
      trailing: k.trailing.map((kind) => swipeAction(kind, row, ops)).filter((a): a is SwipeAction => a !== null),
    };
  }, [row, prefs, canAssign, ops]);

  const label =
    t("threads.a11y", { from: row.title, subject: displaySubject(row.subject, t("threads.noSubject")), when, unread: row.unread ? t("threads.a11yUnread") : "" }) +
    (row.status && row.status !== "open" ? t("threads.a11yStatus", { status: t(`status.${row.status}`) }) : "") +
    (showAssignee && row.assigneeName ? t("threads.a11yAssignee", { name: row.assigneeName }) : "");
  // `from=list`: opened from a list, so the conversation offers its previous / next (a push or a link does not).
  const href = `/thread/${encodeURIComponent(row.threadId)}?mailbox=${encodeURIComponent(row.mailbox)}&from=list`;
  // A flat style object, not a ({ pressed }) => style function: on iOS the row is a `Link asChild`, whose Slot drops a
  // function style and rejects arrays. The pressed highlight comes from state.
  const [pressed, setPressed] = useState(false);
  const ios = process.env.EXPO_OS === "ios";
  const content = (
    <ThreadRowContent
      row={row}
      when={when}
      avatars={prefs.avatars}
      previewLines={prefs.previewLines}
      showAssignee={showAssignee}
      editing={editing}
      selected={selected}
      tags={rowTags}
    />
  );

  if (editing) {
    const can = actionable(row);
    return (
      <Pressable
        accessibilityRole="checkbox"
        accessibilityLabel={label}
        accessibilityState={{ checked: selected, disabled: !can }}
        disabled={!can}
        onPress={() => onToggle(row.threadId)}
        android_ripple={{ color: c.fill }}
        style={{ backgroundColor: selected ? c.selectedRow : c.background, opacity: can ? 1 : 0.5 }}
      >
        {content}
      </Pressable>
    );
  }

  return (
    <SwipeRow leading={swipes.leading} trailing={swipes.trailing}>
      <RowMenu
        href={href}
        title={menuTitle(displaySubject(row.subject, t("threads.noSubject")))}
        actions={actions}
        disabled={row.pending}
        // Split: no peek (its tap would open the conversation full screen over the pane that already shows it).
        preview={!onOpen}
        onOpen={onOpen ? () => onOpen(row) : undefined}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ selected: current }}
          accessibilityLabel={label}
          accessibilityHint={row.snippet}
          // VoiceOver / TalkBack reach the swipe and menu actions through the rotor / actions menu.
          accessibilityActions={actions.map((a) => ({ name: a.label, label: a.label }))}
          onAccessibilityAction={(e) => actions.find((a) => a.label === e.nativeEvent.actionName)?.onPress()}
          android_ripple={{ color: c.fill }}
          onPressIn={() => setPressed(true)}
          onPressOut={() => setPressed(false)}
          style={StyleSheet.flatten([styles.pressable, { backgroundColor: current ? c.selectedRow : pressed && ios ? c.fill : c.background }])}
        >
          {content}
        </Pressable>
      </RowMenu>
    </SwipeRow>
  );
});

const styles = StyleSheet.create({
  pressable: {},
  state: { flex: 1 },
  note: { flexDirection: "row", alignItems: "center", gap: spacing.sm, paddingHorizontal: screenEdge, paddingVertical: spacing.sm },
  more: { alignItems: "center", paddingVertical: spacing.md },
});
