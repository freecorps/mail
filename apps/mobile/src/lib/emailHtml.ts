// Inbound HTML mail in a WebView: the shared rules (@freecorps/mail-email-html: sanitizer with a URL allowlist, CSP,
// cid: resolution — the same ones the web inbox uses in its iframe) plus what only the WebView needs.
//
// The outermost layer is the WebView itself (EmailHtmlView): no file access, no window.open, every navigation is
// cancelled and links open outside the app (after the user taps them, and only if `isExternalLink`), the document
// is loaded from a string with an opaque origin.
//
// The height probe the app injects runs as a native user script (WKUserScript / evaluateJavascript), which page CSP
// does not apply to; it only posts `document.documentElement.scrollHeight` back.
import { emailBody, emailHeadMeta, type EmailDocumentOptions } from "@freecorps/mail-email-html";
import { paper } from "../theme/paper";

export {
  contentSecurityPolicy,
  hasRemoteImages,
  isExternalLink,
  resolveCid,
  sanitizeEmailHtml,
  urlAttrAllowed,
  type EmailDocumentOptions,
} from "@freecorps/mail-email-html";

/** The full document the WebView loads for one message. */
export function buildEmailDocument(html: string, o: EmailDocumentOptions = {}): string {
  const body = emailBody(html, o.cid ?? {});
  const size = o.fontSize ?? 16;
  return `<!doctype html><html><head>${emailHeadMeta(o)}
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=5">
<meta name="color-scheme" content="light">
<style>
html,body{margin:0;padding:0;background:${paper.background};color:${paper.text};-webkit-text-size-adjust:100%;word-wrap:break-word;overflow-wrap:anywhere}
body{font:-apple-system-body;font-family:-apple-system,system-ui,Roboto,"Helvetica Neue",sans-serif;font-size:${size}px;line-height:1.45;padding:0 16px 12px}
img{max-width:100%!important;height:auto!important}
table{max-width:100%!important}
pre,code{white-space:pre-wrap}
blockquote{margin:8px 0;padding-left:10px;border-left:3px solid ${paper.quoteRule};color:${paper.quoteText}}
a{color:${paper.link}}
</style></head><body>${body}</body></html>`;
}

/**
 * Native user script: fits the message to the width, then reports the content height (and again after images load)
 * to size the WebView. The WebView doesn't scroll, so a fixed-width newsletter (`<table width="600">`, which CSS
 * `max-width` cannot shrink: the cell around it grows with it) is zoomed out to the viewport instead of being cut.
 * The height is the document's, not the body box's: that one leaves out floats (`<table align="left">`) and positioned
 * blocks. A resize that only follows the height just reported is not measured again: mail sized in `vh` would grow
 * without end.
 */
export const HEIGHT_PROBE = `(function(){
  function fit(){
    var b = document.body, d = document.documentElement; if (!b) return;
    b.style.zoom = '';
    var vw = d.clientWidth, w = d.scrollWidth;
    if (vw > 0 && w > vw + 1) b.style.zoom = String(Math.max(0.3, vw / w));
  }
  var vw = 0, vh = 0;
  function post(){ try { vw = window.innerWidth; vh = window.innerHeight; fit(); window.ReactNativeWebView.postMessage(String(Math.ceil(document.documentElement.scrollHeight))); } catch (e) {} }
  post();
  window.addEventListener('load', post);
  Array.prototype.forEach.call(document.images, function(i){ i.addEventListener('load', post); i.addEventListener('error', post); });
  if (window.ResizeObserver) new ResizeObserver(function(){
    if (window.innerWidth === vw && window.innerHeight !== vh) { vh = window.innerHeight; return; }
    post();
  }).observe(document.body);
})(); true;`;

/** Navigation requests the WebView may perform itself: only the initial string document. */
/** Only one plain address. Never prefill blind recipients, headers or the message from untrusted mail. */
export function mailRecipient(url: string): string | null {
  if (!/^mailto:/i.test(url)) return null;
  try {
    const address = decodeURIComponent(url.slice(7).split(/[?#]/, 1)[0] ?? "");
    return /^[^\s@<>,;:?\x00-\x1f]+@[^\s@<>,;:?\x00-\x1f]+\.[^\s@<>,;:?\x00-\x1f]+$/.test(address) ? address : null;
  } catch { return null; }
}

export function isInitialLoad(url: string): boolean {
  return url === "about:blank" || url.startsWith("data:") || url === "" || url.startsWith("about:srcdoc");
}
