import { LINK_SEND_AHEAD_MS } from "@freecorps/mail-core";
// The conversation's quick reply bar, stuck to the keyboard (KeyboardStickyView: it rides the keyboard's real frame,
// frame by frame, and rests on the home indicator when the keyboard is down). Mode is a native menu button whose glyph
// changes (Responder / Responder a todos / Nota); then attach, the field, expand (the full composer with the same
// draft) and send. What is typed is autosaved as the member's draft of this thread (`inbox:saveDraft`), restored when
// the conversation is opened again, on any of their devices. A reply waits out the undo-send delay as a pending
// message; a note goes at once (it is never emailed).
import { useConnectionState, useMutation } from "@freecorps/ember-react-native";
import { useLive } from "../live";
import { router, useIsFocused } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Alert, StyleSheet, TextInput, View, type LayoutChangeEvent, type TextInputInstance } from "react-native";
import { KeyboardStickyView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { api, type Draft, type Message, type SaveDraftArgs, type Thread } from "../api";
import { useI18n } from "../i18n";
import { useShortcuts } from "../keys";
import { useUploadOne, useUploads } from "../lib/uploads";
import { editableFormat, formattedBody, fillSavedReply } from "@freecorps/mail-email-html/compose";
import { keepUndoneCompose } from "../model/undone-compose";
import { replyVars, draftReplyMode, quoteHeader, quotedMessage, replyState, replySubject, type ReplyMode } from "../model/compose";
import { createDraftSaver, replyDraftArgs } from "../model/draft-saver";
import { replaceFailure, sendFailure, threadGone, type FailureNotice } from "../model/replace";
import { newRequestId } from "../lib/request-id";
import { keepingFrom } from "../model/sent-from";
import { useSendLater } from "../model/send";
import { corner, hairline, inputAccent, radius, spacing, type, useColors } from "../theme";
import { Icons, type IconSpec } from "./icons";
import { IconButton, MenuButton, type MenuItem } from "./native";
import { canSchedule, draftStep, releaseDraft, runScheduled, scheduleFailure } from "../model/schedule";
import { mentionChoices } from "@freecorps/mail-core";
import { notify } from "../model/undo";
import { setWhenRequest } from "../model/when-request";
import { haptics } from "../lib/haptics";
import { formatLater, laterChoices } from "../lib/when";
import { deviceTimeZone } from "../prefs";
import { usePresence } from "../presence";
import { AttachmentMenu } from "./AttachmentMenu";
import { ThemedText } from "./ui";
import { UploadStrip } from "./Uploads";

const MODE_ICON: Record<ReplyMode, IconSpec> = { reply: Icons.reply, all: Icons.replyAll, note: Icons.note };

/** The member's reply or note draft of a thread (the newest), from `inbox:drafts`. */
export function threadDraft(drafts: readonly Draft[] | undefined): Draft | null {
  return drafts?.find((d) => d.kind === "reply" || d.kind === "note") ?? null;
}

export function QuickReply({
  thread,
  messages,
  others,
  notes,
  focus,
  onClose,
  onExpand,
  onUndone,
  onBarHeight,
}: {
  thread: Thread;
  messages: readonly Message[];
  /** Who else was on the latest message received ("Responder a todos" copies them). */
  others: string[];
  /** Internal notes (not in a personal mailbox, and not before the mailbox is known). */
  notes: boolean;
  /** Focus the field when it opens (Responder), not when it shows a restored draft. */
  focus: boolean;
  /** Closed: sent, or left empty. */
  onClose(): void;
  /** Moved to the full composer: the bar hides, but its draft brings it back when the composer is dismissed. */
  onExpand(): void;
  /** "Desfazer" on a reply this bar sent: open the bar again (it reads the text back from the kept draft). */
  onUndone(): void;
  onBarHeight?(h: number): void;
}) {
  const c = useColors();
  const { t, locale, clock24 } = useI18n();
  const insets = useSafeAreaInsets();
  const input = useRef<TextInputInstance>(null);
  const threadId = thread._id;
  const drafts = useLive(api.inbox.drafts, { threadId });
  const saveDraft = useMutation(api.inbox.saveDraft);
  const deleteDraft = useMutation(api.inbox.deleteDraft);
  const replyM = useMutation(api.inbox.reply);
  const noteM = useMutation(api.inbox.note);
  const sendLater = useSendLater();
  const { connected } = useConnectionState();
  const uploads = useUploads(useUploadOne());

  const [picked, setModeState] = useState<ReplyMode>("reply");
  // Exact copies chosen in the full composer, on the web or when selecting Reply all.
  const [restored, setRestored] = useState<{ cc: string[]; bcc: string[] }>({ cc: [], bcc: [] });
  // No "all" with nobody to copy. A note stays a note (it is never emailed); it cannot be added where notes are not
  // offered (a personal mailbox, or while the mailbox is not known yet).
  const { mode, cc } = replyState(picked, others, restored.cc);
  const [text, setText] = useState("");
  const latest = useRef(text);
  latest.current = text;
  const [original, setOriginal] = useState<{text:string; html:string | undefined; markdown:boolean} | null>(null);
  const rich = (value: string) => {
    const bodyHtml = original?.markdown ? formattedBody(value) : original?.text === value ? original.html : undefined;
    return bodyHtml ? { bodyHtml } : {};
  };
  // Typed since the draft was last read: a draft saved elsewhere does not overwrite what is being written here.
  const dirty = useRef(false);
  const kind = mode === "note" ? "note" : "reply";
  const saver = useMemo(() => createDraftSaver({ save: saveDraft, remove: (id) => deleteDraft({ id }) }), [saveDraft, deleteDraft]);
  useEffect(() => () => void saver.close(), [saver]);

  // A draft from the server (this device or another) fills the bar while nothing new was typed.
  const draft = threadDraft(drafts);
  useEffect(() => {
    if (!draft || dirty.current) return;
    saver.adopt(draft._id, draft);
    setText(draft.text);
    setOriginal({text:draft.text,html:draft.bodyHtml,markdown:editableFormat(draft.text,draft.bodyHtml)});
    setRestored({ cc: draft.cc, bcc: draft.bcc });
    // From the draft alone: the mailboxes (notes, others) may not be known yet.
    setModeState(draftReplyMode(draft));
    uploads.restore(draft.attachments);
    // Only when the draft itself changes.
  }, [draft?._id, draft?.updatedAt]);

  useEffect(() => {
    if (!focus) return;
    const id = setTimeout(() => input.current?.focus(), 60);
    return () => clearTimeout(id);
  }, [focus]);

  const save = (next: { text?: string; mode?: ReplyMode; cc?: string[] }) => {
    dirty.current = true;
    const s = next.mode ? replyState(next.mode, others, next.cc ?? restored.cc) : { mode, cc };
    // Only the automatic reply-all list can be dropped with an empty body. Keep custom and blind copies.
    saver.update({ ...(s.mode === "note" ? {} : rich(next.text ?? text)), ...replyDraftArgs({ kind: s.mode === "note" ? "note" : "reply", threadId, text: next.text ?? text, cc: s.cc, autoCc: others, bcc: restored.bcc, bccShown: true, attachments: uploads.attachments }) });
  };
  const setMode = (m: ReplyMode) => {
    // A note and a reply are different drafts: the one being left goes (its text moves to the new one).
    // Also when its first save is still on its way (no id yet): `sent()` drops that one once it answers, so the next
    // save of the other kind never reuses its id.
    if ((m === "note") !== (mode === "note")) {
      const gone = saver.id();
      if (gone) void deleteDraft({ id: gone }).catch(() => {});
      saver.sent();
    }
    const copies = m === "all" ? [...new Set([...restored.cc, ...others])] : restored.cc;
    setRestored({ ...restored, cc: copies });
    setModeState(m);
    if (text.trim()) save({ mode: m, cc: copies });
    input.current?.focus();
  };
  const onChange = (v: string) => {
    setText(v);
    save({ text: v });
  };
  // Removing a file is an edit: the draft saves without it (the effect below writes once the list changes).
  const removeFile = (id: string) => {
    dirty.current = true;
    uploads.remove(id);
  };
  // A finished upload is part of the draft too (and so is one removed).
  const ready = uploads.attachments.map((a) => a.file).join(",");
  useEffect(() => {
    if (dirty.current && kind === "reply") save({});
  }, [ready]);

  const busy = mode !== "note" && (uploads.busy || uploads.failed);
  const canSend = !!text.trim() && !busy && (mode !== "note" || notes);
  // "Enviar mais tarde" (the mode menu's submenu): notes stay internal, large files have a shorter scheduling window.
  const schedulable = canSchedule(uploads.items.map((i) => ({ size: i.size })));
  // A scheduled reply waiting for the server's answer: the bar keeps its text until it confirms.
  const [scheduling, setScheduling] = useState(false);
  const clearBar = () => {
    dirty.current = false;
    setOriginal(null);
    setRestored({ cc: [], bcc: [] });
    setText("");
    uploads.clear();
    input.current?.blur();
    onClose();
  };
  const send = (sendAt?: number) => {
    const body = mode !== "note" && rich(text).bodyHtml ? text : text.trim();
    if (!canSend || scheduling) return;
    const later = sendAt !== undefined && mode !== "note";
    if (later && !schedulable.ok && sendAt! > Date.now() + LINK_SEND_AHEAD_MS) return notify(t("compose.scheduleBlocked"));
    const files = mode === "note" ? [] : uploads.attachments;
    const sentCc = cc;
    // Include the blind copies shown in the bar.
    const sentBcc = restored.bcc;
    const quoted = quotedMessage(messages);
    const header = quoted ? quoteHeader(quoted, locale, clock24) : undefined;
    const requestId = newRequestId();
    const reply = (draftId: string | null, at?: number) => keepingFrom(requestId, { mailbox: thread.mailbox, contact: thread.contact, subject: thread.subject }, () =>
      replyM({
        threadId,
        text: body,
        ...rich(body),
        requestId,
        ...(sentCc.length ? { cc: sentCc } : {}),
        ...(sentBcc.length ? { bcc: sentBcc } : {}),
        ...(files.length ? { attachments: files } : {}),
        ...(header ? { quoteHeader: header } : {}),
        ...(draftId ? { draftId } : {}),
        ...(at !== undefined ? { sendAt: at } : {}),
      }));
    // The conversation was deleted, and the draft with it: the text goes on as a new message to the same people.
    const orphan = (e: unknown, written = body) => {
      if (!threadGone(e)) return false;
      Alert.alert(t("compose.notSent"), t("compose.threadGone"));
      const restore = keepUndoneCompose({ ...rich(written), apart: true, mailbox: thread.mailbox, to: [thread.contact], cc: sentCc, bcc: sentBcc, subject: replySubject(thread.subject), text: written, attachments: files });
      router.push({ pathname: "/compose", params: { mailbox: thread.mailbox, restore } });
      return true;
    };
    // Refused for any other reason with the bar closed: the text comes back in the full composer.
    const comeBack = (e: unknown, why: FailureNotice, was?: SaveDraftArgs | null) => {
      if (replaceFailure(e) === "dropped") return;
      Alert.alert(t(why.title), t(why.body));
      const restore = keepUndoneCompose({ ...rich(body), refused: true, ...(was ? { was } : {}), mailbox: thread.mailbox, threadId, to: [], cc: sentCc, bcc: sentBcc, subject: thread.subject, text: body, attachments: files });
      router.push({ pathname: "/compose", params: { threadId, mode, restore } });
    };
    if (later) {
      // Scheduled only once the server confirms (offline: queued, "will be scheduled"); a refusal keeps the text.
      setScheduling(true);
      saver.pause();
      const when = formatLater(sendAt!, Date.now(), locale, clock24, deviceTimeZone());
      let closed = false;
      // The bar closes; the draft is released once the schedule went through (kept on a refusal).
      const leave = () => {
        closed = true;
        setScheduling(false);
        clearBar();
      };
      void runScheduled({
        connected,
        // The draft step first (written, its id known), then the send with that id: only then is anything said.
        prepare: () => draftStep(saver, connected),
        send: (prepared) => reply(prepared.used, sendAt),
        done: (prepared) => {
          releaseDraft(prepared);
          haptics.success();
          notify(t("compose.scheduledAt", { when }));
          leave();
        },
        queued: () => {
          notify(t("compose.scheduleQueued", { when }));
          leave();
        },
        later: (prepared) => {
          releaseDraft(prepared);
          notify(t("compose.scheduledAt", { when }));
        },
        failed: (e, prepared) => {
          if (closed) return void (orphan(e) || comeBack(e, scheduleFailure(e), prepared?.written));
          // Still open (online): the text stays, and editing goes on saving that same draft.
          if (orphan(e, latest.current)) return leave();
          notify(t(scheduleFailure(e).body));
          prepared?.restore();
          setScheduling(false);
        },
      });
      return;
    }
    // The pending save goes first (an undone send reads the text back from the draft); then no more saves.
    void saver.flush();
    saver.pause();
    if (mode === "note") {
      const draftId = saver.id();
      void noteM({ threadId, text: body, ...(draftId ? { draftId } : {}) }).catch(() => notify(t("common.error")));
      saver.sent(draftId);
      // The files picked for the reply are not the note's: sending it (or it failing) leaves them alone. With some, the
      // bar stays open as the reply they belong to, and saves it as that reply's draft.
      if (uploads.items.length) {
        dirty.current = true;
        setText("");
        setModeState("reply");
        saver.update(replyDraftArgs({ kind: "reply", threadId, text: "", cc: [], autoCc: [], bcc: restored.bcc, bccShown: true, attachments: uploads.attachments }));
        return;
      }
    } else
      sendLater(
        { kind: "reply", threadId, text: body, ...(sentCc.length ? { cc: sentCc } : {}) },
        () => {
          const draftId = saver.id();
          void reply(draftId).catch((e) => void (orphan(e) || comeBack(e, sendFailure(e))));
          saver.sent(draftId);
        },
        // "Desfazer": the bar opens again over the kept draft (this bar has closed by then).
        onUndone,
      );
    clearBar();
  };
  // ⌘↩ sends from the field (iPad with a keyboard).
  useShortcuts({ send: canSend && !scheduling && (() => send()) }, useIsFocused());

  const expand = () => {
    void saver.flush();
    const restore = keepUndoneCompose({ ...(mode === "note" ? {} : rich(text)), mailbox: thread.mailbox, threadId, text, cc, bcc: restored.bcc, to: [], subject: thread.subject, attachments: uploads.attachments });
    router.push({ pathname: "/compose", params: { threadId, mode, restore } });
    onExpand();
  };

  const slash = /(?:^|\s)\/([^\s/]*)$/.exec(text);
  const saved = useLive(api.inbox.savedReplies, slash ? { mailbox: thread.mailbox } : "skip");
  const boxes = useLive(api.inbox.mailboxes, slash ? {} : "skip");
  const me = useLive(api.inbox.me, slash || mode === "note" ? {} : "skip");
  const team = useLive(api.inbox.members, mode === "note" ? { mailbox: thread.mailbox } : "skip");
  const mentions = me ? mentionChoices(team ?? [], me.userId) : [];
  const fold = (v: string) => v.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  const suggestions = slash ? saved?.filter((r) => fold(r.title).includes(fold(slash[1] ?? ""))).slice(0, 6) : null;
  const insert = (template: string) => {
    const vars = replyVars({
      contact: { email: thread.contact, name: thread.contactName ?? "" },
      mailbox: boxes?.find((b) => b.name === thread.mailbox) ?? null,
      agent: me?.name ?? null,
      number: thread.number,
    });
    onChange(text.slice(0, text.lastIndexOf("/")) + fillSavedReply(template, vars));
    input.current?.focus();
  };
  const modes: Array<{ m: ReplyMode; label: string }> = [
    { m: "reply", label: t("compose.reply") },
    ...(others.length || cc.length ? [{ m: "all" as const, label: t("compose.replyAll") }] : []),
    // A restored note shows its mode even where a new one cannot be added (switching to Responder is explicit).
    ...(notes || mode === "note" ? [{ m: "note" as const, label: t("compose.note") }] : []),
  ];
  const placeholder = mode === "note" ? t("thread.notePlaceholder") : t("thread.replyPlaceholder");
  const modeLabel = modes.find((x) => x.m === mode)?.label ?? t("compose.reply");

  const laterItems: MenuItem[] = [
        ...laterChoices("send", { now: Date.now(), timeZone: deviceTimeZone(), locale, clock24 }).map((x) => ({ key: x.key, label: `${x.label} · ${x.detail}`, icon: Icons.sendLater, onPress: () => send(x.at) })),
        {
          key: "pick",
          label: t("when.pick"),
          icon: Icons.calendar,
          onPress: () => {
            setWhenRequest({ purpose: "send", custom: true, onPick: (at) => send(at) });
            router.push("/when");
          },
        },
      ];
  const menuItems: MenuItem[] = [
    { key: "close", label: t("common.close"), icon: Icons.close, onPress: onClose },
    ...(modes.length > 1 ? modes.map((x) => ({ key: x.m, label: x.label, icon: MODE_ICON[x.m], checked: x.m === mode, onPress: () => setMode(x.m) })) : []),
    ...(mode !== "note" ? [{ key: "later", label: t("compose.sendLater"), icon: Icons.sendLater, disabled: !canSend || scheduling, submenu: laterItems, onPress: () => {} }] : []),
  ];
  // While the bar is open, the member is replying here (others see "Bia está respondendo…").
  usePresence(threadId, "bar", "replying");

  const onLayout = useCallback((e: LayoutChangeEvent) => onBarHeight?.(e.nativeEvent.layout.height), [onBarHeight]);

  return (
    <KeyboardStickyView offset={{ closed: 0, opened: insets.bottom }}>
      <View
        onLayout={onLayout}
        style={[styles.bar, { backgroundColor: c.surface, borderTopColor: c.separator, paddingBottom: Math.max(insets.bottom, spacing.sm) }]}
      >
        {mode === "note" && mentions.length ? <MenuButton label={t("thread.mention")} icon={Icons.account}
          items={mentions.map(({userId,name}) => ({ key:userId, label:name, onPress: () => {
            onChange(text.trimEnd() + (text.trim() ? " " : "") + `@[${name}] `);
            input.current?.focus();
          } }))} /> : null}
        {cc.length ? <ThemedText numberOfLines={2} variant="footnote" tone="secondary">{t("compose.cc")} · {cc.join(", ")}</ThemedText> : null}
        {mode !== "note" && restored.bcc.length ? <ThemedText numberOfLines={2} variant="footnote" tone="secondary">{t("compose.bcc")} · {restored.bcc.join(", ")}</ThemedText> : null}
        {mode !== "note" && original?.html && !original.markdown && original.text === text ? <ThemedText variant="footnote" tone="secondary">{t("compose.foreign")}</ThemedText> : null}
        {suggestions?.length ? <MenuButton label={t("compose.savedReplies")} icon={Icons.note} items={suggestions.map((r) => ({ key: r._id, label: r.title, onPress: () => insert(r.text) }))} /> : null}
        {mode !== "note" ? <UploadStrip items={uploads.items} onRetry={uploads.retry} onRemove={removeFile} /> : null}
        <View style={styles.row}>
          {menuItems.length ? (
            <View style={styles.ctrl}>
              <MenuButton variant="icon" icon={MODE_ICON[mode]} label={t("compose.mode", { mode: modeLabel })} items={menuItems} />
            </View>
          ) : null}
          {mode !== "note" ? (
            <View style={styles.ctrl}>
              <AttachmentMenu add={uploads.add} onEdit={() => {dirty.current = true;}} onDone={() => input.current?.focus()} />
            </View>
          ) : null}
          <View style={[styles.field, { backgroundColor: mode === "note" ? c.noteBackground : c.groupedBackground, borderColor: c.separator }]}>
            <TextInput
              ref={input}
              multiline
              value={text}
              onChangeText={onChange}
              placeholder={placeholder}
              placeholderTextColor={c.tertiaryText}
              accessibilityLabel={placeholder}
              {...inputAccent(c)}
              style={[styles.input, { color: c.labelText }]}
            />
          </View>
          <View style={styles.ctrl}>
            <IconButton variant="plain" icon={Icons.expand} label={t("compose.expand")} onPress={() => void expand()} disabled={uploads.busy} />
          </View>
          <View style={styles.ctrl}>
            <IconButton icon={mode === "note" ? Icons.note : Icons.send} label={mode === "note" ? t("thread.addNote") : scheduling ? t("compose.scheduling") : t("thread.send")} onPress={() => send()} disabled={!canSend || scheduling} />
          </View>
        </View>
      </View>
    </KeyboardStickyView>
  );
}

const styles = StyleSheet.create({
  bar: { borderTopWidth: hairline, paddingTop: spacing.sm },
  row: { flexDirection: "row", alignItems: "flex-end", gap: spacing.xs, paddingHorizontal: spacing.sm },
  // Every control centers on the one-line field's height, and stays at the bottom as the field grows.
  ctrl: { height: 40, justifyContent: "center", alignItems: "center", minWidth: 32 },
  field: { flex: 1, minHeight: 40, ...corner(radius.lg), borderWidth: hairline, justifyContent: "center" },
  input: { fontSize: type.callout.fontSize, lineHeight: type.callout.lineHeight, maxHeight: 140, paddingHorizontal: spacing.md, paddingTop: spacing.sm, paddingBottom: spacing.sm },
});
