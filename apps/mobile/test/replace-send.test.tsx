// "Enviar" on an edited scheduled message, in the real ComposeScreen (native modules mocked): once the undo delay ran
// out there is no composer and no draft, so whatever stops the send must bring the text back, able to go out.
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { replaceFailure } from "../src/model/replace";
import type { UndoneCompose } from "../src/model/undone-compose";

const at = vi.hoisted(() => ({
  params: {} as Record<string, string>,
  connected: true,
  push: vi.fn(),
  notify: vi.fn(),
  compose: vi.fn(),
  saveDraft: vi.fn(async (_: Record<string, unknown>) => ({ id: "d1" })),
  send: undefined as (() => void) | false | undefined,
  /** The delay ran out / "Desfazer". */
  run: undefined as (() => void) | undefined,
  undo: undefined as (() => void) | undefined,
}));

const nothing = () => null;
vi.mock("react-native", () => ({ ActionSheetIOS: {}, Alert: { alert: vi.fn() }, StyleSheet: { create: (x: unknown) => x, hairlineWidth: 1 }, TextInput: nothing, View: nothing }));
vi.mock("react-native-keyboard-controller", () => ({ KeyboardAwareScrollView: nothing }));
vi.mock("@expo/ui", () => ({ Switch: nothing }));
vi.mock("expo-router", () => {
  const Toolbar = Object.assign(nothing, { Button: nothing, Menu: nothing, MenuAction: nothing, Spacer: nothing, View: nothing, Label: nothing, Icon: nothing });
  return {
    router: { push: at.push, back: vi.fn() },
    Stack: Object.assign(nothing, { Screen: nothing, Title: nothing, Toolbar }),
    useIsFocused: () => true,
    useLocalSearchParams: () => at.params,
    usePreventRemove: () => {},
  };
});
vi.mock("../src/api", () => ({ api: { inbox: new Proxy({}, { get: (_, name) => name }) } }));
vi.mock("@freecorps/ember-react-native", () => ({
  useConnectionState: () => ({ connected: true }),
  useQuery: (name: string) => ({ mailboxes: [{ name: "support", address: "support@acme.test" }], drafts: [], me: { member: true, userId: "bia", name: "Bia" } })[name],
  useMutation: (name: string) => ({ compose: at.compose, saveDraft: at.saveDraft })[name] ?? vi.fn(async () => ({})),
}));
vi.mock("../src/ember", () => ({ emberClient: { connectionState: () => ({ connected: at.connected }) } }));
vi.mock("../src/components/EmailHtmlView", () => ({ EmailHtmlView: nothing }));
vi.mock("../src/components/native/brand-host", () => ({ BrandHost: nothing }));
vi.mock("../src/components/icons", () => ({ Icons: {}, useMaterialSource: nothing, useToolbarIcon: nothing }));
vi.mock("../src/components/token-field", () => ({ TokenField: nothing }));
vi.mock("../src/components/AttachmentMenu", () => ({ AttachmentMenu: nothing }));
vi.mock("../src/components/Uploads", () => ({ UploadStrip: nothing }));
vi.mock("../src/components/ui", () => ({ IconButton: nothing, Loading: nothing, MenuButton: nothing, Separator: nothing, ThemedText: nothing }));
vi.mock("../src/i18n", () => ({ useI18n: () => ({ t: (k: string) => k, locale: "pt-BR", clock24: true }) }));
vi.mock("../src/keys", () => ({ useShortcuts: (k: { send?: () => void }) => void ("send" in k && (at.send = k.send)) }));
vi.mock("../src/lib/uploads", async () => {
  const { useState } = await import("react");
  return {
    useUploadOne: nothing,
    useUploads: () => {
      const [files, setFiles] = useState<unknown[]>([]);
      const [restore] = useState(() => (f: unknown[]) => setFiles(f));
      return { items: files, attachments: files, restore, remove: () => {}, busy: false, failed: false };
    },
  };
});
vi.mock("../src/lib/request-id", () => ({ newRequestId: () => "r" }));
vi.mock("../src/lib/haptics", () => ({ haptics: { success() {}, light() {}, selection() {} } }));
vi.mock("../src/lib/when", () => ({ formatLater: () => "", laterChoices: () => [] }));
vi.mock("../src/lib/format", () => ({ formatFull: () => "" }));
vi.mock("../src/model/send", () => ({ useSendLater: () => (_: unknown, run: () => void, undo: () => void) => void ((at.run = run), (at.undo = undo)) }));
vi.mock("../src/model/scheduled-forwards", () => ({ rememberScheduledForward: vi.fn() }));
vi.mock("../src/model/undo", () => ({ notify: at.notify }));
vi.mock("../src/prefs", () => ({ deviceTimeZone: () => "UTC", useUndoSendDelay: () => 5 }));
vi.mock("../src/presence", () => ({ usePresence: () => {} }));
vi.mock("../src/theme", () => {
  const any: object = new Proxy({}, { get: (_, k) => (typeof k === "string" ? 1 : undefined) });
  return { corner: () => ({}), disabledTint: "", hairline: 1, inputAccent: () => ({}), radius: any, screenEdge: 1, spacing: any, type: any, useColors: () => any };
});

const { ComposeScreen } = await import("../src/screens/ComposeScreen");
const { keepUndoneCompose, takeUndoneCompose } = await import("../src/model/undone-compose");

