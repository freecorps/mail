// People: access requests (grant or decline) and members (shared mailboxes, admin, remove). Personal mailboxes are
// never granted: only their owner reads them. Granting someone creates their personal mailbox too (on by default, at
// an address suggested from their name: src/model/personal-address.ts), in the same transaction as the grant.
import { useId, useState } from "react";
import { Check, Lock, Shield, UserPlus } from "lucide-react";
import { useMutation, useQuerySnapshot } from "@freecorps/ember-react";
import { Avatar } from "@/components/Avatar";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { useI18n } from "@/i18n/context";
import { api, type MemberRow } from "@/lib/api";
import { formatWhen } from "@/lib/format";
import { suggestPersonalAddress } from "@/model/personal-address";
import { useNow } from "@/lib/now";
import { Card, Confirm, Empty, Failure, Field, Loading, Pill, SectionHeader } from "./parts";
import { useLive, useRun } from "./hooks";

type Editing = {
  userId: string;
  name: string | null;
  /** The email they signed in with (an access request's), to suggest their personal address. */
  email: string | null;
  mailboxes: string[];
  admin: boolean;
  personalMailbox: string | null;
  isNew: boolean;
  label: string;
};

/** What the dialog needs to offer a personal mailbox: receiving domains, personal addresses, catch-all domains. */
type PersonalContext = { receiving: string[]; personal: string[]; catchAll: string[] };
const domainOf = (address: string) => address.slice(address.lastIndexOf("@") + 1).toLowerCase();

