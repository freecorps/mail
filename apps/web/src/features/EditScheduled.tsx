import { useState } from "react";
import { useConnectionState, useMutation } from "@freecorps/ember-react";
import { toast } from "sonner";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { useNow } from "@/lib/now";
import { useI18n } from "@/i18n/context";
import { api, type Message } from "@/lib/api";
import { textToHtml } from "@/lib/editorText";
import { withoutFileLinks } from "@freecorps/mail-email-html/compose";

import { LazyEditor } from "./editor/LazyEditor";

function localTime(at: number) {
  return new Date(at - new Date(at).getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

// Isolated from normal drafts and the undo queue. The original job stays active until its replacement commits.
export function EditScheduled({
  message: m,
  reply,
  quoteHeader,
  close,
  saved,
}: {
  message: Message;
  reply: boolean;
  /** The line above the quoted message, in the member's language (a reply). */
  quoteHeader?: string;
  close: () => void;
  saved: (threadId?: string) => void;
}) {
  const { t } = useI18n();
  const { connected } = useConnectionState();
  const compose = useMutation(api.inbox.compose);
  const respond = useMutation(api.inbox.reply);
  const [time, setTime] = useState(() => localTime(m.scheduledFor!));
  // The links of its large files are off: the server writes them again, with the new date.
  const [initial] = useState(() => {
    const written = withoutFileLinks(m);
    return { text: written.text, html: written.html ?? textToHtml(written.text) };
  });
  const [body, setBody] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const sendAt = new Date(time).getTime();
  const now = useNow(10000);
  const valid = connected && sendAt > now && !!body.text.trim() && !busy;
  async function submit() {
    if (!valid || !m.emailId) return;
    setBusy(true);
    setError(false);
    const common = {
      replaceEmailId: m.emailId,
      sendAt,
      requestId: crypto.randomUUID(),
      bodyHtml: body.html,
      text: body.text,
      ...(m.signed === false ? { signature: false } : {}),
      cc: m.cc.map((a) => a.email),
      bcc: m.bcc?.map((a) => a.email) ?? [],
      attachments: m.attachments.map(({ file, filename, contentType }) => ({ file, filename, contentType })),
    };
    try {
      const result = reply
        ? await respond({ ...common, threadId: m.threadId, ...(quoteHeader ? { quoteHeader } : {}) })
        : await compose({ ...common, mailbox: m.mailbox, subject: m.subject, to: m.to.map((a) => a.email) });
      toast.success(t("account.saved"));
      saved("threadId" in result && typeof result.threadId === "string" ? result.threadId : undefined);
    } catch {
      setError(true);
      setBusy(false);
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!busy && !open) close();
      }}
    >
      <DialogContent closeLabel={t("common.close")} aria-describedby={undefined}>
        <DialogTitle>{t("thread.editSchedule")}</DialogTitle>
        <div className="max-h-[65dvh] space-y-3 overflow-y-auto text-sm">
          <p className="text-muted-foreground">{t("thread.keepSchedule")}</p>
          <div className="break-words">
            <p>{t("thread.to", { to: m.to.map((a) => a.email).join(", ") })}</p>
            {m.cc.length > 0 && (
              <p>
                {t("compose.cc")} {m.cc.map((a) => a.email).join(", ")}
              </p>
            )}
            {!!m.bcc?.length && (
              <p>
                {t("compose.bcc")} {m.bcc.map((a) => a.email).join(", ")}
              </p>
            )}
            <p className="font-medium">{m.subject}</p>
            {m.attachments.map((file) => (
              <p key={file.file}>{file.filename}</p>
            ))}
          </div>
          <div className="rounded-md border">
            <LazyEditor
              initialHtml={initial.html}
              onChange={setBody}
              label={t("schedule.edit")}
              placeholder={t("schedule.edit")}
              onSubmit={() => void submit()}
            />
          </div>
          <label className="grid gap-1">
            {t("thread.sendAt")}
            <Input type="datetime-local" value={time} onChange={(e) => setTime(e.target.value)} />
          </label>
          {error && <p role="alert">{t("common.error")}</p>}
          {!connected && <output>{t("common.offline")}</output>}
        </div>
        <Button disabled={!valid} onClick={() => void submit()}>
          {t("thread.saveSchedule")}
        </Button>
      </DialogContent>
    </Dialog>
  );
}
