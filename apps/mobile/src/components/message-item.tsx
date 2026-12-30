// One message of a conversation (M4), with no card inside a card: the page is the background, messages are separated
// by a hairline. An older message collapses to one line (monogram, name, date, preview); the open one has its header,
// the body full width (HTML mail as white paper, edge to edge; text natively), and its files. A sent message has a
// small arrow beside the name; an internal note is a tinted block with an icon. Delivery is a quiet caption.
import { splitQuotedHtml, splitQuotedText } from "@freecorps/mail-email-html/quote";
import { memo, useMemo, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { useEmberClient } from "@freecorps/ember-react-native";
import { api, type Message } from "../api";
import { notify } from "../model/undo";
import { useI18n } from "../i18n";
import { displayAddress, formatFull, formatWhen } from "../lib/format";
import { deliveryState, type MessageItem } from "../model/thread";
import { previewLine } from "../model/thread-view";
import { corner, radius, screenEdge, spacing, tabular, useColors } from "../theme";
import { openAttachment, AttachmentList } from "./Attachments";
import { EmailHtmlView } from "./EmailHtmlView";
import { Icons, Symbol } from "./icons";
import { MenuButton, type MenuItem } from "./native";
import { ThemedText } from "./themed-text";
import { Avatar, NativeButton } from "./ui";

const SMALL = 28;
const LARGE = 36;

/** Who wrote it: the sender's name for mail received, the member for what the team sent or noted. */
export const authorOf = (m: Message): string => (m.direction === "inbound" ? displayAddress(m.from) : (m.author ?? displayAddress(m.from)));

/** Files shown under the message: not the inline images its HTML already draws. */
const visibleFiles = (m: Message) => m.attachments.filter((a) => !(a.inline && a.contentId && m.html?.toLowerCase().includes(`cid:${a.contentId.replace(/^<|>$/g, "").toLowerCase()}`)));

export const CollapsedMessage = memo(function CollapsedMessage({ item, onExpand, now }: { item: MessageItem; onExpand(id: string): void; now: number }) {
  const c = useColors();
  const { t, locale, clock24 } = useI18n();
  const m = item.message;
  const note = m.direction === "note";
  const who = authorOf(m);
  const when = formatWhen(m.at, now, locale, clock24);
  const preview = previewLine(m);
  return (
    <Pressable
      onPress={() => onExpand(m._id)}
      accessibilityRole="button"
      accessibilityState={{ expanded: false }}
      accessibilityLabel={`${note ? `${t("thread.note")}, ` : m.direction === "outbound" ? `${t("thread.sentA11y")}, ` : ""}${who}, ${when}, ${preview}`}
      accessibilityHint={t("thread.expandHint")}
      android_ripple={{ color: c.fill }}
      style={({ pressed }) => [styles.collapsed, { backgroundColor: note ? c.noteBackground : pressed && process.env.EXPO_OS === "ios" ? c.fill : "transparent" }]}
    >
      {note ? <NoteGlyph size={SMALL} /> : <Avatar name={who} size={SMALL} />}
      <View style={styles.grow}>
        <View style={styles.line}>
          {m.direction === "outbound" ? <Symbol icon={Icons.sent} size={11} color={c.secondaryLabel} weight="semibold" /> : null}
          <ThemedText variant="subheadline" emphasized numberOfLines={1} style={styles.grow}>
            {note ? `${t("thread.note")} · ${who}` : who}
          </ThemedText>
          <ThemedText variant="footnote" tone="secondary" style={tabular} numberOfLines={1}>
            {when}
          </ThemedText>
        </View>
        <ThemedText variant="subheadline" tone="secondary" numberOfLines={1}>
          {preview || " "}
        </ThemedText>
      </View>
    </Pressable>
  );
});

export const ExpandedMessage = memo(function ExpandedMessage({
  item,
  loadImages,
  urls,
  online,
  preview,
  onCollapse,
  menu,
  scheduled,
}: {
  item: MessageItem;
  loadImages: boolean;
  urls: Record<string, string | null>;
  online: boolean;
  /** A context-menu preview (iOS `Link.Preview`): HTML shows as its text (a WebView there renders blank). */
  preview: boolean;
  /** Folds it back to one line (absent for the newest message, which stays open). */
  onCollapse?: ((id: string) => void) | undefined;
  /** Its actions (forward, copy text), in a ⋯ menu beside the date. */
  menu?: MenuItem[] | undefined;
  /** A send waiting for its time: "Agendada para …", with "Cancelar envio" and "Editar" (absent until the server has it). */
  scheduled?: { when: string; pending?: boolean; onCancel?: (() => void) | undefined; onEdit?: (() => void) | undefined } | undefined;
}) {
  const c = useColors();
  const { t, locale, clock24 } = useI18n();
  const m = item.message;
  const note = m.direction === "note";
  const outbound = m.direction === "outbound";
  const who = authorOf(m);
  const when = formatFull(m.at, locale, clock24);
  const delivery = item.pending || scheduled || m.scheduledFor !== undefined ? null : deliveryState(m);
  const bad = delivery === "failed" || delivery === "spam";
  const recipients = [...m.to.map(displayAddress), ...m.cc.map(displayAddress)].join(", ");
  const sub = item.pending
    ? online
      ? t("thread.sending")
      : t("thread.queued")
    : m.direction === "inbound"
      ? // No display name: the name line is already the address.
        who === m.from.email
        ? null
        : m.from.email
      : note
        ? null
        : t("thread.to", { to: recipients || "—" });
  const html = !!m.html && !note && !preview;
  const [expanded, setExpanded] = useState(false);
  const split = useMemo(() => note || preview ? null : html ? splitQuotedHtml(m.html!) : splitQuotedText(m.text), [note, preview, html, m.html, m.text]);
  const body = split && !expanded ? split.body : html ? m.html! : m.text;
  const who_ = (
    <>
      {note ? <NoteGlyph size={LARGE} /> : <Avatar name={who} size={LARGE} />}
      <View style={styles.grow}>
        <View style={styles.line}>
          {outbound ? <Symbol icon={Icons.sent} size={12} color={c.secondaryLabel} weight="semibold" /> : null}
          {/* The open message is where a long name is read in full: two lines (a row and a folded message cut it). */}
          <ThemedText variant="subheadline" emphasized numberOfLines={2} style={styles.grow}>
            {note ? `${t("thread.note")} · ${who}` : who}
          </ThemedText>
          {item.pending ? <Symbol icon={Icons.pending} size={13} color={c.secondaryLabel} /> : null}
        </View>
        {sub ? (
          // An address differs at its end (the domain) as much as at its start: cut in the middle.
          <ThemedText variant="footnote" tone="secondary" numberOfLines={1} ellipsizeMode={m.direction === "inbound" && !item.pending ? "middle" : "tail"}>
            {sub}
          </ThemedText>
        ) : null}
        {outbound && m.bcc?.length ? (
          <ThemedText variant="footnote" tone="secondary" numberOfLines={1}>
            {t("thread.bcc", { list: m.bcc.map(displayAddress).join(", ") })}
          </ThemedText>
        ) : null}
        <ThemedText variant="footnote" tone="secondary" numberOfLines={1}>
          {when}
          {delivery ? (
            <ThemedText variant="footnote" tone={bad ? "danger" : "secondary"}>
              {` · ${t(`delivery.${delivery}`)}${bad && m.delivery?.reason ? ` (${m.delivery.reason})` : ""}`}
            </ThemedText>
          ) : null}
        </ThemedText>
      </View>
    </>
  );
  // The ⋯ menu sits beside the header, not inside its fold tap (a menu tap must never fold the message).
  const head = (
    <View style={styles.head}>
      {onCollapse ? (
        <Pressable onPress={() => onCollapse(m._id)} accessibilityRole="button" accessibilityState={{ expanded: true }} accessibilityHint={t("thread.collapseHint")} style={styles.headTap}>
          {who_}
        </Pressable>
      ) : (
        <View style={styles.headTap}>{who_}</View>
      )}
      {menu?.length ? <MenuButton variant="icon" icon={Icons.moreBare} label={t("thread.messageActions")} items={menu} /> : null}
    </View>
  );
  return (
    <View style={note ? { backgroundColor: c.noteBackground } : null} accessibilityLabel={`${note ? `${t("thread.note")}, ` : outbound ? `${t("thread.sentA11y")}, ` : ""}${who}, ${when}`}>
      {head}
      {m.truncated ? <ThemedText variant="footnote" style={styles.text}>{t("thread.truncated")}</ThemedText> : null}
      {m.droppedAttachments ? <ThemedText variant="footnote" style={styles.text}>{t("thread.dropped",{count:m.droppedAttachments})}</ThemedText> : null}
      {m.auth ? <ThemedText variant="caption1" tone="secondary" style={styles.text}>{`SPF ${m.auth.spf} · DKIM ${m.auth.dkim} · DMARC ${m.auth.dmarc}`}</ThemedText> : null}
      {html && !preview ? (
        <EmailHtmlView html={body} messageId={m._id} loadImages={loadImages} cid={item.cid} />
      ) : (
        <ThemedText selectable variant="callout" style={styles.text}>
          {body}
        </ThemedText>
      )}
      {split ? <NativeButton label={t(expanded ? "thread.hideQuote" : "thread.showQuote")} onPress={() => setExpanded(!expanded)} /> : null}
      {m.raw && m.direction === "inbound" && !preview ? <Original message={m} online={online} /> : null}
      <View style={styles.files}>
        <AttachmentList attachments={visibleFiles(m)} urls={urls} />
      </View>
      {scheduled ? (
        <View style={[styles.scheduled, { backgroundColor: c.fill }]}>
          <View style={styles.line}>
            <Symbol icon={Icons.scheduled} size={17} color={c.tint} />
            <ThemedText variant="footnote" style={styles.grow}>
              {scheduled.pending ? t("thread.scheduledPending", { when: scheduled.when }) : t("thread.scheduledFor", { when: scheduled.when })}
            </ThemedText>
          </View>
          {scheduled.onEdit || scheduled.onCancel ? (
            <View style={styles.scheduledActions}>
              {scheduled.onEdit ? <NativeButton variant="outlined" label={t("thread.editScheduled")} onPress={scheduled.onEdit} /> : null}
              {scheduled.onCancel ? <NativeButton variant="outlined" label={t("thread.cancelSend")} onPress={scheduled.onCancel} /> : null}
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
});

/** An internal note's mark: the note glyph in the note's own amber, where a monogram would be. */
function NoteGlyph({ size }: { size: number }) {
  const c = useColors();
  return (
    <View style={[styles.glyph, { width: size, height: size }]} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      <Symbol icon={Icons.note} size={size * 0.62} color={c.warningColor} />
    </View>
  );
}

function Original({ message, online }: { message: Message; online: boolean }) {
  const client = useEmberClient();
  const { t } = useI18n();
  const [busy,setBusy] = useState(false);
  const download = async () => {
    if (!message.raw || busy) return;
    setBusy(true);
    try {
      const url = await client.query(api.inbox.original, { threadId: message.threadId, messageId: message._id });
      if (!url) throw new Error();
      await openAttachment(url, { file: message.raw, filename: "message.eml", contentType: "message/rfc822" });
    } catch {
      notify(t("common.error"));
    } finally {
      setBusy(false);
    }
  };
  return <View style={styles.original}><NativeButton disabled={!online || busy} label={t("thread.original")} onPress={() => void download()} /></View>;
}

const styles = StyleSheet.create({
  grow: { flex: 1, minWidth: 0 },
  line: { flexDirection: "row", alignItems: "center", gap: spacing.xs },
  collapsed: { flexDirection: "row", alignItems: "center", gap: spacing.md, paddingHorizontal: screenEdge, paddingVertical: spacing.md },
  head: { flexDirection: "row", alignItems: "flex-start", gap: spacing.sm, paddingHorizontal: screenEdge, paddingTop: spacing.lg, paddingBottom: spacing.md },
  headTap: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "flex-start", gap: spacing.md },
  // Reading text: the callout step with a looser leading than UI text.
  text: { lineHeight: 23, paddingHorizontal: screenEdge, paddingBottom: spacing.sm },
  files: { paddingHorizontal: screenEdge, paddingBottom: spacing.lg },
  original: { alignItems: "flex-start", paddingHorizontal: screenEdge, paddingBottom: spacing.lg },
  glyph: { alignItems: "center", justifyContent: "center" },
  // The time on its own line (it never gives way to the buttons), then the actions, wrapping at large text sizes.
  scheduled: { gap: spacing.sm, marginHorizontal: screenEdge, marginBottom: spacing.lg, padding: spacing.md, ...corner(radius.sm) },
  scheduledActions: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm, justifyContent: "flex-end" },
});
