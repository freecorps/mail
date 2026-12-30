import { expect, it } from "vitest";
import { lockKey, lockState, PICKER_GRACE_MS, withPicker } from "../src/model/lock";

it("starts locked, and an answer from before a background transition cannot unlock the inbox", () => {
  const state = lockState(true);
  expect(state.snapshot().locked).toBe(true);
  const previous = state.begin();
  state.background();
  expect(state.authenticated(previous)).toBe(false);
  expect(state.snapshot().locked).toBe(true);
  expect(state.authenticated(state.begin())).toBe(true);
  expect(state.snapshot().locked).toBe(false);
  state.background();
  expect(state.snapshot().locked).toBe(true);
});

it("separates device preferences and only locks opted-in accounts", () => {
  expect(lockKey("user:abc")).not.toBe(lockKey("user-abc"));
  expect(lockKey("a@company.test")).toMatch(/^[a-z0-9.-]+$/);
  const state = lockState(false);
  state.background();
  expect(state.snapshot().locked).toBe(false);
  state.authenticated(state.begin(), true);
  state.background();
  expect(state.snapshot().locked).toBe(true);
  state.authenticated(state.begin(), false);
  state.background();
  expect(state.snapshot().locked).toBe(false);
});

it("stays open while the member takes a photo or picks a file on Android, unless they stay away", async () => {
  const open = () => {
    const state = lockState(true);
    state.authenticated(state.begin());
    return state;
  };
  await withPicker(async () => {
    const state = open();
    state.left(1000, "android");
    state.returned(1000 + PICKER_GRACE_MS);
    expect(state.snapshot().locked).toBe(false);
    state.returned(1000 + 10 * PICKER_GRACE_MS); // an ordinary return: nothing pending
    expect(state.snapshot().locked).toBe(false);
    state.left(1000, "android");
    state.returned(1001 + PICKER_GRACE_MS);
    expect(state.snapshot().locked).toBe(true);
    // A clock set back meanwhile is not a short absence.
    const back = open();
    back.left(1000, "android");
    back.returned(500);
    expect(back.snapshot().locked).toBe(true);
    // iOS opens the pickers inside the app: "background" there is the member leaving.
    const ios = open();
    ios.left(1000, "ios");
    expect(ios.snapshot().locked).toBe(true);
  });
  // Without a picker (closed, or failed) leaving always locks.
  await expect(withPicker(() => Promise.reject(new Error("x")))).rejects.toThrow("x");
  const state = open();
  state.left(1000, "android");
  expect(state.snapshot().locked).toBe(true);
});
