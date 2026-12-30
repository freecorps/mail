// Ajustes › Assinatura: the member's default signature (all mailboxes) and, per mailbox, an own one in its place. A
// native grouped form (SwiftUI Form / Material 3 list): a switch turns each on, starting from a suggested text (the
// member's name, and the mailbox's name for a mailbox's own); the text saves as it is typed, and what is still waiting
// when the screen loses focus, the app goes to the background or the screen closes is saved then (left blank, it is
// deleted). Off deletes it. The server picks the signature when a message goes out (the composer can leave it out for
// one message).
import { FieldGroup, Switch, Text, TextInput } from "@expo/ui";
import { BrandHost } from "../components/native/brand-host";
import { useConnectionState, useMutation } from "@freecorps/ember-react-native";
import { useLive } from "../live";
import { Stack, useIsFocused } from "expo-router";
import { editableFormat, formattedBody } from "@freecorps/mail-email-html/compose";
import { notify } from "../model/undo";
import { useEffect, useMemo, useRef, useState } from "react";
import { AppState } from "react-native";
import { api, type Signature } from "../api";
import { suggestedSignature } from "../model/compose";
import { createSignatureSaver, type SignatureSaver } from "../model/signature-saver";
import { Loading } from "../components/ui";
import { useI18n } from "../i18n";
import { haptics } from "../lib/haptics";
import { useColors } from "../theme";

export function SignatureScreen() {
  const c = useColors();
  const { t } = useI18n();
  const { online } = useConnectionState();
  const signatures = useLive(api.inbox.signatures, {});
  const mailboxes = useLive(api.inbox.mailboxes, {}) ?? [];
  const me = useLive(api.inbox.me, {});
  const set = useMutation(api.inbox.setSignature);
  const del = useMutation(api.inbox.deleteSignature);
  const name = me?.member ? me.name : null;

  // One autosave per signature (the default's key is ""), kept here so turning a signature off can drop what is waiting.
  const mutations = useRef({ set, del });
  mutations.current = { set, del };
  const formats = useRef(new Map<string,boolean>());
  const savers = useRef(new Map<string, SignatureSaver>());
  const saverFor = (mailbox: string | null): SignatureSaver => {
    const key = mailbox ?? "";
    let s = savers.current.get(key);
    if (!s) {
      const report = () => notify(t("common.error"));
      s = createSignatureSaver({
        save: (text) => mutations.current.set({ mailbox, text, mobileEditor: true, ...(formats.current.get(key) ? { html: formattedBody(text) } : {}) }).catch(report),
        remove: () => mutations.current.del({ mailbox, mobileEditor: true }).catch(report),
      });
      savers.current.set(key, s);
    }
    return s;
  };
  const focused = useIsFocused();
  useEffect(() => {
    if (!focused) for (const s of savers.current.values()) s.flush();
  }, [focused]);
  useEffect(() => {
    const sub = AppState.addEventListener("change", (state) => {
      if (state !== "active") for (const s of savers.current.values()) s.flush();
    });
    return () => {
      sub.remove();
      for (const s of savers.current.values()) s.leave();
    };
  }, []);

  if (!signatures) return online ? <Loading /> : <Offline />;
  const byBox = new Map(signatures.map((s) => [s.mailbox ?? "", s]));
  const fallback = byBox.get("") ?? null;

  const turn = (mailbox: string | null, on: boolean, start: string) => {
    haptics.selection();
    if (!on) {
      saverFor(mailbox).cancel();
      formats.current.delete(mailbox ?? "");
    }
    if (on) void set({ mailbox, plainOnly: true, text: start || "—" }).catch(() => notify(t("common.error")));
    else void del({ mailbox, mobileEditor: true }).catch(() => notify(t("common.error")));
  };

  return (
    <>
      <Stack.Screen options={{ title: t("signature.title") }} />
      <BrandHost style={{ flex: 1 }}>
        <FieldGroup>
          <FieldGroup.Section title={t("signature.default")}>
            <Switch label={t("signature.use")} value={!!fallback} disabled={!!fallback?.html && !editableFormat(fallback.text, fallback.html)} onValueChange={(on) => turn(null, on, suggestedSignature(name, mailboxes.length === 1 ? mailboxes[0] : null))} />
            {fallback ? <Editor key={fallback._id} signature={fallback} formats={formats.current} saver={saverFor(null)} /> : null}
            <FieldGroup.SectionFooter>
              <Text textStyle={{ color: c.secondaryText }}>{t("signature.footer")}</Text>
            </FieldGroup.SectionFooter>
          </FieldGroup.Section>
          {mailboxes.map((b) => {
            const own = byBox.get(b.name) ?? null;
            return (
              <FieldGroup.Section key={b.name} title={b.displayName || b.address}>
                <Switch label={t("signature.custom")} value={!!own} disabled={!!own?.html && !editableFormat(own.text, own.html)} onValueChange={(on) => turn(b.name, on, own?.text ?? suggestedSignature(name, b))} />
                {own ? (
                  <Editor key={own._id} signature={own} formats={formats.current} saver={saverFor(b.name)} />
                ) : (
                  <Text textStyle={{ color: c.secondaryText }}>{fallback ? t("signature.usesDefault") : t("signature.none")}</Text>
                )}
                <FieldGroup.SectionFooter>
                  <Text textStyle={{ color: c.secondaryText }}>{b.address}</Text>
                </FieldGroup.SectionFooter>
              </FieldGroup.Section>
            );
          })}
        </FieldGroup>
      </BrandHost>
    </>
  );
}

/** A signature's text, saved 700 ms after typing stops (`SignatureSaver`). */
function Editor({ signature, saver, formats }: { signature: Signature; saver: SignatureSaver; formats: Map<string,boolean> }) {
  const { t } = useI18n();
  // The field keeps what is typed; a save from elsewhere replaces it only when the field remounts.
  const initial = useMemo(() => signature.text, [signature._id]);
  const [markdown, setMarkdown] = useState(() => editableFormat(signature.text, signature.html));
  const text = useRef(initial);
  const edit = (value: string, enabled: boolean) => {
    text.current = value;
    formats.set(signature.mailbox ?? "", enabled);
    saver.edit(value);
  };
  if (signature.html && !editableFormat(signature.text, signature.html)) return <>
    <Text>{signature.text}</Text>
    <Text>{t("signature.rich")}</Text>
  </>;
  return <>
    <Switch label={t("compose.markdown")} value={markdown} onValueChange={(enabled) => {
      setMarkdown(enabled);
      edit(text.current, enabled);
    }} />
    {markdown ? <Text>{t("compose.syntax")}</Text> : null}
    <TextInput
      multiline
      numberOfLines={4}
      defaultValue={initial}
      placeholder={t("signature.placeholder")}
      accessibilityLabel={t("signature.placeholder")}
      onChangeText={(value) => edit(value, markdown)}
    />
  </>;
}

function Offline() {
  const c = useColors();
  const { t } = useI18n();
  return (
    <BrandHost style={{ flex: 1 }}>
      <FieldGroup>
        <FieldGroup.Section>
          <Text textStyle={{ color: c.secondaryText }}>{t("signature.offline")}</Text>
        </FieldGroup.Section>
      </FieldGroup>
    </BrandHost>
  );
}
