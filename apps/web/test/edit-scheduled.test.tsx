// Editing a scheduled send, against the real mail service: the new version replaces it, without a signature it did not
// have, and with the links of its large files taken off (the server writes them again).
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { EmberProvider } from "@freecorps/ember-react";
import { fileLinksHead } from "@freecorps/mail-email-html/compose";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { TooltipProvider } from "@/components/ui/tooltip";
import { EditScheduled } from "@/features/EditScheduled";
import { I18nProvider } from "@/i18n";
import { api, type Message } from "@/lib/api";
import { createMailClient } from "@/lib/ember";
import { mailServer } from "./mailServer";

const cleanups: Array<() => void> = [];
afterEach(() => {
  cleanup();
  for (const c of cleanups.splice(0)) c();
});

async function scheduled(signature: boolean) {
  const srv = mailServer();
  srv.seed();
  const a = srv.inbound({ from: "ana@user.test", name: "Ana", subject: "Fatura", text: "Oi" });
  const client = createMailClient({
    url: "https://mail.test",
    WebSocket: srv.fake.WebSocket,
    fetch: srv.fake.fetch,
    auth: async () => "user:agent-1",
    heartbeat: false,
    connectivity: { isOnline: () => true, subscribe: () => () => {} },
  });
  cleanups.push(() => client.close());
  await client.mutation(api.inbox.setSignature, { mailbox: null, text: "Bia" });
  await client.mutation(api.inbox.reply, {
    threadId: a.threadId,
    text: "Segue.",
    bodyHtml: "<p>Segue.</p>",
    signature,
    sendAt: Date.now() + 3_600_000,
  });
  const pending = async () => (await client.query(api.inbox.thread, { threadId: a.threadId }))!.messages.filter((m) => m.scheduledFor);
  const saved = vi.fn();
  const edit = (message: Message) =>
    render(
      <EmberProvider client={client}>
        <I18nProvider locale="pt-BR">
          <TooltipProvider>
            <EditScheduled message={message} reply close={() => {}} saved={saved} />
          </TooltipProvider>
        </I18nProvider>
      </EmberProvider>,
    );
  return { pending, edit, saved };
}

const save = async () => {
  await screen.findByRole("textbox", { name: "Editar" });
  const button = screen.getByRole("button", { name: "Atualizar agendamento" }) as HTMLButtonElement;
  await waitFor(() => expect(button.disabled).toBe(false));
  fireEvent.click(button);
};

describe("EditScheduled", () => {
  it.each([false, true])("keeps the signature as it was (%s)", async (signature) => {
    const { pending, edit, saved } = await scheduled(signature);
    const [before] = await pending();
    expect(before!.signed).toBe(signature);
    edit(before!);
    await save();
    await waitFor(() => expect(saved).toHaveBeenCalled());
    const after = await pending();
    expect(after).toHaveLength(1);
    expect(after[0]!.emailId).not.toBe(before!.emailId);
    expect(after[0]!.signed).toBe(signature);
  });

  it("opens without the links of its large files", async () => {
    const { pending, edit } = await scheduled(false);
    const head = fileLinksHead("2027-01-06");
    const [m] = await pending();
    edit({
      ...m!,
      text: `Segue.\n\n—\n${head}\nbig.bin (10.0 MB): https://x.test/a`,
      html: `<p>Segue.</p><p>—<br>${head}<br><a href="https://x.test/a">big.bin</a> (10.0 MB)</p>`,
      attachments: [{ file: "f1", filename: "big.bin", contentType: "application/octet-stream", link: true }],
    });
    const box = await screen.findByRole("textbox", { name: "Editar" });
    expect(box.textContent).toBe("Segue.");
  });
});
