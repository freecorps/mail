import type { Message } from "@/lib/api";
import { formatFull } from "@/lib/format";
import type { Locale } from "@/i18n/strings";

// Print the full mail history, including folded messages, without internal notes or blind copies.
export function printConversation(subject: string, messages: Message[], locale: Locale) {
  const page = document.createElement("section");
  page.className = "mail-print";
  const title = document.createElement("h1");
  title.textContent = subject;
  page.append(title);
  for (const m of messages) {
    if (m.direction === "note" || m.scheduledFor || m.unsent) continue;
    const heading = document.createElement("h2");
    heading.textContent = [m.from.email, formatFull(m.at, locale)].join(" · ");
    const p = document.createElement("p");
    p.textContent = m.text || m.snippet;
    page.append(heading, p);
  }
  document.body.append(page);
  try {
    window.print();
  } finally {
    page.remove();
  }
}
