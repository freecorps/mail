import { LINK_SEND_AHEAD_MS } from "@freecorps/mail-core";
// The full composer: a reply (expanded from the quick reply bar), a forward, or a new message. A form sheet with
// detents on iOS (pull it to half to read the conversation behind), the Material full-screen dialog on Android (close
// and send in its top app bar). Mail's layout: Para / Cc as token rows with suggestions from the mail on the device,
// De (a new message only), Assunto, the body, then the files, saved replies and the signature that will go under the
// text (with a switch for this message). Everything typed is the member's draft (autosaved, on every device);
// closing a composer with something in it asks "Descartar rascunho?". Sending waits out the undo-send delay.
//
// Optional Markdown formatting keeps the input native. A preview uses the same isolated reader as delivered mail.
import { EmailHtmlView } from "../components/EmailHtmlView";
import { useConnectionState, useMutation, useQuerySnapshot } from "@freecorps/ember-react-native";
import { useLive } from "../live";
import { COMPOSER_LIMITS, editableFormat, formattedBody, fillSavedReply } from "@freecorps/mail-email-html/compose";
import { Switch } from "@expo/ui";
import { BrandHost } from "../components/native/brand-host";
import { router, Stack, useIsFocused, useLocalSearchParams, usePreventRemove } from "expo-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { ActionSheetIOS, Alert, StyleSheet, TextInput, View } from "react-native";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { api, type Draft, type DraftKind, type Mailbox, type Message, type SaveDraftArgs, type Thread } from "../api";
import { Icons, useMaterialSource, useToolbarIcon } from "../components/icons";
import { TokenField } from "../components/token-field";
import { AttachmentMenu } from "../components/AttachmentMenu";
import { UploadStrip } from "../components/Uploads";
import { EmptyState, IconButton, Loading, MenuButton, Separator, ThemedText } from "../components/ui";
import { useI18n } from "../i18n";
import { useShortcuts } from "../keys";
import { formatFull } from "../lib/format";
import { useUploadOne, useUploads } from "../lib/uploads";
import { addressOf, contactsFrom, insertText, quoteHeader, quotedMessage, replySubject, replyVars, validToken, withTyped, type ReplyMode } from "../model/compose";
import { createDraftSaver, draftHasContent, replyDraftArgs } from "../model/draft-saver";
import { isPersonal } from "../model/threads";
import { forwardedFiles, forwardSubject, forwardText, replyAllCc } from "../model/forward";
import type { AttachmentArg } from "../lib/uploads";
import { replaceFailure, sendFailure, sendReplacement, threadGone } from "../model/replace";
import { keepUndoneCompose, sameDraft, takeUndoneCompose } from "../model/undone-compose";
import { emberClient } from "../ember";
import { newRequestId } from "../lib/request-id";
import { keepingFrom } from "../model/sent-from";
import { useSendLater } from "../model/send";
import { canSchedule, canUndoReplace, draftStep, releaseDraft, runScheduled, scheduleFailure, type PreparedDraft } from "../model/schedule";
import { rememberScheduledForward } from "../model/scheduled-forwards";
import { mentionChoices } from "@freecorps/mail-core";
import { notify } from "../model/undo";
import { setWhenRequest } from "../model/when-request";
import { haptics } from "../lib/haptics";
import { formatLater, laterChoices } from "../lib/when";
import { deviceTimeZone, useUndoSendDelay } from "../prefs";
import { usePresence } from "../presence";

import { corner, disabledTint, hairline, inputAccent, radius, screenEdge, spacing, type, useColors } from "../theme";

type Params = { threadId?: string; mode?: string; forwardThread?: string; forwardMessage?: string; mailbox?: string; to?: string; draftId?: string; restore?: string };

/** What the composer writes, and where it goes. */
const NO_CID = {};

type Init = {
  bodyHtml?: string | undefined;
  replaceEmailId?: string;
  replaceAt?: number;
  replaceFiles?: string[];
  /** Kept apart from the thread's drafts: it replaces a scheduled message, or did until that one was gone. */
  apart?: boolean;
  signature?: boolean;
  /** It came back from memory: its Cc is the one it had, not reply all's. */
  kept?: boolean;
  refused?: boolean;
  kind: DraftKind;
  mode: ReplyMode;
  threadId?: string;
  messageId?: string;
  mailbox: string | null;
  to: string[];
  cc: string[];
  bcc?: string[];
  subject: string;
  text: string;
  draft: Draft | null;
  /** A forward: the original's files, which go along. */
  files?: string[];
  /** An undone new message whose draft had no id yet: its files, already uploaded. */
  attachments?: AttachmentArg[];
};

/** What a send carries, as written. */
type Written = { to: string[]; cc: string[]; bcc: string[]; subject: string; text: string; bodyHtml?: string; files: AttachmentArg[] };

