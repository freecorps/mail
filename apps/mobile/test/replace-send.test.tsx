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
  replace: vi.fn(),
  back: vi.fn(),
  notify: vi.fn(),
  alert: vi.fn(),
  compose: vi.fn(),
  reply: vi.fn(),
  forward: vi.fn(),
  note: vi.fn(),
  deleteDraft: vi.fn(),
  other: vi.fn(async () => ({})),
  removed: vi.fn(),
  drafts: [] as unknown[] | undefined,
  saveDraft: vi.fn(async (_: Record<string, unknown>) => ({ id: "d1" })),
  send: undefined as (() => void) | false | undefined,
  /** Types the body. */
  type: undefined as ((v: string) => void) | undefined,
  /** Closing with something written. */
  closing: undefined as (() => void) | undefined,
  /** A time of "Enviar mais tarde". */
  later: undefined as (() => void) | undefined,
  /** The delay ran out / "Desfazer". */
  run: undefined as (() => void) | undefined,
  undo: undefined as (() => void) | undefined,
}));

const nothing = () => null;
const inside = ({ children }: { children?: unknown }) => children;
vi.mock("react-native", () => ({ ActionSheetIOS: {}, Alert: { alert: at.alert }, StyleSheet: { create: (x: unknown) => x, hairlineWidth: 1 }, TextInput: (p: { multiline?: boolean; onChangeText: (v: string) => void }) => (p.multiline && (at.type = p.onChangeText), null), View: inside }));
vi.mock("react-native-keyboard-controller", () => ({ KeyboardAwareScrollView: inside, KeyboardStickyView: inside }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
type Item = { key: string; submenu?: Item[]; onPress(): void };
vi.mock("../src/components/native", () => ({ IconButton: nothing, MenuButton: (p: { items: Item[] }) => ((at.later = p.items.find((i) => i.key === "later")?.submenu?.[0]?.onPress), null) }));
vi.mock("@expo/ui", () => ({ Switch: nothing }));
vi.mock("expo-router", () => {
  const MenuAction = (p: { children: string; onPress: () => void }) => (p.children !== "when.pick" && (at.later = p.onPress), null);
  const Toolbar = Object.assign((p: object) => inside(p), { Button: nothing, Menu: inside, MenuAction, Spacer: nothing, View: nothing, Label: nothing, Icon: nothing });
  return {
    router: { push: at.push, replace: at.replace, back: at.back },
    Stack: Object.assign(nothing, { Screen: nothing, Title: nothing, Toolbar }),
    useIsFocused: () => true,
    useLocalSearchParams: () => at.params,
    usePreventRemove: (_: boolean, closing: () => void) => void (at.closing = closing),
  };
});
vi.mock("../src/api", () => ({ api: { inbox: new Proxy({}, { get: (_, name) => name }) } }));
const thread = { thread: { _id: "t1", mailbox: "support", subject: "Oi", contact: "ana@user.test" }, messages: [{ _id: "m1", mailbox: "support", subject: "Oi", direction: "inbound", from: { email: "ana@user.test" }, to: [], cc: [], text: "Oi", at: 1, attachments: [{ file: "f-ana", filename: "ana.pdf", contentType: "application/pdf" }] }] };
vi.mock("@freecorps/ember-react-native", () => ({
  useConnectionState: () => ({ connected: at.connected }),
  useQuerySnapshot: (name: string, args: unknown) => {
    const values: Record<string, unknown> = { mailboxes: [{ name: "support", address: "support@acme.test" }], drafts: at.drafts, me: { member: true, userId: "bia", name: "Bia" }, thread };
    const value = args === "skip" ? undefined : values[name];
    return { status: value ? "success" : "loading", value };
  },
  useMutation: (name: string) => ({ compose: at.compose, reply: at.reply, forward: at.forward, saveDraft: at.saveDraft, note: at.note, deleteDraft: at.deleteDraft })[name] ?? at.other,
}));
vi.mock("../src/ember", () => ({ emberClient: { connectionState: () => ({ connected: at.connected }) } }));
vi.mock("../src/components/EmailHtmlView", () => ({ EmailHtmlView: nothing }));
vi.mock("../src/components/native/brand-host", () => ({ BrandHost: nothing }));
vi.mock("../src/components/icons", () => ({ Icons: {}, useMaterialSource: () => 1, useToolbarIcon: () => 1 }));
vi.mock("../src/components/token-field", () => ({ TokenField: nothing }));
vi.mock("../src/components/AttachmentMenu", () => ({ AttachmentMenu: nothing }));
vi.mock("../src/components/Uploads", () => ({ UploadStrip: nothing }));
vi.mock("../src/components/ui", () => ({ EmptyState: nothing, IconButton: nothing, Loading: nothing, MenuButton: nothing, Separator: nothing, ThemedText: nothing }));
vi.mock("../src/i18n", () => ({ useI18n: () => ({ t: (k: string) => k, locale: "pt-BR", clock24: true }) }));
vi.mock("../src/keys", () => ({ useShortcuts: (k: { send?: () => void }) => void ("send" in k && (at.send = k.send)) }));
vi.mock("../src/lib/uploads", async () => {
  const { useState } = await import("react");
  return {
    useUploadOne: nothing,
    useUploads: () => {
      const [files, setFiles] = useState<unknown[]>([]);
      const [restore] = useState(() => (f: unknown[]) => setFiles(f));
      return { items: files.map((f) => ({ ...(f as object), id: (f as { file: string }).file })), attachments: files, restore, clear: () => {}, remove: at.removed, busy: false, failed: false };
    },
  };
});
vi.mock("../src/lib/request-id", () => ({ newRequestId: () => "r" }));
vi.mock("../src/lib/haptics", () => ({ haptics: { success() {}, light() {}, selection() {} } }));
vi.mock("../src/lib/when", () => ({ formatLater: () => "", laterChoices: () => [{ key: "tomorrow", label: "Amanhã", detail: "8:00", at: Date.now() + 3_600_000 }] }));
vi.mock("../src/lib/format", () => ({ formatFull: () => "", clockOf: () => "" }));
vi.mock("../src/model/send", () => ({ useSendLater: () => (_: unknown, run: () => void, undo: () => void) => void ((at.run = run), (at.undo = undo)) }));
vi.mock("../src/model/scheduled-forwards", () => ({ rememberScheduledForward: vi.fn() }));
vi.mock("../src/model/undo", () => ({ notify: at.notify }));
vi.mock("../src/prefs", () => ({ deviceTimeZone: () => "UTC", useUndoSendDelay: () => 5 }));
vi.mock("../src/presence", () => ({ usePresence: () => {} }));
vi.mock("../src/theme", () => {
  const any: object = new Proxy({}, { get: (_, k) => (typeof k === "string" ? 1 : undefined) });
  return { corner: () => ({}), disabledTint: () => undefined, hairline: 1, inputAccent: () => ({}), radius: any, screenEdge: 1, spacing: any, type: any, useColors: () => any };
});

const { ComposeScreen } = await import("../src/screens/ComposeScreen");
const { QuickReply } = await import("../src/components/quick-reply");
const { keepUndoneCompose, takeUndoneCompose } = await import("../src/model/undone-compose");

const colleagues = { file: "f-cia", filename: "cia.txt", contentType: "text/plain" };
const edited = (o: Partial<UndoneCompose> = {}): UndoneCompose => ({
  replaceEmailId: "e1", replaceAt: Date.now() + 3_600_000, mailbox: "support", to: ["ana@user.test"], cc: [], bcc: [], subject: "Oi", text: "Corrigido", attachments: [], ...o,
});
const open = (c: UndoneCompose, params?: Record<string, string>) => {
  at.params = { ...(params ? params : c.threadId ? { threadId: c.threadId } : { mailbox: "support" }), restore: keepUndoneCompose(c) };
  return render(<ComposeScreen />);
};
const tapSend = () => act(async () => void (at.send && at.send()));
const delayEnds = () => act(async () => void at.run?.());
/** What the composer that came back opens with. */
const back = () => {
  expect(at.push).toHaveBeenCalledTimes(1);
  const c = takeUndoneCompose(at.push.mock.calls[0]![0].params.restore);
  at.push.mockClear();
  return c;
};
const autosaved = async (run: () => void) => {
  vi.useFakeTimers();
  try {
    run();
    // Effects run when an act ends: what the first one leads to is saved in the second.
    await act(() => vi.advanceTimersByTimeAsync(1000));
    await act(() => vi.advanceTimersByTimeAsync(1000));
  } finally {
    vi.useRealTimers();
  }
};
const refusal = (message: string, code = "ValidationError") => Object.assign(new Error(message), { code });

beforeEach(() => {
  at.connected = true;
  at.saveDraft.mockReset().mockResolvedValue({ id: "d1" });
  at.send = at.run = at.undo = at.later = undefined;
  at.drafts = [];
  at.compose.mockReset().mockResolvedValue({ emailId: "e2" });
  at.reply.mockReset().mockResolvedValue({ emailId: "e2" });
  at.note.mockReset().mockResolvedValue({});
  at.deleteDraft.mockReset().mockResolvedValue(true);
  for (const f of [at.removed, at.push, at.replace, at.back, at.notify, at.alert, at.saveDraft]) f.mockClear();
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
    expect(at.alert).toHaveBeenCalledWith("compose.notSent", "compose.replaceOffline");
    expect(back()).toMatchObject({ replaceEmailId: "e1", text: "Corrigido" });
  });

  it("the original is gone: comes back as a message of its own, saved as a draft, that can be sent", async () => {
    open(edited({ attachments: [colleagues] }));
    at.compose.mockRejectedValueOnce(refusal("scheduled send is no longer pending"));
    await tapSend();
    await delayEnds();
    expect(at.alert).toHaveBeenCalledWith("compose.notSent", "compose.replaceGoneFiles");
    const c = back()!;
    expect(c).toMatchObject({ apart: true, text: "Corrigido", attachments: [] });
    expect(c.replaceEmailId).toBeUndefined();

    cleanup();
    await autosaved(() => open(c));
    expect(at.saveDraft).toHaveBeenCalledTimes(1);
    expect(at.saveDraft.mock.calls[0]![0]).toMatchObject({ kind: "compose", text: "Corrigido" });
    await tapSend();
    await delayEnds();
    expect(at.compose.mock.lastCall![0]).toMatchObject({ text: "Corrigido", draftId: "d1" });
    expect(at.compose.mock.lastCall![0]).not.toHaveProperty("replaceEmailId");
  });

  it("the original is gone with the composer open (sent at once): the next try goes as a new message", async () => {
    at.compose.mockRejectedValueOnce(refusal("scheduled send is no longer pending"));
    await autosaved(() => {
      open(edited({ replaceAt: Date.now() + 1000, attachments: [colleagues] }));
      act(() => void (at.send && at.send()));
    });
    expect(at.alert).toHaveBeenCalledWith("compose.notSent", "compose.replaceGoneFiles");
    expect(at.removed.mock.calls).toEqual([[colleagues.file]]);
    expect(at.saveDraft).toHaveBeenCalledTimes(1);
    await tapSend();
    await delayEnds();
    expect(at.compose).toHaveBeenCalledTimes(2);
    expect(at.compose.mock.lastCall![0]).not.toHaveProperty("replaceEmailId");
  });

  it("the original is gone: a file added while editing stays, also after coming back once", async () => {
    const mine = { file: "f-bia", filename: "bia.txt", contentType: "text/plain" };
    open(edited({ attachments: [colleagues, mine], replaceFiles: [colleagues.file] }));
    await tapSend();
    await act(async () => at.undo!());
    const c = back()!;
    expect(c).toMatchObject({ replaceEmailId: "e1", attachments: [colleagues, mine] });
    cleanup();
    open(c);
    at.compose.mockRejectedValueOnce(refusal("scheduled send is no longer pending"));
    await tapSend();
    await delayEnds();
    expect(back()).toMatchObject({ apart: true, attachments: [mine] });
  });

  it("a reply whose original is gone never takes the thread's own draft, and is not lost if refused again", async () => {
    at.drafts = [{ _id: "d0", kind: "reply", text: "Outro rascunho", to: [], cc: [], bcc: [], attachments: [] }];
    open(edited({ threadId: "t1", to: [] }));
    at.reply.mockRejectedValueOnce(refusal("scheduled send is no longer pending"));
    await tapSend();
    await delayEnds();
    const c = back()!;
    expect(c).toMatchObject({ apart: true, threadId: "t1", text: "Corrigido" });
    cleanup();
    await autosaved(() => open(c));
    expect(at.saveDraft).not.toHaveBeenCalled();
    at.reply.mockRejectedValueOnce(refusal("too many"));
    await tapSend();
    await delayEnds();
    expect(at.reply.mock.lastCall![0]).toMatchObject({ threadId: "t1", text: "Corrigido" });
    expect(at.reply.mock.lastCall![0]).not.toHaveProperty("draftId");
    expect(at.alert).toHaveBeenCalledWith("compose.notSent", "compose.sendFailed");
    expect(back()).toMatchObject({ apart: true, text: "Corrigido" });
  });

  it("with no draft behind it, nothing is queued offline: the composer stays open", async () => {
    at.drafts = [{ _id: "d0", kind: "reply", text: "Outro rascunho", to: [], cc: [], bcc: [], attachments: [] }];
    at.connected = false;
    open(edited({ replaceEmailId: undefined, apart: true, threadId: "t1", to: [] }));
    await tapSend();
    expect(at.run).toBeUndefined();
    expect(at.reply).not.toHaveBeenCalled();
    expect(at.alert).toHaveBeenCalledWith("compose.notSent", "common.offline");
  });

  it.each([true, false])("the conversation was deleted (replacing: %s): the text comes back as a new message to the contact", async (replacing) => {
    open(edited({ ...(replacing ? {} : { replaceEmailId: undefined }), threadId: "t1", to: [], attachments: [] }));
    at.reply.mockRejectedValueOnce(refusal("thread not found", "Error"));
    await tapSend();
    await delayEnds();
    expect(at.alert).toHaveBeenCalledWith("compose.notSent", "compose.threadGone");
    const c = back()!;
    expect(c).toMatchObject({ apart: true, mailbox: "support", to: ["ana@user.test"], text: "Corrigido" });
    expect(c).not.toHaveProperty("threadId");
    expect(c).not.toHaveProperty("replaceEmailId");
  });

  it("a reply whose conversation was deleted: the files it was scheduled with are asked for again, the ones added stay", async () => {
    const mine = { file: "f-bia", filename: "bia.txt", contentType: "text/plain" };
    open(edited({ threadId: "t1", to: [], attachments: [colleagues, mine], replaceFiles: [colleagues.file] }));
    at.reply.mockRejectedValueOnce(refusal("thread not found", "Error"));
    await tapSend();
    await delayEnds();
    expect(at.alert).toHaveBeenCalledWith("compose.notSent", "compose.threadGoneFiles");
    expect(back()).toMatchObject({ apart: true, attachments: [mine] });
  });

  it("a forward whose conversation was deleted still replaces the scheduled one, which is in a conversation of its own", async () => {
    open(edited({ attachments: [colleagues] }), { forwardThread: "t1", forwardMessage: "m1" });
    at.forward.mockRejectedValueOnce(refusal("thread not found", "Error"));
    await tapSend();
    await delayEnds();
    expect(at.forward.mock.lastCall![0]).toMatchObject({ replaceEmailId: "e1" });
    // The deleted message's files go along, once each: the scheduled one, still pending, carries them too.
    expect(at.alert).toHaveBeenCalledWith("compose.notSent", "compose.threadGone");
    const files = [{ file: "f-ana", filename: "ana.pdf", contentType: "application/pdf" }, colleagues];
    const c = back()!;
    expect(c).toMatchObject({ replaceEmailId: "e1", to: ["ana@user.test"], attachments: files, replaceFiles: [colleagues.file, "f-ana"] });
    cleanup();
    open(c);
    // Stopped once more: nothing it carries is lost on the way.
    at.compose.mockRejectedValueOnce(refusal("too many"));
    await tapSend();
    await delayEnds();
    const again = back()!;
    expect(again).toMatchObject({ replaceEmailId: "e1", to: ["ana@user.test"], attachments: files, replaceFiles: [colleagues.file, "f-ana"] });
    cleanup();
    open(again);
    await tapSend();
    await delayEnds();
    expect(at.compose.mock.lastCall![0]).toMatchObject({ replaceEmailId: "e1", text: "Corrigido", attachments: files });
  });

  it("a reply whose original is gone is saved as the thread's draft when it has none, once that is known", async () => {
    at.drafts = undefined;
    const view = open(edited({ replaceEmailId: undefined, apart: true, threadId: "t1", to: [] }));
    at.drafts = [];
    await autosaved(() => view.rerender(<ComposeScreen />));
    expect(at.saveDraft.mock.calls).toMatchObject([[{ kind: "reply", threadId: "t1", text: "Corrigido" }]]);
  });

  it("another refusal: comes back still replacing the original", async () => {
    open(edited({ attachments: [colleagues] }));
    at.compose.mockRejectedValueOnce(refusal("too many"));
    await tapSend();
    await delayEnds();
    expect(at.alert).toHaveBeenCalledWith("compose.notSent", "compose.sendFailed");
    expect(back()).toMatchObject({ replaceEmailId: "e1", attachments: [colleagues] });
  });

  it.each(["discarded", "identity_changed"])("signed out (%s): nothing comes back", async (code) => {
    open(edited());
    at.compose.mockRejectedValueOnce(refusal("dropped", code));
    await tapSend();
    await delayEnds();
    expect(at.push).not.toHaveBeenCalled();
    expect(at.alert).not.toHaveBeenCalled();
  });
});