export function Members() {
  const { t, locale } = useI18n();
  const now = useNow();
  const data = useLive(useQuerySnapshot(api.console.members, {}));
  const boxes = useQuerySnapshot(api.console.mailboxes, {});
  const domains = useQuerySnapshot(api.console.domains, {});
  const shared = (boxes.value ?? []).filter((b) => !b.owner);
  const dismiss = useMutation(api.console.dismissRequest);
  const remove = useMutation(api.console.removeMember);
  const { run } = useRun();
  const [editing, setEditing] = useState<Editing | null>(null);
  const [removing, setRemoving] = useState<MemberRow | null>(null);
  const label = (m: { name: string | null; userId: string }) => m.name ?? m.userId;

  if (data.state === "error") return <Failure message={data.message} />;
  if (boxes.status === "error") return <Failure message={boxes.error?.message ?? ""} />;
  if (domains.status === "error") return <Failure message={domains.error?.message ?? ""} />;
  // The grant dialog lists the shared mailboxes and suggests a personal address: all must be loaded before it opens.
  if (data.state === "loading" || boxes.value === undefined || domains.value === undefined) return <Loading />;
  const { me, members, requests } = data.value;
  const personalContext: PersonalContext = {
    receiving: domains.value.filter((d) => d.receiving).map((d) => d.name),
    personal: boxes.value.filter((b) => b.owner).map((b) => b.address),
    catchAll: boxes.value.filter((b) => b.catchAll).map((b) => domainOf(b.address)),
  };
  return (
    <div className="space-y-10">
      <section>
        <SectionHeader title={t("admin.members.requests")} />
        {!requests.length ? (
          <Empty>{t("admin.members.requestsEmpty")}</Empty>
        ) : (
          <ul className="space-y-2">
            {requests.map((r) => (
              <li key={r.userId}>
                <Card className="flex flex-wrap items-center gap-3 px-4 py-3">
                  <Avatar name={r.name ?? r.email ?? r.userId} className="size-8" />
                  <div className="min-w-40 flex-1">
                    <p dir="auto" className="truncate text-sm font-medium">
                      {r.name ?? r.email ?? r.userId}
                    </p>
                    <p className="truncate text-xs text-muted-foreground">
                      {r.email ? `${r.email} · ` : ""}
                      {t("admin.members.requestedAt", { when: formatWhen(r.requestedAt, now, locale) })}
                    </p>
                  </div>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => void run(() => dismiss({ userId: r.userId }), t("admin.members.dismissed"))}
                  >
                    {t("admin.members.dismiss")}
                  </Button>
                  <Button
                    size="sm"
                    onClick={() =>
                      setEditing({
                        userId: r.userId,
                        name: r.name,
                        email: r.email,
                        mailboxes: [],
                        admin: false,
                        personalMailbox: null,
                        isNew: true,
                        label: r.name ?? r.email ?? r.userId,
                      })
                    }
                  >
                    <UserPlus aria-hidden="true" />
                    {t("admin.members.grant")}
                  </Button>
                </Card>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section>
        <SectionHeader title={t("admin.members.title")} />
        <ul className="divide-y rounded-lg border bg-card">
          {members.map((m) => {
            const mine = m.userId === me;
            return (
              <li key={m.userId} className="flex flex-wrap items-center gap-3 px-4 py-3">
                <Avatar name={label(m)} className="size-8" />
                <div className="min-w-40 flex-1">
                  {/* `truncate` on the flex line itself never cut the name (ellipsis needs a block box): the name does. */}
                  <p className="flex min-w-0 items-center gap-2 text-sm font-medium">
                    <span dir="auto" className="min-w-0 truncate">
                      {label(m)}
                    </span>
                    {mine && <span className="shrink-0 text-xs font-normal text-muted-foreground">({t("admin.members.you")})</span>}
                  </p>
                  <div className="mt-1 flex flex-wrap gap-1.5">
                    {m.admin && (
                      <Pill tone="accent">
                        <Shield className="size-3" aria-hidden="true" />
                        {t("admin.members.admin")}
                      </Pill>
                    )}
                    {m.personalMailbox && (
                      <Pill>
                        <Lock className="size-3" aria-hidden="true" />
                        {t("admin.members.personal", { name: m.personalMailbox })}
                      </Pill>
                    )}
                    {m.admin ? (
                      <Pill>{t("admin.members.allShared")}</Pill>
                    ) : m.mailboxes.length ? (
                      m.mailboxes.map((b) => <Pill key={b}>{b}</Pill>)
                    ) : (
                      !m.personalMailbox && <Pill>{t("admin.members.noMailboxes")}</Pill>
                    )}
                  </div>
                </div>
                <Button size="sm" variant="ghost" onClick={() => setEditing({ ...m, email: null, isNew: false, label: label(m) })}>
                  {t("admin.members.edit")}
                </Button>
                {!mine && !m.personalMailbox && (
                  <Button size="sm" variant="ghost" className="text-destructive hover:text-destructive" onClick={() => setRemoving(m)}>
                    {t("admin.members.remove")}
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      </section>

      {editing && (
        <MemberDialog
          key={editing.userId}
          editing={editing}
          self={editing.userId === me}
          shared={shared.map((b) => ({ name: b.name, label: b.displayName ?? b.name }))}
          personal={personalContext}
          onClose={() => setEditing(null)}
        />
      )}
      <Confirm
        open={!!removing}
        onOpenChange={(o) => !o && setRemoving(null)}
        title={t("admin.members.removeTitle", { name: removing ? label(removing) : "" })}
        body={t("admin.members.removeBody")}
        action={t("admin.members.remove")}
        onConfirm={() => {
          const m = removing;
          setRemoving(null);
          if (m) void run(() => remove({ userId: m.userId }), t("admin.members.removed"));
        }}
      />
    </div>
  );
}

function MemberDialog(p: {
  editing: Editing;
  self: boolean;
  shared: Array<{ name: string; label: string }>;
  personal: PersonalContext;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const save = useMutation(api.console.saveMember);
  const { run, busy } = useRun();
  const [name, setName] = useState(p.editing.name ?? "");
  const [picked, setPicked] = useState(new Set(p.editing.mailboxes));
  const [admin, setAdmin] = useState(p.editing.admin);
  // A personal mailbox: offered to whoever has none, on by default when granting a request.
  const offerOwn = !p.editing.personalMailbox && p.personal.receiving.length > 0;
  const [own, setOwn] = useState(offerOwn && p.editing.isNew);
  // The suggestion follows the name until the address is typed.
  const [typed, setTyped] = useState<string | null>(null);
  const suggested = suggestPersonalAddress({ name: name.trim() || p.editing.name, email: p.editing.email, ...p.personal }) ?? "";
  const address = (typed ?? suggested).trim();
  const ids = { name: useId(), admin: useId(), own: useId(), address: useId() };
  return (
    <Dialog open onOpenChange={(o) => !o && p.onClose()}>
      <DialogContent closeLabel={t("common.close")} className="sm:max-w-md">
        <form
          className="grid gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            const creating = offerOwn && own && !!address;
            // Its domain without a catch-all mailbox: the new address still needs its routing rule.
            const routing = creating && !p.personal.catchAll.includes(domainOf(address));
            void run(
              () =>
                save({
                  userId: p.editing.userId,
                  name: name.trim() || null,
                  mailboxes: [...picked],
                  ...(p.self ? {} : { admin }),
                  ...(creating ? { personalAddress: address } : {}),
                }),
              creating
                ? `${t("admin.members.personalCreated", { address })}${routing ? `. ${t("admin.mailboxes.routing", { domain: domainOf(address) })}` : ""}`
                : t("admin.members.saved"),
            ).then((r) => r && p.onClose());
          }}
        >
          <DialogHeader>
            <DialogTitle>
              {p.editing.isNew
                ? t("admin.members.grantTitle", { name: p.editing.label })
                : t("admin.members.editTitle", { name: p.editing.label })}
            </DialogTitle>
          </DialogHeader>
          <Field label={t("admin.members.name")} htmlFor={ids.name}>
            <Input id={ids.name} value={name} onChange={(e) => setName(e.target.value)} autoComplete="off" />
          </Field>
          {offerOwn && (
            <div className="grid gap-3 rounded-md border px-3 py-2.5">
              <label htmlFor={ids.own} className="flex items-start justify-between gap-3">
                <span>
                  <span className="block text-sm font-medium">{t("admin.members.personalTitle")}</span>
                  <span className="block text-xs text-muted-foreground">{t("admin.members.personalHint")}</span>
                </span>
                <Switch id={ids.own} checked={own} onCheckedChange={setOwn} />
              </label>
              {own && (
                <Field label={t("admin.members.personalAddress")} htmlFor={ids.address}>
                  <Input
                    id={ids.address}
                    type="email"
                    value={typed ?? suggested}
                    onChange={(e) => setTyped(e.target.value)}
                    required
                    autoComplete="off"
                    spellCheck={false}
                  />
                </Field>
              )}
            </div>
          )}
          <fieldset className="grid gap-2">
            <legend className="pb-1 text-sm font-medium">{t("admin.members.mailboxes")}</legend>
            {p.shared.map((b) => {
              const on = admin || picked.has(b.name);
              return (
                <label key={b.name} className="flex items-center gap-2.5 text-sm">
                  <Checkbox
                    checked={on}
                    disabled={admin}
                    onCheckedChange={(v) => {
                      const next = new Set(picked);
                      if (v === true) next.add(b.name);
                      else next.delete(b.name);
                      setPicked(next);
                    }}
                  />
                  <span className="min-w-0 flex-1 truncate">{b.label}</span>
                  {on && admin && <Check className="size-3.5 text-muted-foreground" aria-hidden="true" />}
                </label>
              );
            })}
          </fieldset>
          <label htmlFor={ids.admin} className="flex items-start justify-between gap-3 rounded-md border px-3 py-2.5">
            <span>
              <span className="block text-sm font-medium">{t("admin.members.admin")}</span>
              <span className="block text-xs text-muted-foreground">{t("admin.members.adminHint")}</span>
            </span>
            <Switch id={ids.admin} checked={admin} onCheckedChange={setAdmin} disabled={p.self} />
          </label>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={p.onClose}>
              {t("common.cancel")}
            </Button>
            <Button type="submit" disabled={busy}>
              {t("admin.save")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
