import { expect, it } from "vitest";
import { lockKey, lockState, PICKER_GRACE_MS, pickerOpen, withPicker } from "../src/model/lock";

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

it("stays open while the member takes a photo or picks a file, unless they stay away", async () => {
  const state = lockState(true);
  state.authenticated(state.begin());
  state.picking(1000);
  state.returned(1000 + PICKER_GRACE_MS);
  expect(state.snapshot().locked).toBe(false);
  state.returned(1000 + 10 * PICKER_GRACE_MS); // an ordinary return: nothing pending
  expect(state.snapshot().locked).toBe(false);
  state.picking(1000);
  state.returned(1001 + PICKER_GRACE_MS);
  expect(state.snapshot().locked).toBe(true);
  // Only while a picker is open, and it closes even when the picker fails.
  expect(pickerOpen()).toBe(false);
  await expect(withPicker(async () => { expect(pickerOpen()).toBe(true); throw new Error("x"); })).rejects.toThrow("x");
  expect(pickerOpen()).toBe(false);
});
