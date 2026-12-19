// One HTML message in a sandboxed iframe (see lib/emailHtml.ts for the layers). Remote images stay blocked until
// the user clicks "Load images"; the frame grows to its content (same-origin lets the app measure it — the sandbox
// still allows no script at all).
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { usePrefs } from "@/lib/prefs";
import { ImageOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n/context";
import { buildEmailDocument, EMAIL_SANDBOX, hasRemoteImages } from "@/lib/emailHtml";

const heights = new Map<string, number>();
export const EmailFrame = memo(function EmailFrame({
  messageId,
  html,
  cid,
  title,
  images,
}: {
  messageId?: string;
  html: string;
  cid: Record<string, string>;
  title: string;
  /** Shared "load images" choice (a message and its quote, in two frames); else the frame keeps its own. */
  images?: { load: boolean; onLoad: () => void };
}) {
  const { t } = useI18n();
  const { theme } = usePrefs();
  const [adapt, setAdapt] = useState(false);
  const [own, setOwn] = useState(false);
  const loadImages = images ? images.load : own;
  const setLoadImages = images ? images.onLoad : () => setOwn(true);
  const remote = useMemo(() => hasRemoteImages(html), [html]);
  const doc = useMemo(() => buildEmailDocument(html, { loadImages, cid }), [html, loadImages, cid]);
  const ref = useRef<HTMLIFrameElement>(null);
  const cacheKey = messageId ? messageId + "/" + html.length + "/" + loadImages : "";
  const [height, setHeight] = useState(() => heights.get(cacheKey) ?? 160);

  useEffect(() => {
    const frame = ref.current;
    if (!frame) return;
    let observer: ResizeObserver | null = null;
    const forwardKeys = (e: KeyboardEvent) => {
      // Shortcuts keep working after a click inside the message (cancelable: a layer over the messages can take the key).
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: e.key,
          metaKey: e.metaKey,
          ctrlKey: e.ctrlKey,
          altKey: e.altKey,
          shiftKey: e.shiftKey,
          cancelable: true,
        }),
      );
    };
    const onLoad = () => {
      const d = frame.contentDocument;
      if (!d?.documentElement) return;
      const measure = () => {
        const measured = Math.min(20000, Math.max(60, Math.ceil(d.body.scrollHeight)));
        if (cacheKey) {
          if (heights.size >= 200) heights.delete(heights.keys().next().value!);
          heights.set(cacheKey, measured);
        }
        setHeight(measured);
      };
      measure();
      observer?.disconnect();
      observer = new ResizeObserver(measure);
      observer.observe(d.body);
      d.addEventListener("keydown", forwardKeys);
    };
    frame.addEventListener("load", onLoad);
    return () => {
      frame.removeEventListener("load", onLoad);
      observer?.disconnect();
    };
  }, [doc, cacheKey]);

  useEffect(() => {
    const frame = ref.current;
    if (!frame) return;
    const update = () => {
      const root = frame.contentDocument?.documentElement;
      if (root) root.toggleAttribute("data-adapt-images", theme === "dark" && adapt);
    };
    update();
    frame.addEventListener("load", update);
    return () => frame.removeEventListener("load", update);
  }, [theme, adapt]);
  return (
    <div className="space-y-2">
      {remote && !loadImages && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-dashed px-3 py-2 text-xs text-muted-foreground">
          <span className="flex items-center gap-2">
            <ImageOff className="size-3.5" aria-hidden="true" />
            {t("thread.imagesBlocked")}
          </span>
          <Button size="xs" variant="outline" onClick={setLoadImages}>
            {t("thread.loadImages")}
          </Button>
        </div>
      )}
      {theme === "dark" && (
        <Button variant="ghost" size="xs" aria-pressed={adapt} onClick={() => setAdapt(!adapt)}>
          {t(adapt ? "thread.light" : "thread.dark")}
        </Button>
      )}
      <iframe
        ref={ref}
        title={title}
        sandbox={EMAIL_SANDBOX}
        srcDoc={doc}
        referrerPolicy="no-referrer"
        style={{ height, filter: theme === "dark" && adapt ? "invert(1) hue-rotate(180deg)" : undefined }}
        className="block w-full rounded-md border-0 bg-white"
      />
    </div>
  );
});
