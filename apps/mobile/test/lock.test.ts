import { expect, it } from "vitest";
import { lockKey, lockState } from "../src/model/lock";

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
