import { useEffect, useState } from "react";
import { useMutation, useQuerySnapshot } from "@freecorps/ember-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { useI18n } from "@/i18n/context";
import { api, type Mailbox } from "@/lib/api";
import { authClient } from "@/lib/auth";
import type { useDesktopAlerts } from "@/model/desktopAlerts";

function field(data: FormData, key: string) {
  const value = data.get(key);
  return typeof value === "string" ? value : "";
}

type Sessions = Array<typeof authClient.$Infer.Session.session>;
export default function AccountDialog({
  name,
  mailboxes,
  alerts,
  close,
}: {
  name: string | null;
  mailboxes: Mailbox[];
  alerts: ReturnType<typeof useDesktopAlerts>;
  close: () => void;
}) {
  const { t, locale } = useI18n();
  const { data } = authClient.useSession();
  const [sessions, setSessions] = useState<Sessions | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const prefs = useQuerySnapshot(api.inbox.notifications, {});
  const update = useMutation(api.inbox.setNotifications);
  const rename = useMutation(api.inbox.setDisplayName);
  useEffect(() => {
    let active = true;
    void authClient
      .listSessions()
      .then((r) => {
        if (!active) return;
        setSessions(r.data);
        setFailed(!!r.error);
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [revision]);
  async function save(work: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    try {
      await work();
      toast.success(t("account.saved"));
    } catch {
      toast.error(t("common.error"));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(v) => {
        if (!v) close();
      }}
    >
      <DialogContent closeLabel={t("common.close")} aria-describedby={undefined}>
        <DialogTitle>{t("account.profile")}</DialogTitle>
        <div className="max-h-[70dvh] min-w-0 space-y-5 overflow-y-auto pr-1 text-sm">
          <form
            className="flex items-end gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              const value = field(new FormData(e.currentTarget), "name").trim();
              void save(() => rename({ name: value }));
            }}
          >
            <label className="grid flex-1 gap-1">
              {t("account.name")}
              <Input name="name" required maxLength={100} defaultValue={name ?? data?.user.name ?? ""} />
            </label>
            <Button disabled={busy} type="submit">
              {t("account.save")}
            </Button>
          </form>
          <section className="grid gap-3 border-t pt-4">
            <h3 className="font-medium">{t("account.notifications")}</h3>
            {alerts.supported && (
              <label className="flex items-center justify-between gap-2">
                {t("account.browser")}
                <Switch checked={alerts.enabled} onCheckedChange={(v) => void alerts.toggle(v)} />
              </label>
            )}
            {prefs.value ? (
              <>
                <label className="flex items-center justify-between gap-2">
                  {t("account.preview")}
                  <Switch
                    disabled={busy}
                    checked={prefs.value.preview}
                    onCheckedChange={(preview) => void save(() => update({ preview }))}
                  />
                </label>
                {mailboxes.map((b) => (
                  <label className="flex items-center justify-between gap-2" key={b.name}>
                    <span className="truncate">{b.address}</span>
                    <Switch
                      disabled={busy}
                      checked={!prefs.value?.muted.includes(b.name)}
                      onCheckedChange={(enabled) => void save(() => update({ mailbox: b.name, enabled }))}
                    />
                  </label>
                ))}
              </>
            ) : (
              <p>{t(prefs.status === "error" ? "common.error" : "common.loading")}</p>
            )}
          </section>
          <form
            className="grid gap-3 border-t pt-4"
            onSubmit={(e) => {
              e.preventDefault();
              const form = e.currentTarget;
              const values = new FormData(form);
              void save(async () => {
                const r = await authClient.changePassword({
                  currentPassword: field(values, "current"),
                  newPassword: field(values, "new"),
                  revokeOtherSessions: true,
                });
                if (r.error) throw new Error();
                form.reset();
                setRevision((v) => v + 1);
              });
            }}
          >
            <input type="hidden" autoComplete="username" value={data?.user.email ?? ""} />
            <label className="grid gap-1">
              {t("account.password")}
              <Input type="password" name="current" autoComplete="current-password" required />
            </label>
            <label className="grid gap-1">
              {t("account.nextPassword")}
              <Input type="password" name="new" autoComplete="new-password" minLength={8} maxLength={128} required />
            </label>
            <Button variant="outline" className="h-auto whitespace-normal" disabled={busy} type="submit">
              {t("account.changePassword")}
            </Button>
          </form>
          <section className="grid gap-2 border-t pt-4">
            <h3 className="font-medium">{t("account.sessions")}</h3>
            {failed ? (
              <p role="alert">{t("common.error")}</p>
            ) : !sessions ? (
              <p>{t("common.loading")}</p>
            ) : (
              sessions.map((s) => (
                <div key={s.id} className="flex min-w-0 items-center justify-between gap-2">
                  <div className="min-w-0">
                    <p className="truncate" title={s.userAgent ?? ""}>
                      {s.userAgent || t("account.unknownDevice")}
                    </p>
                    <p className="text-xs text-muted-foreground">{new Date(s.createdAt).toLocaleString(locale)}</p>
                  </div>
                  {s.id === data?.session.id ? (
                    <span>{t("common.current")}</span>
                  ) : (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy || !data}
                      onClick={() =>
                        void save(async () => {
                          const r = await authClient.revokeSession({ token: s.token });
                          if (r.error) throw new Error();
                          setRevision((v) => v + 1);
                        })
                      }
                    >
                      {t("account.revoke")}
                    </Button>
                  )}
                </div>
              ))
            )}
          </section>
        </div>
      </DialogContent>
    </Dialog>
  );
}
