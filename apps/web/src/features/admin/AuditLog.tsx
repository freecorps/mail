import { useState } from "react";
import { useQuerySnapshot } from "@freecorps/ember-react";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n/context";
import { api } from "@/lib/api";

export function AuditLog() {
  const { t, locale } = useI18n();
  const [pages, setPages] = useState<string[]>([]);
  const result = useQuerySnapshot(api.console.auditLog, { cursor: pages.at(-1) ?? null });
  const next = result.value?.next;
  const fmt = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "medium" });
  return (
    <section>
      <h2 className="text-lg font-semibold">{t("admin.section.audit")}</h2>
      {result.status === "error" ? (
        <p role="alert">{t("common.error")}</p>
      ) : !result.value ? (
        <p>{t("common.loading")}</p>
      ) : !result.value.page.length ? (
        <p>{t("audit.empty")}</p>
      ) : (
        <ol className="my-4 divide-y">
          {result.value.page.map((entry) => (
            <li key={entry._id} className="grid gap-1 py-3 text-sm wrap-anywhere">
              <div className="flex flex-wrap justify-between gap-1">
                <strong>
                  {t(`audit.${entry.op}`)} · {entry.table}
                </strong>
                <time>{fmt.format(entry.at)}</time>
              </div>
              <span>
                {t("audit.actor")} {entry.actor}
              </span>
              <span className="text-muted-foreground">
                {entry.docId} {entry.fields.join(", ")}
              </span>
            </li>
          ))}
        </ol>
      )}
      <div className="flex gap-2">
        {!!pages.length && (
          <Button variant="outline" onClick={() => setPages((p) => p.slice(0, -1))}>
            {t("folders.previous")}
          </Button>
        )}
        {next && (
          <Button variant="outline" onClick={() => setPages((p) => [...p, next])}>
            {t("folders.more")}
          </Button>
        )}
      </div>
    </section>
  );
}
