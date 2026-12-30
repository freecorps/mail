// Sign-out: what one member wrote and the server refused never reaches the next one on this device.
import AsyncStorage from "@react-native-async-storage/async-storage";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

/** Runs when the offline queue is dropped, the last thing before the session ends. */
const during = vi.hoisted(() => ({ clearReplica: () => {} }));
vi.mock("@freecorps/ember-react-native", async (orig) => ({
  ...(await orig<object>()),
  useEmberAuthToken: () => ({ isLoading: false, isAuthenticated: true, signOut: async () => {} }),
  useMutation: () => async () => {},
  useQuerySnapshot: () => ({ value: { member: true, userId: "bia" } }),
}));
vi.mock("expo-file-system", () => ({ Directory: class { exists = false; }, Paths: { cache: "" } }));
vi.mock("../src/config", () => ({ PUSH_TRANSPORT: "expo" }));
vi.mock("../src/ember", () => ({ authClient: {}, clearReplica: async () => during.clearReplica() }));
vi.mock("../src/offline/replica", () => ({ setReplicaUser: () => {} }));
vi.mock("../src/offline/optimistic", () => ({ clearDropped: () => {} }));
vi.mock("../src/prefs", () => ({ clearImageSenders: async () => {} }));
vi.mock("../src/push/actions", () => ({ resetNotificationSurface: async () => {}, resetPushState: async () => {} }));
vi.mock("../src/push/transport", () => ({ pushTransport: () => ({ forget: async () => {} }) }));
vi.mock("../src/push/usePush", () => ({ usePushRegistration: () => ({ token: null, result: null }) }));
vi.mock("../src/quick-actions", () => ({ clearQuickActions: async () => {} }));
vi.mock("../src/widgets", () => ({ clearWidgets: () => {} }));

const { SessionProvider, useSession } = await import("../src/session");
const { returned, returnedSend } = await import("../src/model/returned");
const { keepingFrom, takeSentFrom } = await import("../src/model/sent-from");

afterEach(cleanup);

const refused = (requestId: string) => ({
  ...returnedSend("inbox:reply", { threadId: "t", text: "Segredo", requestId }, new Error("too many"))!,
  owner: "bia",
});

describe("signOut", () => {
  it("drops the refused messages, also one refused while it runs, and where the queued ones were written from", async () => {
    let signOut = async () => {};
    const Probe = () => ((signOut = useSession().signOut), null);
    render(
      <SessionProvider lang={{ pref: "system", locale: "pt-BR", setPref: () => {} } as never}>
        <Probe />
      </SessionProvider>,
    );
    returned.add(refused("r1"));
    // Queued offline: no answer yet.
    void keepingFrom("r2", { mailbox: "support", contact: "ana@x.test", subject: "Oi" }, () => new Promise(() => {}));
    await AsyncStorage.getAllKeys();
    let before = -1;
    during.clearReplica = () => {
      before = returned.get().length;
      returned.add(refused("r3"));
    };
    await act(() => signOut());
    expect(before).toBe(0);
    expect(returned.get()).toEqual([]);
    expect(await takeSentFrom("r2")).toBeNull();
  });
});