export function ComposeScreen() {
  const p = useLocalSearchParams<Params>();
  // "Desfazer" on a new message whose draft had no id yet: what it had, read once when the sheet opens.
  const [undone] = useState(() => takeUndoneCompose(p.restore));
  const threadId = p.threadId ?? p.forwardThread ?? null;
  const live = useQuerySnapshot(api.inbox.thread, threadId ? { threadId } : "skip");
  // The conversation went away while this was being written: what is typed stays on screen.
  const known = useRef(live.value);
  if (live.value) known.current = live.value;
  const detail = live.value ?? known.current;
  // The member's drafts: of this thread (reply/note/forward), or all of them (a new message, or `draftId`).
  const drafts = useLive(api.inbox.drafts, threadId ? { threadId } : {});
  // Offline with nothing cached the drafts never come: start without them after a moment.
  const [waited, setWaited] = useState(false);
  useEffect(() => {
    // A refused send waits longer: started without them, its own draft would stay behind as a second copy.
    const id = setTimeout(() => setWaited(true), undone?.refused ? 8000 : 1500);
    return () => clearTimeout(id);
  }, []);
  const { t, locale, clock24 } = useI18n();
  const boxes = useLive(api.inbox.mailboxes, {});
  // The form adopts a draft when it mounts. A draft picked from "Rascunhos", or one that arrives late (offline), mounts
  // it again, until the member has typed, sent or discarded: from then on this form stays.
  const edited = useRef(false);
  const frozen = useRef<string | null>(null);
  // A send that came back refused: the draft it goes on with, if that is still there.
  const own = useRef<string | false | null>(null);
  // A note needs to know the thread's mailbox is not personal (no internal notes there).
  if (threadId && !detail && live.status !== "loading") return <EmptyState icon={Icons.error} title={t("thread.notFound")} />;
  if ((threadId && !detail) || ((!undone || (undone.apart && threadId) || undone.refused) && !drafts && !waited) || (p.mode === "note" && !boxes)) return <Loading />;
  // Decided once: from then on that draft follows what is typed here.
  if (undone?.refused && own.current === null) {
    // A new message whose draft had no id yet is known by what it holds.
    const draft = drafts?.find((d) => (threadId ? d.kind === (p.forwardThread ? "forward" : "reply") : p.draftId ? d._id === p.draftId : d.kind === "compose" && !!undone.was && sameDraft(d, undone)));
    own.current = draft && sameDraft(draft, undone, p.forwardMessage) ? draft._id : false;
  }
  const apart = !!(undone?.replaceEmailId || undone?.apart || (undone?.refused && !own.current));
  // Its own draft may hold an older text: what was sent wins.
  const list = apart ? [] : (drafts ?? []).map((d) => undone?.refused && d._id === own.current
    ? { ...d, to: undone.to, cc: undone.cc, bcc: undone.bcc ?? [], subject: undone.subject, text: undone.text, attachments: undone.attachments } : d);

  let init: Init;
  if (p.forwardThread && p.forwardMessage && detail) {
    const m = detail.messages.find((x) => x._id === p.forwardMessage);
    if (!m) return <Loading />;
    const draft = list.find((d) => d.kind === "forward") ?? null;
    // "Editar" on a scheduled forward: what it had.
    const back = draft ? null : undone;
    init = {
      kind: "forward",
      mode: "reply",
      threadId: detail.thread._id,
      messageId: m._id,
      mailbox: m.mailbox,
      to: draft?.to ?? back?.to ?? [],
      cc: draft?.cc ?? back?.cc ?? [],
      ...(back?.bcc?.length ? { bcc: back.bcc } : {}),
      subject: draft?.subject ?? back?.subject ?? forwardSubject(m.subject || detail.thread.subject),
      text:
        draft?.text ??
        back?.text ??
        forwardText(m, { header: t("forward.header"), from: t("forward.from"), date: t("forward.date"), subject: t("forward.subject"), to: t("forward.to") }, formatFull(m.at, locale, clock24)),
      draft,
      files: forwardedFiles(m.attachments).map((a) => a.filename),
      ...(back?.attachments.length ? { attachments: back.attachments } : {}),
    };
  } else if (p.threadId && detail) {
    const personal = isPersonal(boxes ?? [], detail.thread.mailbox);
    const mode: ReplyMode = p.mode === "note" && !personal ? "note" : p.mode === "all" ? "all" : "reply";
    const kind: DraftKind = mode === "note" ? "note" : "reply";
    const current = list.find((d) => d.kind === kind) ?? null;
    const back = undone?.threadId === detail.thread._id ? undone : null;
    // The bar's last keystrokes can be newer than the reactive draft. Keep the id for subsequent saves.
    const draft = current && back ? { ...current, text: back.text, cc: back.cc, bcc: back.bcc ?? [], attachments: back.attachments } : current;
    init = {
      kind,
      mode,
      threadId: detail.thread._id,
      mailbox: detail.thread.mailbox,
      to: [],
      cc: draft?.cc ?? back?.cc ?? [],
      ...(back?.bcc?.length ? { bcc: back.bcc } : {}),
      subject: replySubject(detail.thread.subject),
      text: draft?.text ?? back?.text ?? "",
      draft,
      ...(back?.attachments.length ? { attachments: back.attachments } : {}),
    };
  } else {
    const draftId = own.current || p.draftId;
    const draft = draftId ? (list.find((d) => d._id === draftId) ?? null) : null;
    const back = draft ? null : undone;
    init = {
      kind: "compose",
      mode: "reply",
      mailbox: (draft?.mailbox ?? back?.mailbox ?? p.mailbox) || null,
      to: draft?.to ?? back?.to ?? (p.to ? [p.to] : []),
      cc: draft?.cc ?? back?.cc ?? [],
      ...(back?.bcc?.length ? { bcc: back.bcc } : {}),
      subject: draft?.subject ?? back?.subject ?? "",
      text: draft?.text ?? back?.text ?? "",
      draft,
      ...(back?.attachments.length ? { attachments: back.attachments } : {}),
    };
  }
  const key = `${p.draftId ?? ""}:${init.draft?._id ?? ""}`;
  if (!edited.current) frozen.current = key;
  return (
    <Composer
      key={frozen.current ?? key}
      init={{ ...init, bodyHtml: undone && undone.text === init.text ? undone.bodyHtml : init.draft?.bodyHtml, replaceEmailId: undone?.replaceEmailId, replaceAt: undone?.replaceAt, replaceFiles: undone?.replaceFiles, apart, kept: !!undone, refused: !!undone?.refused, signature: undone?.signature }}
      thread={detail?.thread ?? null}
      messages={detail?.messages ?? []}
      // A new conversation gets a draft of its own; a thread has one per kind, which may hold something else.
      canDraft={init.kind === "compose" || !!drafts?.every((d) => d.kind !== init.kind)}
      composeDrafts={p.threadId || p.forwardThread || p.draftId ? [] : list.filter((d) => d.kind === "compose")}
      onEdit={() => {
        edited.current = true;
      }}
    />
  );
}

