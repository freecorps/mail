// The signed-in inbox: sidebar | thread list | conversation, with the location in the URL and keyboard shortcuts.
// On wide windows the panes are resizable (widths and the sidebar's collapsed state are prefs) and the reading mode
// decides where a conversation opens: its own pane (split), or over the list at full width (full, focus). Phones show
// one pane at a time.
import { FOLDERS, type MailFolder } from "@freecorps/mail-core";
import { createPortal } from "react-dom";
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, Columns2, Columns3, LayoutList, PenSquare, Settings, WifiOff } from "lucide-react";
import { useConnectionState, useEmberClient } from "@freecorps/ember-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup, type PanelImperativeHandle } from "@/components/ui/resizable";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useI18n } from "@/i18n/context";
import { api, VIEWS, type Me, type View } from "@/lib/api";
import { isOptimisticId, setOptimisticViewer } from "@/lib/optimistic";
import { PANES, useMediaQuery, WIDE } from "@/lib/media";
import { badge, useHasSpam, useViewCounts, viewTakesTabs, type ThreadRow } from "@/model/threads";
import { PANE_LIMITS, READING_MODES, usePrefs, type ReadingMode } from "@/lib/prefs";
import { cn } from "@/lib/utils";
import { escapeStep, isTextField, moveSelection, shortcutFor } from "@/model/keys";
import { cachedStatus, toTarget, useThreadActions } from "@/model/actions";
import { extendSelection, selectable, selectRange, toggleSelected, visibleSelection, type CanSelect } from "@/model/listItems";
import { useRoute, useSearchBox } from "@/model/route";
import { MailboxFilters } from "./MailboxFilters";
import { useDesktopAlerts } from "@/model/desktopAlerts";
import { useMailboxes, useThreadList, type ListFilters } from "@/model/threads";
import { DataToggle } from "@/dev/DataToggle";
import { Slot } from "@/components/Reparent";
import { useHost } from "@/lib/host";
import { requestContextToggle } from "@/lib/contextPanel";
import { loadEditor } from "./editor/load";
import { openWindow, useComposerDialog, useDock } from "@/model/dock";
import { flushAll, scheduledSends } from "@/model/outbox";
import type { ComposerHandle } from "./Composer";

import { openPicker, usePicker, type TagTarget } from "@/model/picker";
import { useAllTags } from "@/model/tags";
import { snoozeTargetOf, type SnoozeTarget } from "@/model/snooze";
import { Sidebar, type Folder } from "./Sidebar";
import { ThreadList } from "./ThreadList";
import { ThreadSkeleton } from "./ThreadPane";
import { Today } from "./Today";

// Split out of the main bundle: the palette loads while the browser is idle after the inbox shows (it opens with no
// animation, so it must be there by the first ⌘K), and the admin screen only for admins who open it.
const AccountDialog = lazy(() => import("./AccountDialog"));
const FolderDialog = lazy(() => import("./FolderDialog"));
const loadPalette = () => import("./CommandPalette");
const CommandPalette = lazy(() => loadPalette().then((m) => ({ default: m.CommandPalette })));
const LazyAdminView = lazy(() => import("./admin/AdminView").then((m) => ({ default: m.AdminView })));
// Not first paint: the compose windows, the signature / saved-reply dialogs and the shortcuts sheet are chunks of their
// own, mounted the first time they are needed and kept mounted after (their exit animations and state survive).
// The conversation (ThreadView with the composer, the context panel, the HTML frame): fetched when idle, so the list
// paints first; until it is in, an open conversation shows its skeleton. The pickers (snooze, tags, send-at) likewise.
const loadThread = () => import("./ThreadView");
const ThreadView = lazy(() => loadThread().then((m) => ({ default: m.ThreadView })));
const loadPickers = () => import("./Pickers");
const PickerHost = lazy(() => loadPickers().then((m) => ({ default: m.PickerHost })));
const loadDock = () => import("./ComposeDock");
const ComposeDock = lazy(() => loadDock().then((m) => ({ default: m.ComposeDock })));
const ComposerDialogs = lazy(() => import("./composer/Dialogs").then((m) => ({ default: m.ComposerDialogs })));
const ShortcutsDialog = lazy(() => import("./ShortcutsDialog").then((m) => ({ default: m.ShortcutsDialog })));

/** True from the first render where `now` is true on (a lazily loaded part, once needed, stays mounted). */
function useOnce(now: boolean): boolean {
  const [seen, setSeen] = useState(now);
  if (now && !seen) setSeen(true);
  return seen || now;
}
const AdminView = (p: React.ComponentProps<typeof LazyAdminView>) => (
  <Suspense fallback={null}>
    <LazyAdminView {...p} />
  </Suspense>
);

