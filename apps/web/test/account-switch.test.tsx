// The session gate when another account signs in (from another tab): nothing of the person before stays on screen.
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

it("a direct switch of account hides the person before and loads the page again, for the new one alone", async () => {
  const srv = mailServer();
  srv.seed();
  srv.m("admin:upsertMember", { userId: "agent-2", name: "Caio", mailboxes: ["support"] });
  h.srv = srv as never;
  const reload = vi.fn();
  for (const way of ["replace", "reload"] as const) vi.spyOn(window.location, way).mockImplementation(reload);
  const page = render(<App />);
  await waitFor(() => expect(page.container.textContent).toContain("inbox of agent-1"));
  expect(reload).not.toHaveBeenCalled();

  h.token = async () => "user:agent-2";
  h.user = "agent-2";
  await act(async () => h.render());
  expect(page.container.textContent).not.toContain("inbox of");
  expect(reload).toHaveBeenCalledOnce();

  // What the page does when it loads again.
  page.unmount();
  const next = render(<App />);
  await waitFor(() => expect(next.container.textContent).toContain("inbox of agent-2"));
});
