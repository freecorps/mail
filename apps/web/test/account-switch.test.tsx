// The session gate when another account signs in (from another tab): until its own token arrives, nothing of the person
// before is on screen.
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { App } from "@/App";
import type * as emberLib from "@/lib/ember";
import { mailServer } from "./mailServer";

const h = vi.hoisted(() => ({
  user: "agent-1",
  token: (async () => "user:agent-1") as () => Promise<string>,
  render: () => {},
  srv: undefined as unknown as { fake: { WebSocket: never; fetch: never } },
}));
vi.mock("@/lib/auth", async () => {
  const { useReducer } = await import("react");
  return {
    authClient: {
      useSession: () => {
        h.render = useReducer((n: number) => n + 1, 0)[1];
        return { data: { user: { id: h.user } }, isPending: false };
      },
    },
    emberToken: () => h.token(),
  };
});
vi.mock("@/lib/ember", async (original) => {
  const { createMailClient } = await original<typeof emberLib>();
  return {
    createMailClient: (o: { auth: never }) =>
      createMailClient({
        url: "https://mail.test",
        WebSocket: h.srv.fake.WebSocket,
        fetch: h.srv.fake.fetch,
        auth: o.auth,
        heartbeat: false,
        connectivity: { isOnline: () => true, subscribe: () => () => {} },
      } as never),
  };
});
vi.mock("@/features/Inbox", () => ({ Inbox: ({ me }: { me: { userId: string } }) => <p>inbox of {me.userId}</p> }));

afterEach(cleanup);

it("a direct switch of account hides the person before until the new token arrives", async () => {
  const srv = mailServer();
  srv.seed();
  srv.m("admin:upsertMember", { userId: "agent-2", name: "Caio", mailboxes: ["support"] });
  h.srv = srv as never;
  const page = render(<App />);
  await waitFor(() => expect(page.container.textContent).toContain("inbox of agent-1"));

  let arrive!: (token: string) => void;
  h.token = () => new Promise((r) => (arrive = r));
  h.user = "agent-2";
  await act(async () => h.render());
  expect(page.container.textContent).not.toContain("inbox of");

  await act(async () => arrive("user:agent-2"));
  await waitFor(() => expect(page.container.textContent).toContain("inbox of agent-2"));
});
