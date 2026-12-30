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
html,body{height:auto!important;min-height:0!important;max-height:none!important}
body{display:flow-root!important;position:relative!important}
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
 * Native user script: fits the message to the width, then reports the content height (and again whenever it changes)
 * to size the WebView. The WebView doesn't scroll, so a fixed-width newsletter (`<table width="600">`, which CSS
 * `max-width` cannot shrink: the cell around it grows with it) is zoomed out to the viewport instead of being cut.
 *
 * The WebView follows the height reported, so nothing measured may depend on the WebView's own height, or it would grow
 * without end or stop short: units of the viewport's height become pixels (of a screen 640 high), `height: 100%` has
 * nothing to refer to (the document's CSS), and the height is the body's, which holds floats and grows with what sticks
 * out of it. (`documentElement.scrollHeight` is never less than the viewport: it could not shrink.)
 */
export const HEIGHT_PROBE = `(function(){
  var b = document.body; if (!b) return;
  function px(css){
    return css.replace(/:[^:;{}]*(?=[;}]|$)/g, function(value){
      return value.replace(/(-?\\d*\\.?\\d+)(?:[sld]?v|cq)(h|b|min|max)\\b/gi, function(_, n, unit){
        var u = unit.toLowerCase(), w = window.innerWidth;
        return n * (u === 'min' ? Math.min(w, 640) : u === 'max' ? Math.max(w, 640) : 640) / 100 + 'px';
      });
    });
  }
  Array.prototype.forEach.call(document.querySelectorAll('style'), function(s){ var css = px(s.textContent); if (css !== s.textContent) s.textContent = css; });
  Array.prototype.forEach.call(document.querySelectorAll('[style]'), function(e){ var css = e.getAttribute('style'), to = px(css); if (to !== css) e.style.cssText = to; });
  function fit(){
    var d = document.documentElement;
    b.style.zoom = '';
    var vw = d.clientWidth, w = d.scrollWidth;
    if (vw > 0 && w > vw + 1) b.style.zoom = String(Math.max(0.3, vw / w));
  }
  function height(){
    var r = b.getBoundingClientRect(), scale = b.offsetWidth ? r.width / b.offsetWidth : 1;
    var margin = parseFloat(getComputedStyle(b).marginBottom) || 0;
    return Math.ceil(r.top + window.scrollY + (b.scrollHeight + b.offsetHeight - b.clientHeight + margin) * scale);
  }
  function post(){ try { fit(); window.ReactNativeWebView.postMessage(String(height())); } catch (e) {} }
  post();
  window.addEventListener('load', post);
  Array.prototype.forEach.call(document.images, function(i){ i.addEventListener('load', post); i.addEventListener('error', post); });
  if (window.ResizeObserver) new ResizeObserver(post).observe(b);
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
