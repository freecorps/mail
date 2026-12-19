// Ajustes › Assinatura: the member's default signature (all mailboxes) and, per mailbox, an own one in its place. A
// native grouped form (SwiftUI Form / Material 3 list): a switch turns each on, starting from a suggested text (the
// member's name, and the mailbox's name for a mailbox's own); the text saves as it is typed, and what is still waiting
// when the screen loses focus, the app goes to the background or the screen closes is saved then (left blank, it is
// deleted). Off deletes it. The server picks the signature when a message goes out (the composer can leave it out for
// one message).
import { FieldGroup, Switch, Text, TextInput } from "@expo/ui";
import { BrandHost } from "../components/native/brand-host";
import { useConnectionState, useMutation, useQuery } from "@freecorps/ember-react-native";
import { Stack, useIsFocused } from "expo-router";
import { useEffect, useMemo, useRef } from "react";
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
  const signatures = useQuery(api.inbox.signatures, {});
  const mailboxes = useQuery(api.inbox.mailboxes, {}) ?? [];
  const me = useQuery(api.inbox.me, {});
  const set = useMutation(api.inbox.setSignature);
  const del = useMutation(api.inbox.deleteSignature);
  const name = me?.member ? me.name : null;

  // One autosave per signature (the default's key is ""), kept here so turning a signature off can drop what is waiting.
  const mutations = useRef({ set, del });
  mutations.current = { set, del };
  const savers = useRef(new Map<string, SignatureSaver>());
  const saverFor = (mailbox: string | null): SignatureSaver => {
    const key = mailbox ?? "";
    let s = savers.current.get(key);
    if (!s) {
      s = createSignatureSaver({ save: (text) => mutations.current.set({ mailbox, text, plainOnly: true }), remove: () => mutations.current.del({ mailbox, plainOnly: true }) });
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
    if (!on) saverFor(mailbox).cancel();
    if (on) void set({ mailbox, plainOnly: true, text: start || "—" }).catch(() => {});
    else void del({ mailbox }).catch(() => {});
  };

  return (
    <>
      <Stack.Screen options={{ title: t("signature.title") }} />
      <BrandHost style={{ flex: 1 }}>
        <FieldGroup>
          <FieldGroup.Section title={t("signature.default")}>
            <Switch label={t("signature.use")} value={!!fallback} onValueChange={(on) => turn(null, on, suggestedSignature(name, mailboxes.length === 1 ? mailboxes[0] : null))} />
            {fallback ? <Editor signature={fallback} saver={saverFor(null)} /> : null}
            <FieldGroup.SectionFooter>
              <Text textStyle={{ color: c.secondaryText }}>{t("signature.footer")}</Text>
            </FieldGroup.SectionFooter>
          </FieldGroup.Section>
          {mailboxes.map((b) => {
            const own = byBox.get(b.name) ?? null;
            return (
              <FieldGroup.Section key={b.name} title={b.displayName || b.address}>
                <Switch label={t("signature.custom")} value={!!own} onValueChange={(on) => turn(b.name, on, own?.text ?? suggestedSignature(name, b))} />
                {own ? (
                  <Editor signature={own} saver={saverFor(b.name)} />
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
function Editor({ signature, saver }: { signature: Signature; saver: SignatureSaver }) {
  const { t } = useI18n();
  // The field keeps what is typed; a save from elsewhere replaces it only when the field remounts.
  const initial = useMemo(() => signature.text, [signature._id]);
  if (signature.html) return <>
    <Text>{signature.text}</Text>
    <Text>{t("signature.rich")}</Text>
  </>;
  return (
    <TextInput
      multiline
      numberOfLines={4}
      defaultValue={initial}
      placeholder={t("signature.placeholder")}
      accessibilityLabel={t("signature.placeholder")}
      onChangeText={saver.edit}
    />
  );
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
