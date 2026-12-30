// One message's HTML in a locked-down WebView, sized to its content (see lib/emailHtml.ts for the layers).
import { memo, useMemo, useState } from "react";
import { Linking, PixelRatio, StyleSheet, View } from "react-native";
import { WebView, type WebViewMessageEvent, type WebViewNavigation } from "react-native-webview";
import { router } from "expo-router";
import { buildEmailDocument, mailRecipient, HEIGHT_PROBE, isExternalLink, isInitialLoad } from "../lib/emailHtml";
import { paper, type } from "../theme";

const heights = new Map<string, number>();
export const EmailHtmlView = memo(function EmailHtmlView({ messageId, html, loadImages, cid }: { messageId: string; html: string; loadImages: boolean; cid: Record<string, string> }) {
  const key = messageId + "/" + html.length + "/" + loadImages;
  const [height, setHeight] = useState(() => heights.get(key) ?? 80);
  // The body text size of the ramp, scaled with Dynamic Type (up to 2×) like native text.
  const fontSize = Math.round((type.callout.fontSize ?? 16) * Math.min(PixelRatio.getFontScale(), 2));
  const source = useMemo(() => ({ html: buildEmailDocument(html, { loadImages, cid, fontSize }), baseUrl: "about:blank" }), [html, loadImages, cid, fontSize]);

  const onShouldStart = (req: WebViewNavigation) => {
    if (req.url.startsWith("about:blank#") || req.url.startsWith("about:srcdoc#")) return true;
    if (req.navigationType !== "click" && isInitialLoad(req.url)) return true;
    // Every other navigation is cancelled; a tapped http(s)/mailto/tel link opens outside the app. (Android reports
    // no navigationType; with page scripts blocked by CSP, its navigations come from taps.)
    const tapped = req.navigationType === "click" || req.navigationType === undefined;
    if (tapped && /^mailto:/i.test(req.url)) {
      const to = mailRecipient(req.url);
      if (to) {
        router.push({ pathname: "/compose", params: { to } });
        return false;
      }
      // Several recipients, or something else than an address: the phone's mail app shows what the link asks for.
    }
    if (tapped && isExternalLink(req.url)) Linking.openURL(req.url).catch(() => {});
    return false;
  };
  const onMessage = (e: WebViewMessageEvent) => {
    const h = Number(e.nativeEvent.data);
    if (Number.isFinite(h) && h > 0) {
      const measured = Math.min(h, 20_000);
      if (heights.size >= 200) heights.delete(heights.keys().next().value!);
      heights.set(key, measured);
      setHeight(measured);
    }
  };

  return (
    <View style={[styles.box, { height }]}>
      <WebView
        key={key}
        source={source}
        // Pass every navigation to the handler. A non-whitelisted URL would go straight to the OS.
        originWhitelist={["*"]}
        onShouldStartLoadWithRequest={onShouldStart}
        onMessage={onMessage}
        injectedJavaScript={HEIGHT_PROBE}
        injectedJavaScriptForMainFrameOnly
        javaScriptEnabled
        javaScriptCanOpenWindowsAutomatically={false}
        setSupportMultipleWindows={false}
        allowFileAccess={false}
        allowFileAccessFromFileURLs={false}
        allowUniversalAccessFromFileURLs={false}
        allowsLinkPreview={false}
        allowsInlineMediaPlayback={false}
        mediaPlaybackRequiresUserAction
        incognito
        cacheEnabled={false}
        thirdPartyCookiesEnabled={false}
        sharedCookiesEnabled={false}
        dataDetectorTypes={NO_DATA_DETECTORS}
        mixedContentMode="never"
        geolocationEnabled={false}
        scrollEnabled={height >= 20_000}
        nestedScrollEnabled={height >= 20_000}
        showsVerticalScrollIndicator={false}
        automaticallyAdjustContentInsets={false}
        style={styles.web}
      />
    </View>
  );
});

// An array (Android passes the prop to native as is; a bare string aborts the debug build in RNCWebViewProps), and a
// constant (iOS warns when the prop's identity changes after the first render).
const NO_DATA_DETECTORS: ["none"] = ["none"];

const styles = StyleSheet.create({
  // Full width, square: the message is a sheet of paper on the page, not a card.
  box: { overflow: "hidden", backgroundColor: paper.background },
  web: { flex: 1, backgroundColor: "transparent" },
});
