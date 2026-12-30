import { useState } from "react";
import { useEmberClient } from "@freecorps/ember-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { api, type Message } from "@/lib/api";
import { useI18n } from "@/i18n/context";

export function MessageDetails({ message: m }: { message: Message }) {
  const { t } = useI18n();
  const client = useEmberClient();
  const [busy, setBusy] = useState(false);
  async function download() {
    setBusy(true);
    try {
      const url = await client.query(api.inbox.original, { threadId: m.threadId, messageId: m._id });
      if (!url) throw new Error();
      const a = document.createElement("a");
      a.href = url;
      a.download = "message.eml";
      a.rel = "noopener noreferrer";
      a.referrerPolicy = "no-referrer";
      a.click();
    } catch {
      toast.error(t("common.error"));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="mb-2 space-y-1 text-xs text-muted-foreground">
      {m.truncated && <output className="block">{t("thread.truncated")}</output>}
      {!!m.droppedAttachments && <output className="block">{t("thread.dropped", { count: m.droppedAttachments })}</output>}
      <details className="break-words">
        <summary className="w-fit cursor-pointer">{t("thread.headers")}</summary>
        {m.auth && (
          <p>
            SPF {m.auth.spf} · DKIM {m.auth.dkim} · DMARC {m.auth.dmarc}
          </p>
        )}
        {m.messageIdHeader && <p>Message-ID: {m.messageIdHeader}</p>}
        {m.inReplyTo && <p>In-Reply-To: {m.inReplyTo}</p>}
        {!!m.references?.length && <p>References: {m.references.join(" ")}</p>}
        {m.raw && (
          <Button disabled={busy} variant="outline" size="xs" onClick={() => void download()}>
            {t("thread.original")}
          </Button>
        )}
      </details>
    </div>
  );
}