const colleagues = { file: "f-cia", filename: "cia.txt", contentType: "text/plain" };
const edited = (o: Partial<UndoneCompose> = {}): UndoneCompose => ({
  replaceEmailId: "e1", replaceAt: Date.now() + 3_600_000, mailbox: "support", to: ["ana@user.test"], cc: [], bcc: [], subject: "Oi", text: "Corrigido", attachments: [], ...o,
});
const open = (c: UndoneCompose) => {
  at.params = { mailbox: "support", restore: keepUndoneCompose(c) };
  render(<ComposeScreen />);
};
const tapSend = () => act(async () => void (at.send && at.send()));
const delayEnds = () => act(async () => void at.run?.());
/** What the composer that came back opens with. */
const back = () => {
  expect(at.push).toHaveBeenCalledTimes(1);
  return takeUndoneCompose(at.push.mock.calls[0]![0].params.restore);
};
const refusal = (message: string, code = "ValidationError") => Object.assign(new Error(message), { code });

beforeEach(() => {
  at.connected = true;
  at.send = at.run = at.undo = undefined;
  at.compose.mockReset().mockResolvedValue({ emailId: "e2" });
  for (const f of [at.push, at.notify, at.saveDraft]) f.mockClear();
});
afterEach(cleanup);

describe("Enviar on an edited scheduled message", () => {
  it("goes once, replacing the original, however many times it is tapped", async () => {
    open(edited());
    await tapSend();
    const first = at.run;
    at.run = undefined;
    await tapSend();
    expect(at.run).toBeUndefined();
    await act(async () => first!());
    expect(at.compose).toHaveBeenCalledTimes(1);
    expect(at.compose.mock.calls[0]![0]).toMatchObject({ replaceEmailId: "e1", text: "Corrigido" });
    expect(at.push).not.toHaveBeenCalled();
    expect(at.saveDraft).not.toHaveBeenCalled();
  });

  it("Desfazer: comes back still replacing the original", async () => {
    open(edited());
    await tapSend();
    await act(async () => at.undo!());
    expect(back()).toMatchObject({ replaceEmailId: "e1", text: "Corrigido" });
    expect(at.compose).not.toHaveBeenCalled();
  });

  it("offline when the delay ends: nothing is queued, and it comes back still replacing the original", async () => {
    open(edited());
    await tapSend();
    at.connected = false;
    await delayEnds();
    expect(at.compose).not.toHaveBeenCalled();
    expect(at.notify).toHaveBeenCalledWith("compose.replaceOffline");
    expect(back()).toMatchObject({ replaceEmailId: "e1", text: "Corrigido" });
  });

  it("the original is gone: comes back as a message of its own, saved as a draft, that can be sent", async () => {
    open(edited({ attachments: [colleagues] }));
    at.compose.mockRejectedValueOnce(refusal("scheduled send is no longer pending"));
    await tapSend();
    await delayEnds();
    expect(at.notify).toHaveBeenCalledWith("compose.replaceGoneFiles");
    const c = back()!;
    expect(c).toMatchObject({ apart: true, text: "Corrigido", attachments: [] });
    expect(c.replaceEmailId).toBeUndefined();

    cleanup();
    vi.useFakeTimers();
    try {
      open(c);
      await act(() => vi.advanceTimersByTimeAsync(1000));
    } finally {
      vi.useRealTimers();
    }
    expect(at.saveDraft).toHaveBeenCalledTimes(1);
    expect(at.saveDraft.mock.calls[0]![0]).toMatchObject({ kind: "compose", text: "Corrigido" });
    await tapSend();
    await delayEnds();
    expect(at.compose.mock.lastCall![0]).toMatchObject({ text: "Corrigido", draftId: "d1" });
    expect(at.compose.mock.lastCall![0]).not.toHaveProperty("replaceEmailId");
  });

  it("the original is gone with the composer open (sent at once): the next try goes as a new message", async () => {
    open(edited({ replaceAt: Date.now() + 1000 }));
    at.compose.mockRejectedValueOnce(refusal("scheduled send is no longer pending"));
    await tapSend();
    expect(at.notify).toHaveBeenCalledWith("compose.replaceGone");
    await tapSend();
    await delayEnds();
    expect(at.compose).toHaveBeenCalledTimes(2);
    expect(at.compose.mock.lastCall![0]).not.toHaveProperty("replaceEmailId");
  });

  it("another refusal: comes back still replacing the original", async () => {
    open(edited({ attachments: [colleagues] }));
    at.compose.mockRejectedValueOnce(refusal("too many"));
    await tapSend();
    await delayEnds();
    expect(at.notify).toHaveBeenCalledWith("compose.sendFailed");
    expect(back()).toMatchObject({ replaceEmailId: "e1", attachments: [colleagues] });
  });

  it.each(["discarded", "identity_changed"])("signed out (%s): nothing comes back", async (code) => {
    open(edited());
    at.compose.mockRejectedValueOnce(refusal("dropped", code));
    await tapSend();
    await delayEnds();
    expect(at.push).not.toHaveBeenCalled();
    expect(at.notify).not.toHaveBeenCalled();
  });
});

it("replaceFailure reads the server's words and the client's codes", () => {
  expect(replaceFailure(refusal("scheduled send is no longer pending"))).toBe("gone");
  expect(replaceFailure(refusal("x", "discarded"))).toBe("dropped");
  expect(replaceFailure(undefined)).toBe("failed");
});