// The lists on the device follow a send or a delete at once: the draft leaves them while the sheet still has to close.
describe("a draft opened and not typed in", () => {
  const draft = (kind: string) => ({ _id: "d1", kind, text: "Até amanhã", to: [], cc: [], bcc: [], attachments: [], updatedAt: 1 });
  const opened = (kind: string, call: typeof at.reply, params: Record<string, string> = {}) => {
    at.drafts = [draft(kind)];
    at.params = { threadId: "t1", ...params };
    const view = render(<ComposeScreen />);
    const answer = call.getMockImplementation()!;
    call.mockImplementation((...a: unknown[]) => {
      at.drafts = [];
      view.rerender(<ComposeScreen />);
      return answer(...a);
    });
  };

  it("Descartar closes it", async () => {
    opened("reply", at.deleteDraft);
    act(() => at.closing!());
    const discard = (at.alert.mock.lastCall![2] as Array<{ text: string; onPress(): void }>).find((b) => b.text === "compose.discard")!;
    await act(async () => discard.onPress());
    expect(at.deleteDraft).toHaveBeenCalledWith({ id: "d1" });
    expect(at.back).toHaveBeenCalledTimes(1);
  });

  it("scheduling it closes it", async () => {
    opened("reply", at.reply);
    await act(async () => at.later!());
    expect(at.reply.mock.lastCall![0]).toMatchObject({ text: "Até amanhã", draftId: "d1" });
    expect(at.back).toHaveBeenCalledTimes(1);
  });

  it("scheduled in a conversation deleted meanwhile: the new message takes its place", async () => {
    at.reply.mockImplementation(async () => Promise.reject(refusal("thread not found", "Error")));
    opened("reply", at.reply);
    await act(async () => at.later!());
    expect(at.replace).toHaveBeenCalledTimes(1);
    expect(takeUndoneCompose(at.replace.mock.calls[0]![0].params.restore)).toMatchObject({ apart: true, text: "Até amanhã" });
  });

  it("a note goes once and closes", async () => {
    opened("note", at.note, { mode: "note" });
    await tapSend();
    await tapSend();
    expect(at.note).toHaveBeenCalledTimes(1);
    expect(at.back).toHaveBeenCalledTimes(1);
  });
});