const EMPTY_SET: ReadonlySet<string> = new Set();

/** Rows the server has not confirmed yet never join a selection (their checkbox is disabled, nothing acts on them). */
const confirmed = (rows: readonly ThreadRow[]): CanSelect => {
  const pending = new Set(rows.filter((r) => r.pending).map((r) => r.threadId));
  return (id) => !pending.has(id);
};
const NO_ROWS: ThreadRow[] = [];

const MODE_ICON: Record<ReadingMode, typeof Columns3> = { split: Columns3, full: Columns2, focus: LayoutList };

export function Inbox({ me }: { me: Extract<Me, { member: true }> }) {
  const { t } = useI18n();
  // Optimistic updates follow the "assigned to me" rule with the signed-in member.
  useLayoutEffect(() => {
    setOptimisticViewer(me.userId);
    return () => setOptimisticViewer(null);
  }, [me.userId]);
  const { route, navigate } = useRoute();
  const boxes = useMailboxes();
  const mailbox = route.mailbox ?? boxes.mailboxes[0]?.name ?? me.mailboxes[0] ?? null;
  const current = boxes.mailboxes.find((b) => b.name === mailbox) ?? null;

  const [query, setQuery] = useSearchBox(route.query, navigate);
  // The admin screen, for admins only (a non-admin following an `?a=` link stays in the inbox).
  const adminSection = me.admin ? route.admin : null;

  // The list: a view across mailboxes (`?v=`), or the mailbox's (a status tab, Sent or Spam).
  const { tags: allTags, loading: tagsLoading } = useAllTags();
  // A tag's list (`?g=`): the "all" view narrowed to it; an unknown tag (deleted, or not visible) is ignored once the
  // tags are known. Until then the link is taken at its word, so its list loads first, not the mailbox's.
  const tagDoc = route.tag ? (allTags.find((x) => x._id === route.tag) ?? null) : null;
  const tag = tagDoc?._id ?? (route.tag && tagsLoading ? route.tag : null);
  const view = route.view ?? (tag ? "all" : null);
  const folder: Folder | null = !view && (route.filter === "sent" || route.filter === "spam") ? route.filter : null;
  const [accountOpen, setAccountOpen] = useState(false);
  const alerts = useDesktopAlerts(me.userId, boxes.mailboxes);
  const [narrow, setNarrow] = useState<{ mailbox: string; filters: ListFilters } | null>(null);
  if (narrow && (view || folder || narrow.mailbox !== mailbox)) setNarrow(null);
  const filters = !view && !folder && !route.query.trim() && mailbox && narrow?.mailbox === mailbox ? narrow.filters : undefined;
  const list_ = useThreadList({ filters, mailbox: mailbox ?? "", view, tag, filter: route.filter, query: route.query });
  const rows = mailbox || view ? list_.rows : NO_ROWS;
  const counts = useViewCounts();
  const hasSpam = useHasSpam(view ? null : mailbox);
  const [folderDialog, setFolderDialog] = useState<MailFolder | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [cursor, setCursor] = useState<string | null>(null);
  const newMessage = useCallback(
    (from?: string | null) => {
      if (!(navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData) void loadEditor();
      if (!openWindow({ kind: "compose", mailbox: from ?? null })) toast(t("compose.tooMany"));
    },
    [t],
  );
  // A send still inside its undo window has not left: leaving the page asks first.
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => {
      if (!scheduledSends().length) return;
      e.preventDefault();
      e.returnValue = t("send.pendingLeave");
    };
    window.addEventListener("beforeunload", warn);
    window.addEventListener("pagehide", flushAll);
    return () => {
      window.removeEventListener("beforeunload", warn);
      window.removeEventListener("pagehide", flushAll);
    };
  }, [t]);
  const [helpOpen, setHelpOpen] = useState(false);
  const dockUsed = useOnce(useDock().length > 0);
  const dialogsUsed = useOnce(useComposerDialog() !== null);
  const helpUsed = useOnce(helpOpen);
  const pickersUsed = useOnce(usePicker() !== null);
  const composer = useRef<ComposerHandle>(null);
  const threadAction = useRef<(action: "assign" | "forward") => void>(null);
  const threadHost = useHost();
  const search = useRef<HTMLInputElement>(null);
  const actions = useThreadActions();
  const client = useEmberClient();

  const { online } = useConnectionState();

  // The shell: wide windows get resizable panes; the sidebar collapses to a rail (button, `[`, or dragging it narrow).
  const wide = useMediaQuery(WIDE);
  const prefs = usePrefs();
  const { setPanes, setSidebarCollapsed } = prefs;
  const sidebarPanel = useRef<PanelImperativeHandle | null>(null);
  const [rail, setRail] = useState(prefs.sidebarCollapsed);
  const sidebarWidth = useRef(prefs.panes.sidebar);
  useLayoutEffect(() => {
    sidebarWidth.current = prefs.panes.sidebar;
  });
  const toggleSidebar = useCallback(() => {
    const panel = sidebarPanel.current;
    if (!panel) return;
    if (panel.isCollapsed()) {
      panel.resize(sidebarWidth.current);
      setSidebarCollapsed(false);
    } else {
      panel.collapse();
      setSidebarCollapsed(true);
    }
  }, [sidebarPanel, setSidebarCollapsed]);
  // Saved after a drag (or arrow keys on a handle) ends, in pixels. The sizes come from each panel's onResize, which
  // runs after onLayoutChanged: the save waits a tick (getSize() also still holds the previous size then).
  const sizes = useRef({ sidebar: prefs.panes.sidebar, list: prefs.panes.list, rail: prefs.sidebarCollapsed });
  const saveShell = useCallback(
    (_: unknown, meta: { isUserInteraction: boolean }) => {
      if (!meta.isUserInteraction) return;
      setTimeout(() => {
        setSidebarCollapsed(sizes.current.rail);
        if (!sizes.current.rail) setPanes({ sidebar: sizes.current.sidebar });
      });
    },
    [setPanes, setSidebarCollapsed],
  );
  const saveList = useCallback(
    (_: unknown, meta: { isUserInteraction: boolean }) => {
      if (meta.isUserInteraction) setTimeout(() => setPanes({ list: sizes.current.list }));
    },
    [setPanes],
  );
  // Below `lg` there is no room for a reading pane: the list fills the area and conversations open over it.
  const roomy = useMediaQuery(PANES);
  const mode: ReadingMode = roomy ? prefs.reading : "focus";
  // Where a conversation opens: its own pane, or over the list (full, focus, and always on phones).
  const overlay = !wide || mode !== "split";
  const personal = useMemo(() => new Set(boxes.mailboxes.filter((b) => b.personal).map((b) => b.name)), [boxes.mailboxes]);

  // Multi-select, per list: going to another view, mailbox, status or search starts with nothing selected.
  const listPlace = `${JSON.stringify(filters)}|${view ?? ""}\u0000${tag ?? ""}\u0000${mailbox ?? ""}\u0000${route.filter}\u0000${route.query}`;
  const [selection, setSelection] = useState<{ place: string; ids: ReadonlySet<string> }>({ place: listPlace, ids: new Set() });
  const selected = selection.place === listPlace ? selection.ids : EMPTY_SET;
  const anchor = useRef<string | null>(null);
  const setSelected = useCallback((ids: ReadonlySet<string>) => setSelection({ place: listPlace, ids }), [listPlace]);
  const onSelect = useCallback(
    (threadId: string, how: "toggle" | "range") => {
      setSelected(
        how === "range"
          ? selectRange(
              rows.map((r) => r.threadId),
              selected,
              anchor.current,
              threadId,
              confirmed(rows),
            )
          : toggleSelected(selected, threadId, confirmed(rows)),
      );
      anchor.current = threadId;
    },
    [rows, selected, setSelected],
  );
  const onSelectAll = useCallback(
    (all: boolean) => {
      setSelected(all ? new Set(selectable(rows).map((r) => r.threadId)) : EMPTY_SET);
      if (!all) anchor.current = null;
    },
    [rows, setSelected],
  );

  const mailboxNames = useMemo(() => Object.fromEntries(boxes.mailboxes.map((b) => [b.name, b.displayName ?? b.name])), [boxes.mailboxes]);

  const open = useCallback(
    (threadId: string | null) => {
      setCursor(threadId);
      navigate({ thread: threadId }, { push: true });
    },
    [navigate],
  );
  const step = useCallback(
    (threadId: string) => {
      setCursor(threadId);
      navigate({ thread: threadId });
    },
    [navigate],
  );

  // Title with the unread count (tabs in the background still tell there is mail).
  useEffect(() => {
    if (adminSection) return; // the admin screen titles the tab itself
    const icon = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
    if (icon) icon.href = boxes.totalUnread > 0 ? "/unread.svg" : "/favicon.svg";
    document.title = boxes.totalUnread > 0 ? `(${boxes.totalUnread}) ${t("app.name")}` : t("app.name");
    return () => {
      if (icon) icon.href = "/favicon.svg";
      document.title = t("app.name");
    };
  }, [boxes.totalUnread, t, adminSection]);

  const modal = helpOpen || paletteOpen || !!folderDialog;
  const state = useRef({ rows, cursor, thread: route.thread, modal, admin: !!adminSection, selected, mailbox: view ? null : mailbox });
  useLayoutEffect(() => {
    state.current = { rows, cursor, thread: route.thread, modal, admin: !!adminSection, selected, mailbox: view ? null : mailbox };
  });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const s = state.current;
      // Any open dialog (compose, the delete confirmation, forwarding, the palette…) owns the keyboard.
      if (
        s.modal ||
        e.defaultPrevented ||
        document.querySelector('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]')
      )
        return;
      const inField = isTextField(document.activeElement);
      // Keys typed in a compose window (its buttons included) are the window's, except ⌘K.
      const inWindow = !!document.activeElement?.closest("[data-compose-window]");
      const action = shortcutFor(e, inField);
      if (!action) return;
      // ⌘K works everywhere, the admin screen included; the other keys belong to the inbox.
      if (action === "palette") {
        e.preventDefault();
        setPaletteOpen(true);
        return;
      }
      if (s.admin || inWindow) return;
      // Enter on a focused button/link keeps its native meaning.
      if (action === "open" && document.activeElement && document.activeElement !== document.body && e.key === "Enter") return;
      const ids = s.rows.map((r) => r.threadId);
      const target = s.thread ?? s.cursor;
      switch (action) {
        case "next":
        case "prev": {
          e.preventDefault();
          const next = moveSelection(ids, s.cursor ?? s.thread, action === "next" ? 1 : -1);
          setCursor(next);
          if (s.thread && next) navigate({ thread: next });
          return;
        }
        case "open":
          if (s.cursor) open(s.cursor);
          return;
        case "archive": {
          // The selection when there is one, else the open thread (or the cursor's).
          const picked = visibleSelection(s.selected, s.rows);
          if (picked.length) {
            actions.archive(picked.map(toTarget));
            setSelected(EMPTY_SET);
            return;
          }
          if (!target) return;
          // The open thread may not be in the list (another view, a search): its loaded conversation has the status.
          // A row the server has not confirmed yet is not acted on.
          const row = s.rows.find((r) => r.threadId === target);
          if (row?.pending) return;
          if (s.thread === target) open(null);
          actions.archive([row ? toTarget(row) : { threadId: target, status: cachedStatus(client, target), unread: false }]);
          return;
        }
        case "spam": {
          // Like `e`: the selection, else the open thread (or the cursor's).
          const picked = visibleSelection(s.selected, s.rows);
          if (picked.length) {
            actions.spam(picked.map(toTarget));
            setSelected(EMPTY_SET);
            return;
          }
          if (!target) return;
          const row = s.rows.find((r) => r.threadId === target);
          if (row?.pending) return;
          if (s.thread === target) open(null);
          actions.spam([row ? toTarget(row) : { threadId: target, status: cachedStatus(client, target), unread: false }]);
          return;
        }
        case "select": {
          const id = s.cursor ?? s.thread;
          if (!id) return;
          setSelected(toggleSelected(s.selected, id, confirmed(s.rows)));
          anchor.current = id;
          return;
        }
        case "extendNext":
        case "extendPrev": {
          e.preventDefault();
          const r = extendSelection(ids, s.selected, s.cursor ?? s.thread, action === "extendNext" ? 1 : -1, confirmed(s.rows));
          setSelected(r.selected);
          setCursor(r.cursor);
          anchor.current = r.cursor;
          return;
        }
        case "unread": {
          const picked = visibleSelection(s.selected, s.rows);
          const rows = picked.length ? picked : s.rows.filter((r) => r.threadId === target && !r.pending);
          if (rows.length) actions.toggleRead(rows.map(toTarget));
          else if (s.thread) actions.toggleRead([{ threadId: s.thread, unread: false, status: null }]);
          if (s.thread && (!picked.length || picked.some((r) => r.threadId === s.thread))) open(null);
          return;
        }
        case "assign":
        case "forward":
          if (s.thread && !e.repeat) {
            e.preventDefault();
            threadAction.current?.(action);
          }
          return;
        case "replyAll":
        case "reply":
        case "note":
          if (!s.thread) return;
          e.preventDefault();
          composer.current?.focus(action);
          return;
        case "compose":
          e.preventDefault();
          newMessage(s.mailbox);
          return;
        case "search":
          e.preventDefault();
          search.current?.focus();
          search.current?.select();
          return;
        case "escape":
          switch (escapeStep({ inField, selected: visibleSelection(s.selected, s.rows).length, thread: !!s.thread })) {
            case "blur":
              (document.activeElement as HTMLElement).blur();
              return;
            case "clear":
              setSelected(EMPTY_SET);
              return;
            case "close":
              navigate({ thread: null }, { push: true });
              return;
          }
          return;
        case "info":
          if (!s.thread) return;
          requestContextToggle();
          return;
        case "snooze":
        case "tags": {
          // The selection, else the open conversation, else the cursor's row (never one the server has not confirmed).
          const picked = visibleSelection(s.selected, s.rows);
          const rows = picked.length ? picked : target ? s.rows.filter((r) => r.threadId === target) : [];
          let list: Array<TagTarget & SnoozeTarget> = rows
            .filter((r) => !r.pending)
            .map((r) => ({ ...snoozeTargetOf(r), mailbox: r.mailbox, tags: r.tags ?? [] }));
          if (!list.length && target) {
            const th = client.localQueryResult(api.inbox.thread, { threadId: target }).value?.thread;
            if (th && !isOptimisticId(th._id)) list = [{ ...snoozeTargetOf(th), mailbox: th.mailbox, tags: th.tags ?? [] }];
          }
          if (!list.length) return;
          e.preventDefault();
          openPicker(action === "snooze" ? { kind: "snooze", targets: list } : { kind: "tags", targets: list });
          return;
        }
        case "help":
          setHelpOpen(true);
          return;
        case "sidebar":
          e.preventDefault();
          toggleSidebar();
          return;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [navigate, open, actions, client, toggleSidebar, setSelected, newMessage]);

  // Where the list goes. A view or a mailbox starts on "all" (a status tab from elsewhere may not apply); search stays.
  const goView = useCallback(
    (v: View) => {
      setCursor(null);
      navigate({ admin: null, view: v, tag: null, filter: "all", thread: null }, { push: true });
    },
    [navigate],
  );
  const goTag = useCallback(
    (id: string) => {
      setCursor(null);
      navigate({ admin: null, view: null, tag: id, filter: "all", thread: null }, { push: true });
    },
    [navigate],
  );
  const goMailbox = useCallback(
    (name: string) => {
      setCursor(null);
      const filter = route.filter === "sent" || route.filter === "spam" ? "all" : route.filter;
      navigate({ admin: null, view: null, tag: null, mailbox: name, filter, thread: null }, { push: true });
    },
    [navigate, route.filter],
  );
  const goFolder = useCallback(
    (name: string, f: Folder) => {
      setCursor(null);
      navigate({ admin: null, view: null, tag: null, mailbox: name, filter: f, thread: null }, { push: true });
    },
    [navigate],
  );

  const mailboxLabel = current?.displayName ?? mailbox ?? t("mailboxes.title");
  const title = tagDoc ? tagDoc.name : view ? t(`views.${view}`) : folder ? t(`threads.filter.${folder}`) : mailboxLabel;
  const empty = view
    ? {
        title: view === "all" ? t("threads.empty") : t(`views.empty.${view}`),
        hint: view === "snoozed" ? t("views.emptyHint.snoozed") : t("threads.emptyHintView"),
      }
    : folder === "sent"
      ? { title: t("threads.empty"), hint: t("threads.emptyHintSent") }
      : folder === "spam"
        ? { title: t("threads.empty"), hint: t("threads.emptyHintSpam") }
        : { title: t("threads.empty"), hint: t("threads.emptyHint") };
  // Phones only: on md+ the sidebar has the destinations, so the title is plain text (nothing dead in the tab order).
  const place = tag ? `g:${tag}` : view ? `v:${view}` : folder ? `f:${folder}` : `m:${mailbox ?? ""}`;
  const picker = (
    <DropdownMenu>
      <h1 className="hidden truncate text-base font-semibold md:block">{title}</h1>
      <DropdownMenuTrigger className="flex min-w-0 items-center gap-1 text-base font-semibold md:hidden">
        <span className="truncate">{title}</span>
        <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-64 md:hidden">
        <DropdownMenuRadioGroup
          value={place}
          onValueChange={(v) => {
            const [kind, value] = [v.slice(0, 1), v.slice(2)];
            if (kind === "v") goView(value as View);
            else if (kind === "g") goTag(value);
            else if (kind === "m") goMailbox(value);
            else if (mailbox) goFolder(mailbox, value as Folder);
          }}
        >
          <DropdownMenuLabel className="text-xs text-muted-foreground">{t("sidebar.views")}</DropdownMenuLabel>
          {VIEWS.map((v) => (
            <DropdownMenuRadioItem key={v} value={`v:${v}`}>
              {t(`views.${v}`)}
            </DropdownMenuRadioItem>
          ))}
          {FOLDERS.map((kind) => (
            <DropdownMenuItem key={kind} onSelect={() => setFolderDialog(kind)}>
              {t(`folders.${kind}`)}
            </DropdownMenuItem>
          ))}
          {allTags.length > 0 && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuLabel className="text-xs text-muted-foreground">{t("tags.title")}</DropdownMenuLabel>
              {allTags.map((x) => (
                <DropdownMenuRadioItem key={x._id} value={`g:${x._id}`}>
                  <span className="min-w-0 flex-1 truncate">{x.name}</span>
                </DropdownMenuRadioItem>
              ))}
            </>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuLabel className="text-xs text-muted-foreground">{t("mailboxes.title")}</DropdownMenuLabel>
          {boxes.mailboxes.map((b) => (
            <DropdownMenuRadioItem key={b.name} value={`m:${b.name}`}>
              <span className="min-w-0 flex-1 truncate">{b.displayName ?? b.name}</span>
              {b.unread > 0 && <span className="pl-3 text-xs font-semibold text-primary tabular-nums">{badge(b.unread)}</span>}
            </DropdownMenuRadioItem>
          ))}
          {mailbox && !view && (
            <>
              <DropdownMenuRadioItem value="f:sent">
                {mailboxLabel}: {t("threads.filter.sent")}
              </DropdownMenuRadioItem>
              {(hasSpam || folder === "spam") && (
                <DropdownMenuRadioItem value="f:spam">
                  {mailboxLabel}: {t("threads.filter.spam")}
                </DropdownMenuRadioItem>
              )}
            </>
          )}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => setAccountOpen(true)}>
          <Settings aria-hidden="true" />
          {t("account.profile")}
        </DropdownMenuItem>
        {/* Phones have no sidebar: the admin screen opens from here. */}
        {me.admin && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => navigate({ admin: "overview", thread: null }, { push: true })}>
              <Settings aria-hidden="true" />
              {t("admin.open")}
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );

  const sidebar = (
    <Sidebar
      onAccount={() => setAccountOpen(true)}
      onGlobal={setFolderDialog}
      me={me}
      mailboxes={boxes.mailboxes}
      loading={boxes.status === "loading"}
      current={mailbox}
      view={view}
      filter={route.filter}
      counts={counts}
      tags={allTags}
      tag={tag}
      onTag={goTag}
      onManageTags={() => openPicker({ kind: "manageTags", mailbox: tagDoc?.mailbox ?? (view ? null : mailbox) })}
      hasSpam={hasSpam}
      inAdmin={!!adminSection}
      onAdmin={me.admin ? () => navigate({ admin: "overview", thread: null }, { push: true }) : undefined}
      onView={goView}
      onSelect={goMailbox}
      onFolder={goFolder}
      onCompose={() => newMessage(mailbox)}
      onShortcuts={() => setHelpOpen(true)}
      onPalette={() => setPaletteOpen(true)}
      collapsed={rail}
      onToggleCollapsed={toggleSidebar}
    />
  );

  const layoutMenu = roomy ? (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon-sm" aria-label={t("layout.title")} className="-mr-1.5 text-muted-foreground">
              {(() => {
                const Icon = MODE_ICON[mode];
                return <Icon aria-hidden="true" />;
              })()}
            </Button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent>{t("layout.title")}</TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="end" className="w-60">
        <DropdownMenuLabel className="text-xs text-muted-foreground">{t("layout.title")}</DropdownMenuLabel>
        {READING_MODES.map((m) => {
          const Icon = MODE_ICON[m];
          return (
            <DropdownMenuItem key={m} onSelect={() => prefs.setReading(m)}>
              <Icon aria-hidden="true" />
              <span className="flex-1">{t(`layout.${m}`)}</span>
              {m === mode && <Check aria-label="✓" />}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  ) : null;

  const list = (
    <ThreadList
      className="h-full w-full"
      title={title}
      subtitle={folder ? mailboxLabel : tagDoc ? (mailboxNames[tagDoc.mailbox] ?? tagDoc.mailbox) : undefined}
      mailboxPicker={picker}
      tabs={viewTakesTabs(view) && !folder}
      empty={empty}
      mailboxNames={view && !tag ? mailboxNames : undefined}
      personal={personal}
      actions={
        <>
          {current && !view && !folder && !route.query.trim() && (
            <MailboxFilters
              mailbox={current}
              filters={filters ?? {}}
              tags={allTags.filter((x) => x.mailbox === current.name)}
              change={(next) => {
                setCursor(null);
                setNarrow({ mailbox: current.name, filters: next });
              }}
            />
          )}
          {layoutMenu}
        </>
      }
      wide={roomy && mode === "focus"}
      rows={rows}
      dated={list_.dated}
      selected={selected}
      onSelect={onSelect}
      onSelectAll={onSelectAll}
      loading={list_.status === "loading" || boxes.status === "loading"}
      error={list_.error ? list_.error.message : null}
      searching={list_.searching}
      query={query}
      onQuery={setQuery}
      filter={route.filter}
      onFilter={(f) => {
        setCursor(null);
        navigate({ filter: f });
      }}
      openId={route.thread}
      cursorId={cursor}
      onOpen={open}
      place={listPlace}
      searchNext={list_.searchNext}
      searchPrev={list_.searchPrev}
      canLoadMore={list_.canLoadMore}
      onLoadMore={list_.loadMore}
      searchRef={search}
    />
  );

  // The open conversation renders once, into `threadHost`; the slot of the current layout adopts it (no remount when
  // the reading mode or the breakpoint changes).
  const at = route.thread ? rows.findIndex((r) => r.threadId === route.thread) : -1;
  const prevId = at > 0 ? rows[at - 1]!.threadId : null;
  const nextId = at >= 0 && at < rows.length - 1 ? rows[at + 1]!.threadId : null;
  const closeThread = () => navigate({ thread: null }, { push: true });
  const thread = route.thread ? (
    <Suspense fallback={<ThreadSkeleton onBack={closeThread} showBack={overlay} />}>
      <ThreadView
        key={route.thread}
        threadId={route.thread}
        onBack={closeThread}
        // Stepping replaces the history entry, as j/k do (Back leaves the conversation, not each step).
        onPrev={prevId ? () => step(prevId) : undefined}
        onNext={nextId ? () => step(nextId) : undefined}
        showBack={overlay}
        composerRef={composer}
        actionRef={threadAction}
        // From the context panel (an earlier conversation): the list cursor follows, so j/k continue from it.
        onOpenThread={open}
        admin={me.admin}
      />
    </Suspense>
  ) : null;

  const today = overlay && thread ? null : <Today mailboxNames={mailboxNames} onOpen={open} onView={goView} />;

  // The list area of a wide window. In full and focus, an open conversation covers it; the list stays mounted
  // underneath (hidden and inert), so going back keeps its scroll and cursor.
  const panes = (
    <div className="relative h-full min-w-0">
      <div className={cn("h-full", overlay && thread && "invisible")} inert={overlay && !!thread}>
        {mode === "focus" ? (
          list
        ) : (
          <ResizablePanelGroup id="panes" orientation="horizontal" onLayoutChanged={saveList}>
            <ResizablePanel
              id="list"
              defaultSize={prefs.panes.list}
              minSize={PANE_LIMITS.list.min}
              maxSize={PANE_LIMITS.list.max}
              groupResizeBehavior="preserve-pixel-size"
              onResize={(size) => {
                sizes.current.list = size.inPixels;
              }}
            >
              {list}
            </ResizablePanel>
            <ResizableHandle />
            <ResizablePanel id="reader" minSize={PANE_LIMITS.reader.min}>
              <main className="flex h-full min-w-0 flex-col bg-background">{!overlay && thread ? <Slot host={threadHost} /> : today}</main>
            </ResizablePanel>
          </ResizablePanelGroup>
        )}
      </div>
      {overlay && thread && (
        <main className="absolute inset-0 flex min-w-0 flex-col bg-background">
          <Slot host={threadHost} />
        </main>
      )}
    </div>
  );

  return (
    // Edge to edge on a phone (viewport-fit=cover): the shell pads its content off the notch, the home indicator and,
    // in landscape, the rounded corners.
    <div className="flex h-full flex-col pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)]">
      {!online && (
        <output className="flex items-center justify-center gap-2 bg-status-waiting/15 px-4 py-1.5 text-xs font-medium text-foreground">
          <WifiOff className="size-3.5" aria-hidden="true" />
          {t("common.offline")}
        </output>
      )}
      {wide ? (
        <ResizablePanelGroup id="shell" orientation="horizontal" className="min-h-0 flex-1" onLayoutChanged={saveShell}>
          <ResizablePanel
            id="sidebar"
            panelRef={sidebarPanel}
            collapsible
            collapsedSize={PANE_LIMITS.sidebar.rail}
            minSize={PANE_LIMITS.sidebar.min}
            maxSize={PANE_LIMITS.sidebar.max}
            defaultSize={prefs.sidebarCollapsed ? PANE_LIMITS.sidebar.rail : prefs.panes.sidebar}
            groupResizeBehavior="preserve-pixel-size"
            onResize={(size) => {
              const collapsed = size.inPixels < PANE_LIMITS.sidebar.min - 1;
              sizes.current.rail = collapsed;
              if (!collapsed) sizes.current.sidebar = size.inPixels;
              setRail(collapsed);
            }}
          >
            {sidebar}
          </ResizablePanel>
          <ResizableHandle />
          <ResizablePanel id="content" minSize={PANE_LIMITS.list.min}>
            {adminSection ? (
              <div className="flex h-full min-w-0">
                <AdminView
                  section={adminSection}
                  onSection={(a) => navigate({ admin: a }, { push: true })}
                  onClose={() => navigate({ admin: null }, { push: true })}
                />
              </div>
            ) : (
              panes
            )}
          </ResizablePanel>
        </ResizablePanelGroup>
      ) : adminSection ? (
        <div className="flex min-h-0 flex-1">
          <AdminView
            section={adminSection}
            onSection={(a) => navigate({ admin: a }, { push: true })}
            onClose={() => navigate({ admin: null }, { push: true })}
          />
        </div>
      ) : (
        <main className="flex min-h-0 min-w-0 flex-1">{thread ? <Slot host={threadHost} /> : list}</main>
      )}
      {!route.thread && !adminSection && !wide && (
        <Button
          className="fixed right-[calc(1rem+env(safe-area-inset-right))] bottom-[calc(1rem+env(safe-area-inset-bottom))] size-12 rounded-full shadow-raised"
          size="icon"
          aria-label={t("threads.compose")}
          onClick={() => newMessage(mailbox)}
        >
          <PenSquare aria-hidden="true" />
        </Button>
      )}
      <Suspense fallback={null}>
        {accountOpen && <AccountDialog name={me.name} mailboxes={boxes.mailboxes} alerts={alerts} close={() => setAccountOpen(false)} />}
        {folderDialog && (
          <FolderDialog
            key={folderDialog}
            kind={folderDialog}
            close={() => setFolderDialog(null)}
            open={(id) => navigate({ admin: null, thread: id }, { push: true })}
          />
        )}
      </Suspense>
      {/* One boundary each: a part still loading never blanks one already on screen. */}
      <Suspense fallback={null}>
        {dockUsed && <ComposeDock mailboxes={boxes.mailboxes} defaultMailbox={view ? null : mailbox} onOpenThread={(id) => open(id)} />}
      </Suspense>
      <Suspense fallback={null}>{dialogsUsed && <ComposerDialogs mailboxes={boxes.mailboxes} />}</Suspense>
      <Suspense fallback={null}>{helpUsed && <ShortcutsDialog open={helpOpen} onOpenChange={setHelpOpen} />}</Suspense>
      <Suspense fallback={null}>{pickersUsed && <PickerHost />}</Suspense>
      {thread && !adminSection && createPortal(thread, threadHost)}
      {import.meta.env.DEV && <DataToggle />}
      <Suspense fallback={null}>
        <CommandPalette
          open={paletteOpen}
          onOpenChange={setPaletteOpen}
          admin={me.admin}
          mailboxes={boxes.mailboxes}
          mailbox={view ? null : mailbox}
          hasSpam={hasSpam}
          threadId={adminSection ? null : route.thread}
          layouts={roomy}
          onView={goView}
          onTag={goTag}
          onMailbox={goMailbox}
          onFolder={goFolder}
          onOpenThread={(id) => navigate({ admin: null, thread: id }, { push: true })}
          onSearch={(q) => {
            navigate({ admin: null, thread: null });
            setQuery(q);
          }}
          onCompose={() => {
            // From Administração, compose belongs to the inbox (the sent conversation opens there).
            if (adminSection) navigate({ admin: null, thread: null }, { push: true });
            newMessage(mailbox);
          }}
          onShortcuts={() => setHelpOpen(true)}
          onToggleSidebar={toggleSidebar}
          onAdmin={(section) => navigate({ admin: section, thread: null }, { push: true })}
        />
      </Suspense>
    </div>
  );
}
