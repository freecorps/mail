import { BULK_STEP, inSteps } from "@freecorps/mail-core";
import { expect, it } from "vite-plus/test";

it("a long selection goes in steps, in order, and the count is the whole", async () => {
  const ids = Array.from({ length: BULK_STEP * 2 + 1 }, (_, i) => `t${i}`);
  const sent: string[][] = [];
  const run = async (threadIds: string[]) => (sent.push(threadIds), threadIds.length);
  expect(await inSteps(ids, run)).toBe(ids.length);
  expect(sent.map((s) => s.length)).toEqual([BULK_STEP, BULK_STEP, 1]);
  expect(sent.flat()).toEqual(ids);
  await expect(inSteps(ids, async () => Promise.reject(new Error("refused")))).rejects.toThrow("refused");
});