describe("the conversation was deleted before a scheduled reply got there", () => {
  const mine = { file: "f-bia", filename: "bia.txt", contentType: "text/plain" };
  const written = { _id: "d1", kind: "reply", text: "Até amanhã", to: [], cc: ["rui@user.test"], bcc: [], attachments: [mine], updatedAt: 1 };
  const asNew = { apart: true, mailbox: "support", to: ["ana@user.test"], cc: ["rui@user.test"], text: "Até amanhã", attachments: [mine] };
  const bar = () => {
    const onClose = vi.fn();
    render(<QuickReply thread={thread.thread as never} messages={thread.messages as never} others={[]} notes={false} focus={false} onClose={onClose} onExpand={() => {}} onUndone={() => {}} />);
    return onClose;
  };
  /** Queued offline: the server answers once the connection is back. */
  const queued = () => {
    at.connected = false;
    let refuse!: (e: unknown) => void;
    at.reply.mockReturnValueOnce(new Promise((_, no) => (refuse = no)));
    return () => act(async () => refuse(refusal("thread not found", "Error")));
  };

  it("queued offline from the composer: the text comes back as a new message", async () => {
    at.drafts = [written];
    at.params = { threadId: "t1" };
    const reconnects = queued();
    render(<ComposeScreen />);
    await act(async () => at.later!());
    expect(at.reply.mock.lastCall![0]).toMatchObject({ threadId: "t1", sendAt: expect.any(Number) });
    expect(at.push).not.toHaveBeenCalled();
    await reconnects();
    expect(at.alert).toHaveBeenCalledWith("compose.notSent", "compose.threadGone");
    const c = back()!;
    expect(c).toMatchObject(asNew);
    expect(c).not.toHaveProperty("threadId");
  });

  it("with the composer still open: the new message takes its place", async () => {
    at.drafts = [written];
    at.params = { threadId: "t1" };
    at.reply.mockRejectedValueOnce(refusal("thread not found", "Error"));
    render(<ComposeScreen />);
    await act(async () => at.later!());
    expect(at.push).not.toHaveBeenCalled();
    expect(at.replace).toHaveBeenCalledTimes(1);
    expect(takeUndoneCompose(at.replace.mock.calls[0]![0].params.restore)).toMatchObject(asNew);
  });

  it("queued offline from the quick reply bar", async () => {
    at.drafts = [written];
    const reconnects = queued();
    const onClose = bar();
    await act(async () => at.later!());
    expect(onClose).toHaveBeenCalledTimes(1);
    await reconnects();
    expect(at.alert).toHaveBeenCalledWith("compose.notSent", "compose.threadGone");
    expect(back()).toMatchObject(asNew);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("sent or scheduled from the quick reply bar, online", async () => {
    at.drafts = [written];
    at.reply.mockRejectedValue(refusal("thread not found", "Error"));
    const onClose = bar();
    await act(async () => at.later!());
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(back()).toMatchObject(asNew);
    cleanup();
    bar();
    await tapSend();
    await delayEnds();
    expect(back()).toMatchObject(asNew);
  });

  it.each(["the bar", "the composer"])("another refusal of a message sent from %s: it comes back, and can go again", async (from) => {
    at.drafts = [written];
    at.params = { threadId: "t1" };
    at.reply.mockRejectedValueOnce(refusal("too many"));
    if (from === "the bar") bar();
    else render(<ComposeScreen />);
    await tapSend();
    await delayEnds();
    expect(at.alert).toHaveBeenCalledWith("compose.notSent", "compose.sendFailed");
    expect(at.push).toHaveBeenCalledTimes(1);
    at.params = at.push.mock.calls[0]![0].params;
    expect(at.params).toMatchObject({ threadId: "t1" });
    cleanup();
    render(<ComposeScreen />);
    await tapSend();
    await delayEnds();
    // The same draft goes with it, so no copy stays behind.
    expect(at.reply).toHaveBeenCalledTimes(2);
    expect(at.reply.mock.lastCall![0]).toMatchObject({ draftId: "d1" });
    expect(at.reply.mock.lastCall![0]).toMatchObject({ threadId: "t1", text: "Até amanhã", cc: ["rui@user.test"], attachments: [mine] });
  });

  /** Sent from the composer and refused: the composer that comes back, over these drafts. */
  const refused = async (first: unknown, now: unknown[], error = refusal("too many"), from = "the composer") => {
    at.drafts = [first];
    at.reply.mockRejectedValueOnce(error);
    at.forward.mockReset().mockResolvedValue({ emailId: "e2" }).mockRejectedValueOnce(error);
    if (from === "the bar") bar();
    else render(<ComposeScreen />);
    await tapSend();
    await delayEnds();
    at.params = at.push.mock.calls[0]![0].params;
    at.drafts = now;
    cleanup();
    await autosaved(() => render(<ComposeScreen />));
  };

  it("refused with its draft gone (first saved offline, it went away with the send): saved again as it opens", async () => {
    at.params = { threadId: "t1" };
    await refused(written, []);
    expect(at.saveDraft).toHaveBeenCalledTimes(1);
    expect(at.saveDraft.mock.calls[0]![0]).toMatchObject({ kind: "reply", threadId: "t1", text: "Até amanhã", cc: ["rui@user.test"], attachments: [mine] });
  });

  it.each(["the bar", "the composer"])("refused, sent from %s, with another reply started since: that draft is neither written over nor sent", async (from) => {
    at.params = { threadId: "t1" };
    await refused(written, [{ ...written, text: "Outra resposta" }], undefined, from);
    expect(at.saveDraft).not.toHaveBeenCalled();
    await tapSend();
    await delayEnds();
    expect(at.reply).toHaveBeenCalledTimes(2);
    expect(at.reply.mock.lastCall![0]).toMatchObject({ text: "Até amanhã" });
    expect(at.reply.mock.lastCall![0]).not.toHaveProperty("draftId");
  });

  it("a refused forward never becomes the one started since", async () => {
    at.params = { forwardThread: "t1", forwardMessage: "m1" };
    const draft = { ...written, kind: "forward", messageId: "m1", to: ["leo@user.test"], subject: "Fwd: Oi" };
    await refused(draft, [{ ...draft, messageId: "m2", to: ["eva@user.test"], text: "Outro" }]);
    expect(at.saveDraft).not.toHaveBeenCalled();
    await tapSend();
    await delayEnds();
    expect(at.forward).toHaveBeenCalledTimes(2);
    expect(at.forward.mock.lastCall![0]).toMatchObject({ messageId: "m1", to: ["leo@user.test"], text: "Até amanhã" });
    expect(at.forward.mock.lastCall![0]).not.toHaveProperty("draftId");
  });

  it("its own draft, changed elsewhere since: it goes on with it, decided once", async () => {
    at.params = { threadId: "t1" };
    await refused(written, [written]);
    at.saveDraft.mockClear();
    cleanup();
    at.params = { threadId: "t1", restore: keepUndoneCompose({ ...asNew, apart: false, refused: true, threadId: "t1", bcc: [], subject: "" }) };
    const view = render(<ComposeScreen />);
    at.drafts = [{ ...written, text: "De outro aparelho" }];
    view.rerender(<ComposeScreen />);
    await tapSend();
    await delayEnds();
    expect(at.reply.mock.lastCall![0]).toMatchObject({ draftId: "d1", text: "Até amanhã" });
  });

  it.each(["the bar", "the composer"])("queued offline from %s, refused for another reason: it comes back whole, over its own draft", async (from) => {
    at.drafts = [written];
    at.params = { threadId: "t1" };
    at.connected = false;
    let refuse!: (e: unknown) => void;
    at.reply.mockReturnValueOnce(new Promise((_, no) => (refuse = no)));
    // The draft's first save has no answer either: what is typed next goes behind it.
    at.saveDraft.mockReturnValue(new Promise(() => {}));
    at.drafts = [];
    await autosaved(() => {
      if (from === "the bar") bar();
      else render(<ComposeScreen />);
      act(() => at.type!("Até"));
    });
    expect(at.saveDraft.mock.lastCall![0]).toMatchObject({ text: "Até" });
    act(() => at.type!("Até amanhã"));
    await act(async () => at.later!());
    expect(at.saveDraft.mock.lastCall![0]).toMatchObject({ text: "Até amanhã" });
    expect(at.reply.mock.lastCall![0]).toMatchObject({ text: "Até amanhã" });
    await act(async () => refuse(refusal("too many")));
    expect(at.alert).toHaveBeenCalledWith("compose.notSent", "compose.scheduleFailed");
    at.saveDraft.mockReset().mockResolvedValue({ id: "d1" });
    at.params = at.push.mock.calls[0]![0].params;
    at.drafts = [{ ...written, cc: [], attachments: [] }];
    cleanup();
    await autosaved(() => render(<ComposeScreen />));
    expect(at.saveDraft.mock.calls).toMatchObject([[{ id: "d1", text: "Até amanhã" }]]);
    await tapSend();
    await delayEnds();
    expect(at.reply.mock.lastCall![0]).toMatchObject({ text: "Até amanhã", draftId: "d1" });
  });

  it.each(["the bar", "the composer"])("typed in %s while it was being scheduled: that comes along to the new message", async (from) => {
    at.drafts = [written];
    at.params = { threadId: "t1" };
    const answers = queued();
    at.connected = true;
    if (from === "the bar") bar();
    else render(<ComposeScreen />);
    await act(async () => at.later!());
    act(() => at.type!("Até amanhã, Ana"));
    await answers();
    const [to] = (from === "the bar" ? at.push : at.replace).mock.calls[0]!;
    expect(takeUndoneCompose(to.params.restore)).toMatchObject({ ...asNew, text: "Até amanhã, Ana" });
  });

  it("back after a restart, its conversation deleted: it can be sent and is saved, even with no mailbox known", async () => {
    const { returnedSend } = await import("../src/model/returned");
    const r = returnedSend("inbox:reply", { threadId: "t1", text: "Até amanhã" }, refusal("thread not found"))!;
    at.params = { ...r.params, restore: keepUndoneCompose({ ...r.compose, to: ["ana@user.test"] }) };
    await autosaved(() => render(<ComposeScreen />));
    expect(at.saveDraft.mock.calls).toMatchObject([[{ kind: "compose", mailbox: "support", text: "Até amanhã" }]]);
    await tapSend();
    await delayEnds();
    expect(at.compose.mock.lastCall![0]).toMatchObject({ mailbox: "support", to: ["ana@user.test"], text: "Até amanhã" });
  });

  it.each(["forward", "compose"] as const)("a %s refused, whose own draft holds an older text: what was sent wins", async (kind) => {
    const older = { ...written, kind, ...(kind === "forward" ? { messageId: "m1" } : {}), to: [], subject: "Oi", text: "Até", updatedAt: 1 };
    at.drafts = [older];
    at.params = {
      ...(kind === "forward" ? { forwardThread: "t1", forwardMessage: "m1" } : { mailbox: "support" }),
      restore: keepUndoneCompose({ refused: true, was: { kind, to: [], cc: written.cc, subject: "Oi", text: "Até", attachments: [mine] }, mailbox: "support", to: ["leo@user.test"], cc: [], subject: "Oi", text: "Até amanhã", attachments: [mine] }),
    };
    at.forward.mockReset().mockResolvedValue({ emailId: "e2" });
    render(<ComposeScreen />);
    await tapSend();
    await delayEnds();
    expect((kind === "forward" ? at.forward : at.compose).mock.lastCall![0]).toMatchObject({ to: ["leo@user.test"], text: "Até amanhã", draftId: "d1" });
  });

  it("no answer: it may have gone out, and the notice says so", async () => {
    at.params = { threadId: "t1" };
    await refused(written, [written], Object.assign(refusal("signed out"), { outcome: "unknown" }));
    expect(at.alert).toHaveBeenCalledWith("compose.unsure", "compose.unsureBody");
  });

  it("discarded while it was being scheduled: refused, it stays discarded", async () => {
    at.drafts = [written];
    at.params = { threadId: "t1" };
    const answers = queued();
    at.connected = true;
    render(<ComposeScreen />);
    await act(async () => at.later!());
    act(() => at.closing!());
    const discard = (at.alert.mock.lastCall![2] as Array<{ text: string; onPress(): void }>).find((b) => b.text === "compose.discard")!;
    await act(async () => discard.onPress());
    at.alert.mockClear();
    await answers();
    expect(at.alert).not.toHaveBeenCalled();
    expect(at.push).not.toHaveBeenCalled();
    expect(at.replace).not.toHaveBeenCalled();
  });

  it("another refusal of a new message: it comes back over its draft", async () => {
    at.params = { mailbox: "support", restore: keepUndoneCompose(edited({ replaceEmailId: undefined, apart: true })) };
    await autosaved(() => render(<ComposeScreen />));
    at.compose.mockRejectedValueOnce(refusal("too many"));
    await tapSend();
    await delayEnds();
    expect(at.push.mock.calls[0]![0].params).toMatchObject({ mailbox: "support", draftId: "d1" });
    expect(back()).toMatchObject({ to: ["ana@user.test"], text: "Corrigido" });
  });

  it.each(["the bar", "the composer"])("signed out: nothing sent from %s comes back", async (from) => {
    at.drafts = [written];
    at.params = { threadId: "t1" };
    at.reply.mockRejectedValueOnce(refusal("dropped", "discarded"));
    if (from === "the bar") bar();
    else render(<ComposeScreen />);
    await tapSend();
    await delayEnds();
    expect(at.push).not.toHaveBeenCalled();
    expect(at.alert).not.toHaveBeenCalled();
  });

  it("another refusal of a schedule: the bar stays open with the text", async () => {
    at.drafts = [written];
    at.reply.mockRejectedValue(refusal("too many"));
    const onClose = bar();
    await act(async () => at.later!());
    expect(at.notify).toHaveBeenCalledWith("compose.scheduleFailed");
    expect(onClose).not.toHaveBeenCalled();
    expect(at.push).not.toHaveBeenCalled();
  });
});

it("replaceFailure reads the server's words and the client's codes", () => {
  expect(replaceFailure(refusal("scheduled send is no longer pending"))).toBe("gone");
  expect(replaceFailure(refusal("x", "discarded"))).toBe("dropped");
  expect(replaceFailure(undefined)).toBe("failed");
});