function Composer({ init, thread, messages, canDraft, composeDrafts, onEdit }: { init: Init; thread: Thread | null; messages: readonly Message[]; canDraft: boolean; composeDrafts: Draft[]; onEdit(): void }) {
  const c = useColors();
  const { t, locale, clock24 } = useI18n();
  const ios = process.env.EXPO_OS === "ios";
  const mailboxes = useLive(api.inbox.mailboxes, {}) ?? [];
  const me = useLive(api.inbox.me, {});
  const recent = useLive(api.inbox.contacts, {});
  const saveDraft = useMutation(api.inbox.saveDraft);
  const deleteDraft = useMutation(api.inbox.deleteDraft);
  const replyM = useMutation(api.inbox.reply);
  const noteM = useMutation(api.inbox.note);
  const composeM = useMutation(api.inbox.compose);
  const forwardM = useMutation(api.inbox.forward);
  const sendLater = useSendLater();
  const undoDelay = useUndoSendDelay();
  const { connected } = useConnectionState();
  // A scheduled send waiting for the server's answer (the composer stays open until it confirms).
  const [scheduling, setScheduling] = useState(false);
  const uploads = useUploads(useUploadOne());
  // The scheduled message this one replaces, until the server says it is gone: then this is a message of its own.
  const [replaces, setReplaces] = useState(init.replaceEmailId);
  // Whether it is saved as a draft: not while it replaces another, nor over a draft the thread already has.
  const [drafted, setDrafted] = useState(() => !init.apart || (!init.replaceEmailId && canDraft));

  const { kind, mode } = init;
  const note = kind === "note";
  const isReply = kind === "reply";
  const [mailbox, setMailbox] = useState<string | null>(init.mailbox);
  const from = mailbox ?? mailboxes[0]?.name ?? null;
  const team = useLive(api.inbox.members, note && from ? { mailbox: from } : "skip");
  const mentions = me ? mentionChoices(team ?? [], me.userId) : [];
  const box: Mailbox | undefined = mailboxes.find((b) => b.name === from);
  const own = useMemo(() => mailboxes.map((b) => b.address), [mailboxes]);
  const others = useMemo(() => (thread ? replyAllCc(messages as Message[], box?.address ?? "", thread.contact) : []), [messages, thread, box?.address]);
  const [to, setTo] = useState<string[]>(init.to);
  const [cc, setCc] = useState<string[]>(init.draft || init.kept ? init.cc : mode === "all" ? others : init.cc);
  const [bcc, setBcc] = useState<string[]>(init.draft?.bcc ?? init.bcc ?? []);
  // What is still being typed in each recipients row: it counts as a token when sending and in the draft.
  const [typed, setTyped] = useState({ to: "", cc: "", bcc: "" });
  const toNow = withTyped(to, typed.to);
  const ccNow = withTyped(cc, typed.cc);
  const bccNow = withTyped(bcc, typed.bcc);
  // Only what the member does is an edit (it saves the draft, and keeps this form over a draft that arrives later):
  // the mailboxes loading, a restored file finishing or reply all's Cc filling in are not.
  const touched = useRef(false);
  const ccTouched = useRef(false);
  const touch = () => {
    if (touched.current) return;
    touched.current = true;
    onEdit();
  };
  // Reply all opened before the mailboxes loaded: the others are known only now (the Cc stays the member's once touched).
  useEffect(() => {
    if (!init.apart && !init.draft && mode === "all" && !ccTouched.current && others.length) setCc((prev) => (prev.length ? prev : others));
  }, [init.draft, mode, others]);
  const [subject, setSubject] = useState(init.subject);
  const [body, setBody] = useState(init.text);
  const [original] = useState(() => ({ text: init.text, html: init.bodyHtml }));
  const [markdown, setMarkdown] = useState(() => editableFormat(init.text, init.bodyHtml));
  const [preview, setPreview] = useState(false);
  const [details, setDetails] = useState(() => !!(init.cc.length || init.bcc?.length || mode === "all"));
  const foreign = useMemo(() => original.html && !editableFormat(original.text, original.html) ? original.html : undefined, [original]);
  const bodyHtml = useMemo(() => note ? undefined : markdown ? formattedBody(body) : body === original.text ? foreign : undefined,
    [note, markdown, body, original.text, foreign]);
  const rich = bodyHtml ? { bodyHtml } : {};
  const tooLong = body.length > COMPOSER_LIMITS.text || (bodyHtml?.length ?? 0) > COMPOSER_LIMITS.body;
  const [withSignature, setWithSignature] = useState(init.signature ?? true);
  // A recipients row with an address that is not valid (shown under that row).
  const [invalid, setInvalid] = useState<{ field: "to" | "cc" | "bcc"; message: string } | null>(null);
  const done = useRef(false);
  // "Descartar" while a schedule was on its way: refused, it stays discarded.
  const discarded = useRef(false);
  // "Manter rascunho" then: it is in Rascunhos.
  const keptDraft = useRef(false);
  // Sent: the guard below comes off first (a render), then the sheet closes, or gives way to the message it became.
  const [leaving, setLeaving] = useState<boolean | { pathname: "/compose"; params: Record<string, string> }>(false);
  useEffect(() => {
    if (leaving === true) router.back();
    else if (leaving) router.replace(leaving);
  }, [leaving]);
  // The draft's files come in once, when the form mounts over it: a later copy of the same draft (a save that was on
  // its way, from here or another device) must not bring back a file removed since.
  const filesRestored = useRef(false);
  useEffect(() => {
    if (filesRestored.current) return;
    const files = init.draft?.attachments.length ? init.draft.attachments : (init.attachments ?? []);
    if (!files.length) return;
    filesRestored.current = true;
    uploads.restore(files);
  }, [init.draft, init.attachments, uploads.restore]);

  const contacts = useMemo(() => contactsFrom([...(recent?.threads ?? []), ...(thread ? [thread] : [])], [...(recent?.messages ?? []), ...messages], own), [recent, thread, messages, own]);
  const signature = useLive(api.inbox.signature, from && !note ? { mailbox: from } : "skip");
  const saved = useLive(api.inbox.savedReplies, from ? { mailbox: from } : "skip") ?? [];

  // ---- Draft -------------------------------------------------------------------------------------------------------
  const saver = useMemo(() => createDraftSaver({ save: saveDraft, remove: (id) => deleteDraft({ id }) }), [saveDraft, deleteDraft]);
  useEffect(() => {
    if (init.draft) saver.adopt(init.draft._id, init.draft);
  }, [init.draft, saver]);
  const fields = { ...rich, to: toNow, cc: ccNow, bcc: bccNow, subject, text: body, attachments: uploads.attachments };
  const draftArgs = (): SaveDraftArgs =>
    (isReply || note) && init.threadId
      ? { ...rich, ...replyDraftArgs({ kind: note ? "note" : "reply", threadId: init.threadId, text: body, cc: ccNow, autoCc: others, bcc: bccNow, bccShown: true, attachments: uploads.attachments }) }
      : {
          kind,
          ...(init.threadId ? { threadId: init.threadId } : {}),
          ...(init.messageId ? { messageId: init.messageId } : {}),
          ...(kind === "compose" && from ? { mailbox: from } : {}),
          ...fields,
        };
  const readyFiles = uploads.attachments.map((a) => a.file).join(",");
  useEffect(() => {
    // Only after the member changed something (not what was loaded), and never after the send.
    if (!drafted || !touched.current || done.current) return;
    saver.update(draftArgs());
  }, [to, cc, bcc, typed, subject, body, bodyHtml, readyFiles, from, drafted]);
  // It came back after a refusal, with no draft yet or an older one: saved right away, as if just typed.
  useEffect(() => {
    if (!(init.apart || init.refused) || init.replaceEmailId || !drafted) return;
    touch();
    saver.update(draftArgs());
  }, []);
  // A forward starts with the quoted original and its subject: it counts as written once anything the member controls
  // changed (text, any recipient row, subject, files).
  const forwardEdited = body !== init.text || toNow.length > 0 || ccNow.length > 0 || bccNow.length > 0 || subject !== init.subject || uploads.items.length > 0;
  // A reply counts what its draft would carry (a Cc or Bcc the member added, not reply all's Cc).
  const hasContent =
    draftHasContent(isReply && init.threadId ? draftArgs() : isReply || note ? { text: body, attachments: uploads.attachments } : fields) &&
    (kind !== "forward" || forwardEdited);

  // "Descartar rascunho?" when closing a composer with something in it (a swipe down, Cancelar, Back).
  usePreventRemove(hasContent && !leaving, () => {
    // The guard comes off (a render), then the sheet closes: dispatching the blocked action while it is still on
    // would ask again.
    const leave = () => setLeaving(true);
    const discard = () => {
      onEdit();
      done.current = discarded.current = true;
      void saver.discard();
      leave();
    };
    const keep = () => {
      done.current = keptDraft.current = true;
      void saver.close();
      leave();
    };
    if (!drafted) {
      Alert.alert(t("compose.discardTitle"), replaces ? t("compose.replacing") : undefined, [
        { text: t("compose.keepEditing"), style: "cancel" },
        { text: t("compose.discard"), style: "destructive", onPress: discard },
      ]);
      return;
    }
    if (ios)
      ActionSheetIOS.showActionSheetWithOptions(
        { title: t("compose.discardTitle"), message: t("compose.discardBody"), options: [t("compose.discard"), t("compose.keepDraft"), t("compose.keepEditing")], destructiveButtonIndex: 0, cancelButtonIndex: 2 },
        (i) => (i === 0 ? discard() : i === 1 ? keep() : undefined),
      );
    else
      Alert.alert(t("compose.discardTitle"), t("compose.discardBody"), [
        { text: t("compose.keepEditing"), style: "cancel" },
        { text: t("compose.discard"), style: "destructive", onPress: discard },
        { text: t("compose.keepDraft"), onPress: keep },
      ]);
  });
  useEffect(() => () => void (done.current ? undefined : saver.close()), [saver]);

  // ---- Send --------------------------------------------------------------------------------------------------------
  const busy = !note && (uploads.busy || uploads.failed);
  // Send is offered once there is something to send; an address that is not valid stops it with an error on its row.
  const ready = !tooLong && !!body.trim() && !busy && (isReply || note || toNow.length > 0) && (kind !== "compose" || !!from);
  // Large files go as links, limiting scheduling to six days. Include the forwarded files in the total.
  const forwarded = kind === "forward" && init.messageId ? forwardedFiles(messages.find((m) => m._id === init.messageId)?.attachments ?? []) : [];
  const schedulable = canSchedule([...uploads.items.map((i) => ({ size: i.size })), ...forwarded.map((a) => ({ size: a.size ?? 0 }))]);
  // The files the original carried open nothing once it is gone (they may be a colleague's): only the ones added here.
  const originals = init.replaceFiles ?? (init.replaceEmailId ? init.attachments?.map((a) => a.file) : undefined) ?? [];
  const ownFiles = (files: AttachmentArg[]) => files.filter((f) => !originals.includes(f.file));
  const goneNotice = (files: AttachmentArg[]) => t(ownFiles(files).length < files.length ? "compose.replaceGoneFiles" : "compose.replaceGone");
  // What stops a send with the composer open, or brings it back: an alert, since the app's notices show under the sheet.
  const notSent = (why: string) => Alert.alert(t("compose.notSent"), why);
  const failed = (e: unknown) => {
    const why = sendFailure(e);
    Alert.alert(t(why.title), t(why.body));
  };
  // What was sent, kept to come back in a composer (`gone`: the scheduled message it replaced is no longer there;
  // `refused`, `was`: see `UndoneCompose`). An edited scheduled message has no draft: this is all there is of it.
  const restored = (o: Written, { gone = false, refused = false, was }: { gone?: boolean; refused?: boolean; was?: SaveDraftArgs | null } = {}) =>
    keepUndoneCompose({
      ...(o.bodyHtml ? { bodyHtml: o.bodyHtml } : {}),
      ...(refused ? { refused, ...(was ? { was } : {}) } : {}),
      ...(gone || (!replaces && !drafted) ? { apart: true } : {}),
      ...(replaces && !gone ? { replaceEmailId: replaces, replaceFiles: originals, ...(init.replaceAt !== undefined ? { replaceAt: init.replaceAt } : {}) } : {}),
      ...(isReply && init.threadId ? { threadId: init.threadId } : {}),
      signature: withSignature,
      mailbox: from ?? "",
      to: o.to,
      cc: o.cc,
      bcc: o.bcc,
      subject: o.subject.trim(),
      text: o.text,
      attachments: gone ? ownFiles(o.files) : o.files,
    });
  // A reply or forward names only its conversation: where it was written from is kept until it is answered.
  const fromThread = (requestId: string, run: () => Promise<{ emailId: string }>) =>
    keepingFrom(requestId, { mailbox: from ?? "", contact: thread?.contact ?? "", subject: thread?.subject ?? "", files: forwarded.length > 0 }, run);
  const latest = useRef<Written>(null!);
  latest.current = { ...rich, to: toNow, cc: ccNow, bcc: bccNow, subject, text: body, files: uploads.attachments };
  // Its conversation was deleted, and the draft with it: the text goes on as a new message to the same people. A
  // scheduled forward lives in a conversation of its own and is still pending: the new message goes on replacing it, and
  // takes over the files of the deleted message, which the pending one carries too.
  const orphan = (e: unknown, tapped: Written) => {
    if (kind === "compose" || !threadGone(e)) return false;
    // Still open while it was being scheduled: with what was typed since.
    const o = done.current ? tapped : latest.current;
    const pending = kind === "forward" && replaces;
    const taken = pending ? forwarded.map((a) => ({ file: a.file, filename: a.filename, contentType: a.contentType })) : [];
    const kept = pending ? [...taken, ...o.files] : ownFiles(o.files);
    notSent(t(kept.length < o.files.length || (!pending && forwarded.length) ? "compose.threadGoneFiles" : "compose.threadGone"));
    const restore = keepUndoneCompose({
      ...(o.bodyHtml ? { bodyHtml: o.bodyHtml } : {}),
      ...(pending ? { replaceEmailId: replaces, replaceFiles: [...originals, ...taken.map((a) => a.file)], ...(init.replaceAt !== undefined ? { replaceAt: init.replaceAt } : {}) } : { apart: true }),
      signature: withSignature, mailbox: from ?? "",
      to: isReply ? (thread ? [thread.contact] : []) : o.to, cc: o.cc, bcc: o.bcc, subject: o.subject.trim(), text: o.text, attachments: kept,
    });
    const next = { pathname: "/compose" as const, params: { ...(from ? { mailbox: from } : {}), restore } };
    if (done.current) router.push(next);
    else {
      // Still open (scheduling online): the new message takes this one's place.
      done.current = true;
      setLeaving(next);
    }
    return true;
  };
  const send = (sendAt?: number) => {
    // `done`: a second tap while the sheet closes is the same send.
    if (!ready || scheduling || done.current) return;
    const later = sendAt !== undefined;
    if (later && !schedulable.ok && sendAt! > Date.now() + LINK_SEND_AHEAD_MS) return Alert.alert(t("compose.scheduleBlocked"));
    // What is still being typed becomes a token (so a bad address shows as one, in red).
    if (typed.to.trim() || typed.cc.trim() || typed.bcc.trim()) {
      setTo(toNow);
      setCc(ccNow);
      setBcc(bccNow);
      setTyped({ to: "", cc: "", bcc: "" });
    }
    if (!note) {
      const badTo = isReply ? undefined : toNow.find((x) => !validToken(x));
      const badCc = ccNow.find((x) => !validToken(x));
      const badBcc = bccNow.find((x) => !validToken(x));
      if (badTo !== undefined || badCc !== undefined || badBcc !== undefined) {
        if (badCc !== undefined || badBcc !== undefined) setDetails(true);
        setInvalid({ field: badTo !== undefined ? "to" : badCc !== undefined ? "cc" : "bcc", message: t("compose.invalidAddress", { address: (badTo ?? badCc ?? badBcc)! }) });
        return;
      }
    }
    const to = toNow;
    const cc = ccNow;
    const bcc = bccNow;
    const text = bodyHtml ? body : body.trim();
    const files = uploads.attachments;
    const sent = { ...rich, to, cc, bcc, subject, text, files };
    // With no draft behind it, it would wait in the queue with the composer closed: refused later, the text is lost.
    if (!drafted && !connected) return notSent(t(replaces ? "compose.replaceOffline" : "common.offline"));
    // Its draft leaves the lists with the send: this form stays the one that closes, or keeps the text.
    onEdit();
    if (later || (replaces && !canUndoReplace({ originalAt: init.replaceAt, now: Date.now(), delayMs: undoDelay * 1000 }))) return schedule(sendAt ?? 0, sent);
    // The pending save goes first (an undone send gets the text back from the draft); then no more saves.
    void saver.flush();
    saver.pause();
    done.current = true;
    // One id for this send, whatever its retries (the server sends it once).
    // A scheduled send carries its time; it goes through the same mutation (optimistic, queued offline, one requestId).
    const extra = {
      ...rich,
      ...(files.length ? { attachments: files } : {}),
      ...(bcc.length ? { bcc } : {}),
      ...(withSignature ? {} : { signature: false }),
      ...(replaces ? { replaceEmailId: replaces } : {}),
      requestId: newRequestId(),
    };
    const draftId = () => saver.id() ?? undefined;
    const open = (params: Record<string, string>, gone = false) => router.push({ pathname: "/compose", params: drafted ? params : { ...params, restore: restored(sent, { gone }) } });
    const reopen = (params: Record<string, string>) => () => open(params);
    // The new version of a scheduled message: whatever stops it after the sheet closed, the text comes back.
    const deliver = (run: () => Promise<unknown>, params: Record<string, string>) => {
      // From memory, over its draft if there is one: a draft first saved offline goes away with the send.
      if (!replaces) return void run().catch((e) => {
        if (orphan(e, sent) || replaceFailure(e) === "dropped") return;
        failed(e);
        router.push({ pathname: "/compose", params: { ...params, restore: restored(sent, { refused: true }) } });
      });
      void sendReplacement({
        connected: () => emberClient.connectionState().connected,
        send: run,
        offline: () => (notSent(t("compose.replaceOffline")), open(params)),
        gone: () => (notSent(goneNotice(files)), open(params, true)),
        failed: (e) => orphan(e, sent) || (failed(e), open(params)),
      });
    };
    if (note && init.threadId) {
      const id = draftId();
      void noteM({ threadId: init.threadId, text, ...(id ? { draftId: id } : {}) }).catch(() => notify(t("common.error")));
      saver.sent(id);
    } else if (isReply && init.threadId) {
      const quoted = quotedMessage(messages);
      const header = quoted ? quoteHeader(quoted, locale, clock24) : undefined;
      const threadId = init.threadId;
      const back = { threadId, mode: cc.length ? "all" : "reply" };
      sendLater(
        { kind: "reply", threadId, text, ...(cc.length ? { cc } : {}) },
        () => {
          const id = draftId();
          deliver(() => fromThread(extra.requestId, () => replyM({ threadId, text, ...(cc.length ? { cc } : {}), ...extra, ...(header ? { quoteHeader: header } : {}), ...(id ? { draftId: id } : {}) })), back);
          saver.sent(id);
        },
        reopen(back),
      );
    } else if (kind === "forward" && init.threadId && init.messageId) {
      const args = { threadId: init.threadId, messageId: init.messageId, to: to.map((x) => x.trim()), ...(cc.length ? { cc } : {}), subject: subject.trim(), text, ...extra };
      const back = { forwardThread: init.threadId, forwardMessage: init.messageId };
      sendLater(
        { kind: "forward", threadId: init.threadId, text },
        () => {
          const id = draftId();
          deliver(() => fromThread(extra.requestId, () => forwardM({ ...args, ...(id ? { draftId: id } : {}) })), back);
          saver.sent(id);
        },
        reopen(back),
      );
    } else if (from) {
      const args = { mailbox: from, to: to.map((x) => x.trim()), ...(cc.length ? { cc } : {}), subject: subject.trim(), text, ...extra };
      sendLater(
        { kind: "compose", text },
        () => {
          const id = draftId();
          deliver(() => composeM({ ...args, ...(id ? { draftId: id } : {}) }), { mailbox: from, ...(id ? { draftId: id } : {}) });
          saver.sent(id);
        },
        () => {
          // Its draft's id may not be known yet (first save on its way, or queued offline): what it had comes back from
          // memory then, so the sheet never opens empty.
          const id = saver.id();
          const restore = restored(sent);
          router.push({ pathname: "/compose", params: id ? { draftId: id, restore } : { mailbox: from, restore } });
        },
      );
    }
    setLeaving(true);
  };

  /**
   * "Enviar mais tarde": the same send with `sendAt` (one requestId, queued offline), with no undo delay (it can be
   * canceled from the conversation until it goes). It counts as scheduled only once the server confirms: until then the
   * composer stays open ("Agendando…"), and a refusal keeps the text and the draft. Offline it is queued: the sheet
   * closes saying it will be scheduled when the connection is back, and how it ended is said when it reaches the server.
   */
  const schedule = (sendAt: number, o: Written) => {
    if (scheduling) return;
    setScheduling(true);
    saver.pause();
    const when = formatLater(sendAt, Date.now(), locale, clock24, deviceTimeZone());
    const extra = {
      ...rich,
      ...(o.files.length ? { attachments: o.files } : {}),
      ...(o.bcc.length ? { bcc: o.bcc } : {}),
      ...(withSignature ? {} : { signature: false }),
      ...(sendAt ? { sendAt } : {}),
      ...(replaces ? { replaceEmailId: replaces } : {}),
      requestId: newRequestId(),
    };
    // The mutation itself, with the draft id the draft step found (it consumes that draft on the server).
    const sendWith = async (used: string | null): Promise<unknown> => {
      const draft = used ? { draftId: used } : {};
      const copies = o.cc.length ? { cc: o.cc } : {};
      if (isReply && init.threadId) {
        const quoted = quotedMessage(messages);
        const threadId = init.threadId;
        return fromThread(extra.requestId, () => replyM({ threadId, text: o.text, ...copies, ...extra, ...(quoted ? { quoteHeader: quoteHeader(quoted, locale, clock24) } : {}), ...draft }));
      }
      if (kind === "forward" && init.threadId && init.messageId) {
        const forwardThread = init.threadId;
        const forwardMessage = init.messageId;
        const r = await fromThread(extra.requestId, () => forwardM({ threadId: forwardThread, messageId: forwardMessage, to: o.to.map((x) => x.trim()), ...copies, subject: subject.trim(), text: o.text, ...extra, ...draft }));
        // The server keeps no link back to the original: remember it, so "Editar" reopens this as a forward of it.
        void rememberScheduledForward(r.emailId, { forwardThread, forwardMessage, text: o.text, attachments: o.files, at: Date.now() });
        return r;
      }
      if (!from) throw new Error("no mailbox");
      return composeM({ mailbox: from, to: o.to.map((x) => x.trim()), ...copies, subject: subject.trim(), text: o.text, ...extra, ...draft });
    };
    // The sheet closes; no more autosaves (the draft is released once the schedule went through, kept on a refusal).
    const leave = () => {
      done.current = true;
      setLeaving(true);
    };
    // Closed already (queued offline): the text comes back, unless it was closed by keeping the draft, which has it.
    const comeBack = (e: unknown, prepared?: PreparedDraft) => {
      if (replaceFailure(e) === "dropped") return;
      const why = scheduleFailure(e);
      if (keptDraft.current) return void notify(t(why.body));
      Alert.alert(t(why.title), t(why.body));
      const place: Record<string, string> = isReply && init.threadId
        ? { threadId: init.threadId, mode: o.cc.length ? "all" : "reply" }
        : kind === "forward" && init.threadId && init.messageId
          ? { forwardThread: init.threadId, forwardMessage: init.messageId }
          : { ...(from ? { mailbox: from } : {}), ...(prepared?.used ? { draftId: prepared.used } : {}) };
      router.push({ pathname: "/compose", params: { ...place, restore: restored(o, { refused: true, was: prepared?.written ?? null }) } });
    };
    void runScheduled({
      connected,
      // The draft step first (written, its id known), then the send with that id: only then is anything said.
      prepare: () => draftStep(saver, connected),
      send: (prepared) => sendWith(prepared.used),
      done: (prepared) => {
        releaseDraft(prepared);
        haptics.success();
        notify(sendAt <= Date.now() ? t("compose.sent") : t("compose.scheduledAt", { when }));
        leave();
      },
      queued: () => {
        notify(t("compose.scheduleQueued", { when }));
        leave();
      },
      later: (prepared) => {
        releaseDraft(prepared);
        notify(sendAt <= Date.now() ? t("compose.sent") : t("compose.scheduledAt", { when }));
      },
      failed: (e, prepared) => {
        // Discarded meanwhile: the draft this one had taken goes too.
        if (discarded.current) return void prepared?.release();
        if (orphan(e, o)) return;
        if (done.current) return comeBack(e, prepared);
        const gone = !!replaces && replaceFailure(e) === "gone";
        if (!gone) Alert.alert(t(scheduleFailure(e).body));
        // Still open (online): the text stays, and editing goes on saving that same draft.
        prepared?.restore();
        setScheduling(false);
        if (!gone) return;
        // The original is gone: the same text, now a message of its own.
        notSent(goneNotice(o.files));
        const own = ownFiles(o.files);
        for (const u of uploads.items) if (u.file && !own.some((f) => f.file === u.file) && o.files.some((f) => f.file === u.file)) uploads.remove(u.id);
        touch();
        setReplaces(undefined);
        setDrafted(canDraft);
      },
    });
  };

  // ---- Saved replies -----------------------------------------------------------------------------------------------
  const contact = thread ? { email: thread.contact, ...(thread.contactName ? { name: thread.contactName } : {}) } : to[0] ? { email: addressOf(to[0]), name: /^(.*?)\s*</.exec(to[0])?.[1] ?? "" } : null;
  const vars = replyVars({ contact, mailbox: box ?? null, agent: me?.member ? me.name : null, number: thread?.number ?? null });
  const savedItems = saved.length
    ? saved.map((r) => ({ key: r._id, label: r.title, onPress: () => (setBody((b) => insertText(b, fillSavedReply(r.text, vars))), touch()) }))
    : [{ key: "none", label: t("compose.noSavedReplies"), disabled: true, onPress: () => {} }];

  // ⌘↩ sends (also from inside a field); Esc closes once no field has the keyboard (the same as Cancel).
  useShortcuts({ send: ready && !scheduling && (() => send()), close: () => router.back() }, useIsFocused());

  // ---- Chrome -------------------------------------------------------------------------------------------------------
  const title = note ? t("compose.noteTitle") : isReply ? t("compose.replyTitle") : kind === "forward" ? t("forward.title") : t("compose.title");
  const closeMaterial = useMaterialSource(ios ? null : Icons.close, 24, c.labelText);
  const sendMaterial = useMaterialSource(ios ? null : Icons.sendMail, 24, c.tint);
  // iOS: glyphs like Mail's sheet (✕, a filled ↑), so "Nova mensagem" keeps its room between them; the words stay the
  // accessibility labels.
  const closeIcon = ios ? ("xmark" as const) : closeMaterial;
  const sendIcon = ios ? ("arrow.up" as const) : sendMaterial;
  const laterIcon = useToolbarIcon(Icons.sendLater, ios ? c.tint : c.labelText);
  const laterItemIcon = useToolbarIcon(Icons.sendLater, c.labelText);
  const pickIcon = useToolbarIcon(Icons.calendar, c.labelText);

  const choices = laterChoices("send", { now: Date.now(), timeZone: deviceTimeZone(), locale, clock24 });
  const pickLater = () => {
    setWhenRequest({ purpose: "send", custom: true, onPick: (at) => send(at) });
    router.push("/when");
  };
  // The conversation's presence: replying while this composer is open on it (not for a new message).
  usePresence(isReply || note ? (init.threadId ?? null) : null, "composer", "replying");
  const quoted = isReply ? quotedMessage(messages) : null;

  return (
    <>
      <Stack.Screen options={{ title }} />
      {ios || (closeIcon && sendIcon) ? (
        <>
          <Stack.Toolbar placement="left">
            <Stack.Toolbar.Button {...(closeIcon ? { icon: closeIcon } : {})} accessibilityLabel={t("common.cancel")} onPress={() => router.back()}>
              {t("common.cancel")}
            </Stack.Toolbar.Button>
          </Stack.Toolbar>
          {/* Android: the menu's items take the toolbar's tint, so it is the label color (Material's menu text) and the
              two buttons keep the accent themselves. */}
          <Stack.Toolbar placement="right" {...(ios ? {} : { tintColor: c.labelText })}>
            {/* "Enviar mais tarde" beside Send (Mail's long-press menu, made visible): presets with their time, "Escolher…". */}
            {note || !laterIcon ? null : (
              <Stack.Toolbar.Menu icon={laterIcon} accessibilityLabel={t("compose.sendLater")} title={t("compose.sendLater")} tintColor={disabledTint(c, !ready || scheduling) ?? (ios ? undefined : c.tint)} disabled={!ready || scheduling}>
                {/* Direct children only: the native menu does not read through a fragment. */}
                {[
                      ...choices.map((x) => (
                        <Stack.Toolbar.MenuAction key={x.key} icon={laterItemIcon} {...(ios ? { subtitle: x.detail } : {})} onPress={() => send(x.at)}>
                          {ios ? x.label : `${x.label} · ${x.detail}`}
                        </Stack.Toolbar.MenuAction>
                      )),
                      <Stack.Toolbar.MenuAction key="pick" icon={pickIcon} onPress={pickLater}>
                        {t("when.pick")}
                      </Stack.Toolbar.MenuAction>,
                    ]}
              </Stack.Toolbar.Menu>
            )}
            <Stack.Toolbar.Button {...(sendIcon ? { icon: sendIcon } : {})} accessibilityLabel={note ? t("thread.addNote") : scheduling ? t("compose.scheduling") : t("compose.send")} variant="done" tintColor={disabledTint(c, !ready || scheduling) ?? c.tint} disabled={!ready || scheduling} onPress={() => send()}>
              {note ? t("thread.addNote") : scheduling ? t("compose.scheduling") : t("compose.send")}
            </Stack.Toolbar.Button>
          </Stack.Toolbar>
        </>
      ) : null}
      <KeyboardAwareScrollView style={{ backgroundColor: c.background }} contentInsetAdjustmentBehavior="automatic" keyboardShouldPersistTaps="handled" bottomOffset={spacing.lg} contentContainerStyle={styles.content}>
        {replaces ? <ThemedText variant="footnote" tone="secondary" style={styles.quoted}>{t("compose.replacing")}</ThemedText> : null}
        {composeDrafts.length && !hasContent ? (
          <View style={styles.chips}>
            <MenuButton
              label={`${t("compose.drafts")} (${composeDrafts.length})`}
              icon={Icons.note}
              items={composeDrafts.slice(0, 20).map((d) => ({ key: d._id, label: d.subject.trim() || d.to[0] || t("compose.draftUntitled"), onPress: () => router.setParams({ draftId: d._id }) }))}
            />
          </View>
        ) : null}
        {note ? null : (
          <>
            {isReply && thread ? (
              <TokenField label={`${t("compose.to")}:`} tokens={[thread.contactName ? `${thread.contactName} <${thread.contact}>` : thread.contact]} onChange={() => {}} contacts={[]} readOnly />
            ) : (
              <TokenField
                label={`${t("compose.to")}:`}
                tokens={to}
                onChange={(v) => (setTo(v), setInvalid(null), touch())}
                text={typed.to}
                onTextChange={(v) => (setTyped((x) => ({ ...x, to: v })), setInvalid(null), touch())}
                error={invalid?.field === "to" ? invalid.message : null}
                contacts={contacts}
                autoFocus={!to.length && kind === "compose"}
              />
            )}
            <View style={styles.fromRow}>
              <ThemedText variant="footnote" tone="secondary" style={styles.grow} numberOfLines={2}>
                {details ? t("compose.ccBcc") : [
                  ccNow.length ? t("compose.cc") + " (" + ccNow.length + ")" : "",
                  bccNow.length ? t("compose.bcc") + " (" + bccNow.length + ")" : "",
                  box?.address ?? from ?? "",
                ].filter(Boolean).join(" · ")}
              </ThemedText>
              <IconButton variant="plain" icon={details ? Icons.previous : Icons.next} label={t(details ? "compose.collapse" : "compose.details")} onPress={() => setDetails(!details)} />
            </View>
            {details ? <>
            <TokenField
              label={`${t("compose.cc")}:`}
              tokens={cc}
              onChange={(v) => ((ccTouched.current = true), setCc(v), setInvalid(null), touch())}
              text={typed.cc}
              onTextChange={(v) => ((ccTouched.current = true), setTyped((x) => ({ ...x, cc: v })), setInvalid(null), touch())}
              error={invalid?.field === "cc" ? invalid.message : null}
              contacts={contacts}
            />
            <TokenField
              label={`${t("compose.bcc")}:`}
              tokens={bcc}
              onChange={(v) => (setBcc(v), setInvalid(null), touch())}
              text={typed.bcc}
              onTextChange={(v) => (setTyped((x) => ({ ...x, bcc: v })), setInvalid(null), touch())}
              error={invalid?.field === "bcc" ? invalid.message : null}
              contacts={contacts}
            />
            {kind === "compose" && !replaces && mailboxes.length > 1 ? (
              <View style={styles.fromRow}>
                <ThemedText variant="body" tone="secondary">{`${t("compose.from")}:`}</ThemedText>
                <MenuButton
                  label={box?.address ?? from ?? ""}
                  items={mailboxes.map((b) => ({ key: b.name, label: b.address, checked: b.name === from, onPress: () => (setMailbox(b.name), touch()) }))}
                  accessibilityLabel={`${t("compose.from")}: ${box?.address ?? ""}`}
                />
              </View>
            ) : (
              <View style={styles.fromRow}>
                <ThemedText variant="body" tone="secondary" numberOfLines={1}>{`${t("compose.from")}: ${box?.address ?? from ?? ""}`}</ThemedText>
              </View>
            )}
            </> : null}
            <Separator inset={screenEdge} />
            <View style={styles.subjectRow}>
              <ThemedText variant="body" tone="secondary">{`${t("compose.subject")}:`}</ThemedText>
              {isReply ? (
                <ThemedText variant="body" numberOfLines={1} style={styles.grow}>
                  {subject}
                </ThemedText>
              ) : (
                <TextInput value={subject} onChangeText={(v) => (setSubject(v), touch())} accessibilityLabel={t("compose.subject")} {...inputAccent(c)} style={[styles.subject, { color: c.labelText }]} />
              )}
            </View>
            <Separator inset={screenEdge} />
          </>
        )}
        {foreign && body === original.text && !markdown ? <ThemedText variant="footnote" tone="secondary" style={styles.quoted}>{t("compose.foreign")}</ThemedText> : null}
        {markdown && !note ? <ThemedText variant="footnote" tone="secondary" style={styles.quoted}>{t("compose.syntax")}</ThemedText> : null}
        {tooLong ? <ThemedText variant="footnote" style={styles.quoted}>{t("compose.tooLong")}</ThemedText> : null}
        {preview && bodyHtml && !tooLong ? <EmailHtmlView key={bodyHtml.length} messageId="draft-preview" html={bodyHtml} loadImages={false} cid={NO_CID} /> :
        <TextInput
          value={body}
          onChangeText={(v) => (setBody(v), touch())}
          multiline
          scrollEnabled={false}
          autoFocus={isReply || note}
          placeholder={note ? t("thread.notePlaceholder") : t("compose.body")}
          placeholderTextColor={c.tertiaryText}
          accessibilityLabel={t("compose.body")}
          textAlignVertical="top"
          {...inputAccent(c)}
          style={[styles.body, { color: c.labelText }, note && { backgroundColor: c.noteBackground }]}
        />}
        {quoted ? (
          <ThemedText variant="footnote" tone="secondary" style={styles.quoted}>
            {t("compose.quoted", { name: quoted.from.name || quoted.from.email })}
          </ThemedText>
        ) : null}
        {init.files?.length ? (
          <ThemedText variant="footnote" tone="secondary" style={styles.quoted}>
            {t("forward.files", { list: init.files.join(", ") })}
          </ThemedText>
        ) : null}
        {note ? null : <UploadStrip items={uploads.items} onRetry={uploads.retry} onRemove={(id) => (uploads.remove(id), touch())} />}
        <View style={styles.actions}>
          {note ? null : <MenuButton variant="icon" icon={Icons.format} label={t("compose.format")} items={[
            { key:"markdown", label:t("compose.markdown"), checked:markdown, onPress:() => {setMarkdown(!markdown); setPreview(false); touch();} },
            ...(bodyHtml ? [{ key:"preview", label:t("compose.preview"), checked:preview, onPress:() => setPreview(!preview) }] : []),
          ]} />}
          {note ? null : <AttachmentMenu add={uploads.add} onEdit={touch} />}
          {note && mentions.length ? <MenuButton label={t("thread.mention")} icon={Icons.account}
            items={mentions.map(({ userId, name }) => ({ key:userId, label:name, onPress: () => {
              setBody((b) => insertText(b, `@[${name}] `));
              touch();
            } }))} /> : null}
          <MenuButton label={t("compose.savedReplies")} icon={Icons.note} items={savedItems} />
        </View>
        {note ? null : (
          <View style={[styles.signature, { borderTopColor: c.separator }]}>
            <View style={styles.signatureHead}>
              <ThemedText variant="subheadline" style={styles.grow}>
                {t("compose.signatureOn")}
              </ThemedText>
              <BrandHost matchContents>
                <Switch value={withSignature && !!signature} onValueChange={setWithSignature} disabled={!signature} />
              </BrandHost>
            </View>
            {signature ? (
              <ThemedText variant="subheadline" tone="secondary" style={!withSignature && styles.off} selectable>
                {`-- \n${signature.text}`}
              </ThemedText>
            ) : signature === null ? (
              <ThemedText variant="footnote" tone="secondary">
                {t("compose.signatureNone")}
              </ThemedText>
            ) : null}
          </View>
        )}
      </KeyboardAwareScrollView>
    </>
  );
}

