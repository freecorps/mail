import { useState } from "react";
import { useQuerySnapshot } from "@freecorps/ember-react";
import { draftRows, type MailFolder, type FolderCursor } from "@freecorps/mail-core";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { useI18n } from "@/i18n/context";
import { api, type DraftDoc } from "@/lib/api";
import { openWindow } from "@/model/dock";
import { useHeldDrafts } from "@/model/drafts";

export default function FolderDialog({ kind, close, open }: { kind: MailFolder; close: () => void; open: (id: string) => void }) {
  const { t, locale } = useI18n();
  const [limit, setLimit] = useState(30);
  const [pages, setPages] = useState<FolderCursor[]>([]);
  const after = pages.at(-1);
  const held = useHeldDrafts();
  const drafts = useQuerySnapshot(api.inbox.drafts, kind === "drafts" ? {} : "skip");
  const list = useQuerySnapshot(api.inbox.folder, kind === "drafts" ? "skip" : { kind, limit, ...(after ? { after } : {}) });
  const result = kind === "drafts" ? drafts : list;
  const rows = kind === "drafts" ? draftRows((drafts.value ?? []).filter((d) => !held.has(d._id))) : (list.value?.rows ?? []);
  function resume(d: DraftDoc) {
    if (d.kind === "compose") return openWindow({ kind: "compose", draft: d });
    if (!d.threadId) return false;
    if (d.kind === "forward" && d.messageId)
      return openWindow({
        kind: "forward",
        draft: d,
        forward: { threadId: d.threadId, messageId: d.messageId, mailbox: d.mailbox, subject: d.subject, text: "", files: [] },
      });
    open(d.threadId);
    return true;
  }
  const fmt = new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" });
  const next = list.value?.after;
  return (
    <Dialog
      open
      onOpenChange={(v) => {
        if (!v) close();
      }}
    >
      <DialogContent closeLabel={t("common.close")} aria-describedby={undefined} className="gap-3">
        <DialogTitle>{t(`folders.${kind}`)}</DialogTitle>
        <div className="max-h-[65dvh] overflow-y-auto divide-y">
          {result.status === "error" ? (
            <p role="alert">{t("common.error")}</p>
          ) : !result.value ? (
            <output>{t("common.loading")}</output>
          ) : !rows.length && !next ? (
            <p>{t("folders.empty")}</p>
          ) : (
            rows.map((row) => (
              <button
                type="button"
                key={row.id}
                className="block w-full min-w-0 rounded-md p-3 text-left hover:bg-accent focus-visible:ring-2"
                onClick={() => {
                  if ("draft" in row) {
                    if (!resume(row.draft)) return void toast.error(t("compose.tooMany"));
                  } else open(row.threadId);
                  close();
                }}
              >
                <span className="block truncate font-medium">{row.subject || t("compose.noSubject")}</span>
                <span className="block truncate text-xs text-muted-foreground">
                  {row.mailbox} · {fmt.format(row.at)}
                </span>
              </button>
            ))
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          {pages.length > 0 && (
            <Button variant="outline" onClick={() => setPages((p) => p.slice(0, -1))}>
              {t("folders.previous")}
            </Button>
          )}
          {list.value?.more && (
            <Button variant="outline" onClick={() => (next ? setPages((p) => [...p, next]) : setLimit(limit + 30))}>
              {t(next ? "folders.scan" : "folders.more")}
            </Button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
