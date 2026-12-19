import { useEffect, useRef, useState } from "react";
import { useQuerySnapshot } from "@freecorps/ember-react";
import { toast } from "sonner";
import { api, type Mailbox } from "@/lib/api";
import { useI18n } from "@/i18n/context";

export function increased(previous: Map<string, number>, current: Mailbox[], muted: string[]) {
  return current.some((box) => !muted.includes(box.name) && box.unread > (previous.get(box.name) ?? box.unread));
}

// Consent is local to this open inbox. Never put a sender, mailbox or subject on the lock screen.
export function useDesktopAlerts(userId: string, boxes: Mailbox[]) {
  const { t } = useI18n();
  const [owner, setOwner] = useState<string | null>(null);
  const enabled = owner === userId;
  const prefs = useQuerySnapshot(api.inbox.notifications, enabled ? {} : "skip").value;
  const last = useRef(new Map<string, number>());
  const active = useRef<Notification | null>(null);
  useEffect(() => {
    if (!enabled || !prefs) return;
    const notify = increased(last.current, boxes, prefs.muted);
    last.current = new Map(boxes.map((b) => [b.name, b.unread]));
    if (!notify || !document.hidden || Notification.permission !== "granted") return;
    try {
      const n = new Notification(t("account.newMail"), { tag: "mail-unread" });
      n.onclick = () => {
        window.focus();
        n.close();
      };
      active.current = n;
    } catch {
      queueMicrotask(() => setOwner(null));
      toast.error(t("account.denied"));
    }
  }, [boxes, enabled, prefs, t]);
  useEffect(() => {
    function close() {
      active.current?.close();
      active.current = null;
    }
    document.addEventListener("visibilitychange", close);
    window.addEventListener("pagehide", close);
    return () => {
      close();
      last.current.clear();
      document.removeEventListener("visibilitychange", close);
      window.removeEventListener("pagehide", close);
    };
  }, [enabled]);
  async function toggle(v: boolean) {
    if (!v) return setOwner(null);
    try {
      if ((await Notification.requestPermission()) === "granted") return setOwner(userId);
    } catch {
      /* The browser may disallow permission requests. */
    }
    toast.error(t("account.denied"));
  }
  return { enabled, toggle, supported: typeof Notification !== "undefined" };
}
