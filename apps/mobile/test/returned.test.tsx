// A queued send refused after a restart comes back in the composer, once a screen can show it.
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const at = vi.hoisted(() => ({ push: vi.fn(), alert: vi.fn(), locked: false, path: "/", userId: "bia" as string | null }));
vi.mock("react-native", () => ({ Alert: { alert: at.alert } }));
vi.mock("expo-router", () => ({ router: { push: at.push }, usePathname: () => at.path }));
vi.mock("../src/i18n", () => ({ useI18n: () => ({ t: (k: string) => k }) }));
vi.mock("../src/session", () => ({ useSession: () => ({ userId: at.userId }) }));
vi.mock("../src/lock-context", () => ({ useDeviceLock: () => ({ locked: at.locked }) }));

const { returned, returnedSend } = await import("../src/model/returned");
const { ReturnedSends } = await import("../src/returned-sends");
const { takeUndoneCompose } = await import("../src/model/undone-compose");

const no = (message: string, more: object = {}) => Object.assign(new Error(message), { code: "Error", ...more });
const file = { file: "f1", filename: "a.txt", contentType: "text/plain" };
afterEach(() => {
  cleanup();
  returned.clear();
  Object.assign(at, { locked: false, path: "/", userId: "bia" });
  at.push.mockClear();
  at.alert.mockClear();
});

describe("returnedSend", () => {
  it("reopens each kind where it was written", () => {
    expect(returnedSend("inbox:reply", { threadId: "t", text: "a", cc: ["b@x.test"], signature: false }, no("too many"))).toMatchObject({
      notice: { title: "compose.notSent", body: "compose.sendFailed" }, params: { threadId: "t", mode: "all" }, compose: { threadId: "t", refused: true, signature: false, cc: ["b@x.test"] } });
    expect(returnedSend("inbox:forward", { threadId: "t", messageId: "m", to: ["b@x.test"], text: "a", attachments: [file] }, no("x"))).toMatchObject({
      params: { forwardThread: "t", forwardMessage: "m" }, compose: { to: ["b@x.test"], attachments: [file] } });
    expect(returnedSend("inbox:compose", { mailbox: "support", draftId: "d", to: ["b@x.test"], subject: "s", text: "a" }, no("x", { outcome: "unknown" }))).toMatchObject({
      notice: { title: "compose.unsure" }, params: { mailbox: "support", draftId: "d" }, compose: { subject: "s" } });
  });

  it("a deleted conversation: a new message, asking again for the forwarded files", () => {
    const r = returnedSend("inbox:forward", { threadId: "t", messageId: "m", to: ["b@x.test"], text: "a" }, no("thread not found"))!;
    expect(r).toMatchObject({ notice: { body: "compose.threadGoneFiles" }, params: {}, compose: { to: ["b@x.test"] } });
    expect(r.compose).not.toHaveProperty("threadId");
    const from = { mailbox: "support", contact: "ana@x.test", subject: "Oi", files: false };
    expect(returnedSend("inbox:forward", { threadId: "t", messageId: "m", to: ["b@x.test"], text: "a", attachments: [file] }, no("thread not found"), from)).toMatchObject({
      notice: { body: "compose.threadGone" }, compose: { mailbox: "support", to: ["b@x.test"], attachments: [file] } });
  });

  it("a reply to a deleted conversation: to its contact, or saying that nobody knows who it was for", () => {
    const send = (from: { mailbox: string; contact: string; subject: string } | null) => returnedSend("inbox:reply", { threadId: "t", text: "a" }, no("thread not found"), from)!;
    expect(send({ mailbox: "support", contact: "ana@x.test", subject: "Oi" })).toMatchObject({ notice: { body: "compose.threadGone" }, params: { mailbox: "support" }, compose: { mailbox: "support", to: ["ana@x.test"], subject: "Re: Oi" } });
    expect(send(null)).toMatchObject({ notice: { body: "compose.threadGoneTo" }, compose: { to: [] } });
  });

  it("an edited scheduled message: replaces the original only while it is pending", () => {
    const args = { mailbox: "support", replaceEmailId: "e1", to: ["b@x.test"], text: "a", attachments: [file] };
    expect(returnedSend("inbox:compose", args, no("too many"))!.compose).toMatchObject({ replaceEmailId: "e1", attachments: [file] });
    const gone = returnedSend("inbox:compose", args, no("scheduled send is no longer pending"))!;
    expect(gone).toMatchObject({ notice: { body: "compose.replaceGoneFiles" }, compose: { refused: true, attachments: [] } });
    expect(gone.compose).not.toHaveProperty("replaceEmailId");
  });

  it("nothing of another action, nor after a sign-out", () => {
    expect(returnedSend("inbox:note", { threadId: "t", text: "a" }, no("x"))).toBeNull();
    for (const code of ["discarded", "identity_changed", "closed"]) expect(returnedSend("inbox:reply", { threadId: "t", text: "a" }, no("x", { code }))).toBeNull();
  });
});

describe("ReturnedSends", () => {
  const add = (text: string) => returned.add({ ...returnedSend("inbox:reply", { threadId: "t", text }, no("x"))!, owner: "bia" });
  const opened = () => at.push.mock.calls.map((c) => takeUndoneCompose(c[0].params.restore)?.text);

  it("waits for the lock, and shows one at a time", () => {
    at.locked = true;
    add("um");
    add("dois");
    const view = render(<ReturnedSends />);
    expect(at.push).not.toHaveBeenCalled();
    at.locked = false;
    at.push.mockImplementation(() => void (at.path = "/compose"));
    view.rerender(<ReturnedSends />);
    expect(opened()).toEqual(["um"]);
    expect(at.alert).toHaveBeenCalledTimes(1);
    at.push.mockReset();
    at.path = "/";
    view.rerender(<ReturnedSends />);
    expect(opened()).toEqual(["dois"]);
  });

  it("shown only to who wrote it, and over no sheet", () => {
    at.userId = "ana";
    add("um");
    const view = render(<ReturnedSends />);
    at.userId = "bia";
    at.path = "/when";
    view.rerender(<ReturnedSends />);
    expect(at.push).not.toHaveBeenCalled();
    expect(at.alert).not.toHaveBeenCalled();
    at.path = "/";
    view.rerender(<ReturnedSends />);
    expect(opened()).toEqual(["um"]);
  });

  it("signed out before it could be shown: gone", () => {
    add("um");
    act(() => returned.clear());
    render(<ReturnedSends />);
    expect(at.push).not.toHaveBeenCalled();
  });
});