const styles = StyleSheet.create({
  grow: { flex: 1, minWidth: 0 },
  content: { paddingBottom: spacing.xxl },
  chips: { flexDirection: "row", paddingHorizontal: screenEdge, paddingVertical: spacing.sm },
  fromRow: { flexDirection: "row", alignItems: "center", gap: spacing.sm, paddingHorizontal: screenEdge, minHeight: 44 },
  subjectRow: { flexDirection: "row", alignItems: "center", gap: spacing.sm, paddingHorizontal: screenEdge, minHeight: 44 },
  subject: { flex: 1, fontSize: type.body.fontSize, paddingVertical: spacing.sm },
  body: { minHeight: 180, fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, paddingHorizontal: screenEdge, paddingTop: spacing.md, paddingBottom: spacing.md, ...corner(radius.xs) },
  quoted: { paddingHorizontal: screenEdge, paddingBottom: spacing.sm },
  actions: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: spacing.sm, paddingHorizontal: spacing.sm, paddingVertical: spacing.sm },
  signature: { marginHorizontal: screenEdge, paddingTop: spacing.md, gap: spacing.sm, borderTopWidth: hairline },
  signatureHead: { flexDirection: "row", alignItems: "center" },
  off: { opacity: 0.4, textDecorationLine: "line-through" },
});
