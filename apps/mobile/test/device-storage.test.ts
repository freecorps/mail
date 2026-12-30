// What this device keeps in AsyncStorage: the forwards it scheduled and the senders whose images load by themselves.
import AsyncStorage from "@react-native-async-storage/async-storage";
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { clearScheduledForwards, rememberScheduledForward, scheduledForward } from "../src/model/scheduled-forwards";
import { allowImagesFrom, blockImagesFrom, useImageSenders } from "../src/prefs";

vi.mock("expo-localization", () => ({ getLocales: () => [], getCalendars: () => [] }));

beforeEach(() => AsyncStorage.clear());

it("a scheduled forward is still there after its editor was opened and left", async () => {
  const f = { forwardThread: "t1", forwardMessage: "m1", text: "segue", attachments: [], at: Date.now() };
  await rememberScheduledForward("e1", f);
  expect(await scheduledForward("e1")).toEqual(f);
  expect(await scheduledForward("e1")).toEqual(f);
  expect(await scheduledForward("e2")).toBeNull();
  await clearScheduledForwards();
  expect(await scheduledForward("e1")).toBeNull();
});

it("a sender taken off the images list stops loading, here and on the next launch; the others stay", async () => {
  const { result } = renderHook(() => useImageSenders());
  act(() => {
    allowImagesFrom("Ana@user.test");
    allowImagesFrom("rui@user.test");
  });
  expect([...result.current].sort()).toEqual(["ana@user.test", "rui@user.test"]);
  act(() => blockImagesFrom("ana@user.test"));
  expect([...result.current]).toEqual(["rui@user.test"]);
  await waitFor(async () => expect(JSON.parse((await AsyncStorage.getItem("ember-mail:image-senders"))!)).toEqual(["rui@user.test"]));
});
