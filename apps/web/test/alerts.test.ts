import { expect, it } from "vite-plus/test";
import { increased } from "@/model/desktopAlerts";

it("alerts only on an increase in a known, enabled mailbox", () => {
  const box = { name: "support", address: "support@example.test", displayName: null, unread: 3, threads: 3 };
  const before = new Map([["support", 2]]);
  expect(increased(before, [box], [])).toBe(true);
  expect(increased(before, [box], ["support"])).toBe(false);
  expect(increased(new Map(), [box], [])).toBe(false);
  expect(increased(before, [{ ...box, unread: 1 }], [])).toBe(false);
});
