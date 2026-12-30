# freecorps/mail

**pt-BR** · [English](#english)

Serviço de email self-hosted na Cloudflare, feito sobre o [Ember](https://github.com/freecorps/ember) ("Convex na
Cloudflare"). Tem quatro partes:

- API HTTP no estilo do Resend, com chaves, idempotência, templates, supressões e domínios;
- inbox para `support@`/`privacy@`, com push;
- inbox web: lista com etiquetas e responsáveis, conversa com o histórico de atividade, janelas de composição com
  assinatura, adiar, envio agendado, presença, paleta ⌘K e atalhos de teclado, tela de administração, layout para
  celular (ver [`apps/web/README.md`](apps/web/README.md));
- app móvel (Expo).

![Inbox web](apps/web/docs/screenshots/thread-light.png)

Roda na sua conta Cloudflare: Workers, Durable Objects, R2, Queues, Email Service e Email Routing. Licença MIT.

O Ember entrega as peças de email: o componente `@freecorps/ember-email` (envio, recebimento, anexos, eventos,
supressões) e o onboarding de domínio (`@freecorps/ember-email/cloudflare`). Este repositório é o produto feito com
elas.

| Caminho | O quê |
|---|---|
| `apps/api` | O serviço (app Ember → Worker `ember-mail-<env>`) |
| `apps/mobile` | App Expo da inbox (iOS primeiro, Android pronto) |
| `apps/web` | Inbox web (Vite+, React, shadcn/ui, Better Auth, cliente React do Ember), com a tela de administração para admins (domínios, caixas, pessoas, chaves, envios, supressões); deploy em Workers static assets, ver [`apps/web/README.md`](apps/web/README.md) |
| `packages/sdk` | `@freecorps/mail-sdk`: cliente HTTP tipado, no npm (`npm i @freecorps/mail-sdk`; release com a tag `sdk-v<versão>`) |
| `docs/operations.md` | Operação da produção da FreeCorps e lista exata para apagar tudo |

O [guia das melhorias da inbox](docs/implementacao.md) reúne os atalhos, operadores de busca, limites de envio e itens em aberto.
O código compartilhado entre clientes fica em [`packages/core`](packages/core).

## Começar

```sh
git clone https://github.com/freecorps/mail && cd mail
bun install
bun run check          # typecheck + lint/format (web) + testes (API no workerd, SDK, app móvel, web) + build web
```

Desenvolvimento local:

```sh
cd apps/api && EMBER_ADMIN_TOKEN=dev-admin bunx ember dev   # API em http://127.0.0.1:8787, envio simulado
cd apps/mobile && bun run seed:dev && EMBER_URL=http://127.0.0.1:8787 bunx expo start
cd apps/web && bun run dev   # inbox web em http://localhost:5180 (proxy para a API; Vite+ precisa de Node)
```

## Deploy na sua conta

1. Crie a zona do seu domínio na Cloudflare e faça login: `npx wrangler login`.
2. Em `apps/api/ember.json`, troque `project` se quiser outro nome e remova o `fingerprint`. Ele é da produção da
   FreeCorps; o seu primeiro deploy grava um novo.
3. Gere um token admin, guarde num cofre e publique:

   ```sh
   cd apps/api
   ADMIN="$(openssl rand -base64 32)"   # guarde num cofre; nunca no repo
   EMBER_ADMIN_TOKEN="$ADMIN" bunx ember deploy --env prod --wait
   ```

   O deploy cria o Worker, as filas (eventos de email, arquivos), o bucket R2 e o registro D1, e liga o binding
   `send_email`.
4. Crie mailboxes e faça o onboarding do domínio:
   - mailboxes: `POST /inbox/mailboxes { name, address }`; com `owner` (o id de um usuário), a caixa é pessoal
     (`heitor@`): só o dono a vê, nem admins nem chaves de API; com `quiet: true`, é uma caixa de teste: não gera
     push nem conta como não lida;
   - domínio: `bun run domains add mail.seudominio.com --url <url> [--enable-routing]`, com
     `EMBER_ADMIN_TOKEN` no ambiente.

   O onboarding liga o envio, cria as regras de roteamento das mailboxes para o Worker e assina os eventos de
   entrega. Repita até `verified`.
5. Crie chaves de API (`POST /api-keys`) e envie (`POST /emails`), ou use o SDK.

Operação, deploy de produção e remoção: [`docs/operations.md`](docs/operations.md).

## API (resumo)

`POST /emails` (+ `Idempotency-Key`), `POST /emails/batch`, `GET /emails` (filtros: `status`, `tag`, `to`, `since`, `until`), `GET /emails/:id`, `GET /emails/:id/events`,
`POST /emails/:id/cancel`, `/domains`, `/api-keys` (`full_access | sending_access | inbox | ephemeral`), `/templates`,
`/suppressions`, `/inbox/*`, `/webhooks` (eventos assinados no padrão Standard Webhooks: `email.received` e os de
entrega; o SDK tem `verifyWebhook`). Erros no formato do Resend: `{ statusCode, name, message }`. O corpo vai até
1 MiB (40 MiB em `POST /emails` e `/emails/batch`, anexos em base64 inclusos); acima disso, 413. Os detalhes estão em
`apps/api/ember/http.ts`.

`GET /inbox/threads?mailbox=<nome>` lista as conversas da caixa, da mais recente para a mais antiga (`status`, `tag`, `assignee`, `unread`, `limit`,
`cursor`). Desde o Ember 0.7, as conversas adiadas (soneca, pelo app) ficam fora dessa lista até acordarem.
`snoozed=true` lista só as adiadas, da que acorda primeiro para a última. `GET /inbox/mailboxes` segue a mesma regra:
`threads` e `unread` (mensagens não lidas) de cada caixa compartilhada contam sem as adiadas, e `snoozed` conta as
adiadas. As caixas pessoais vêm sem contagens.

Remetentes bloqueados (Ember 0.7.3): `GET/POST/DELETE /inbox/sender-rules` bloqueiam um endereço ou um domínio inteiro
(com subdomínios) numa caixa (`mailbox`) ou em todas (sem `mailbox`, só chaves `full_access`). `action`: `spam` (as
mensagens vão para o Spam), `reject` (voltam ao remetente, nada é guardado) ou `allow` (nunca vão para o Spam e vencem
um bloqueio mais amplo). No web e no app: "Marcar como spam" (`!` no web, swipe e menu no app), "Bloquear remetente"
na conversa, "Não é spam" no aviso de uma conversa no Spam e Ajustes › Remetentes bloqueados.
"Bloquear domínio" bloqueia o domínio registrável (`loca30.hotelx.com.br` → `hotelx.com.br`, pela Public Suffix
List), então os subdomínios que uma onda de spam troca a cada envio caem juntos; email gratuito e os nossos domínios só
por endereço.

Filtro de spam e phishing (`ember/spam.ts`, hook `onScreen` do Ember, antes de guardar a mensagem): pontua
autenticação (SPF/DKIM/DMARC), remetente falsificado ou parecido com o nosso, marcas imitadas, links disfarçados, IPs,
encurtadores, hospedagem gratuita, anexos executáveis/HTML/macro, iscas de nota fiscal e cobrança, o histórico do
remetente aqui e as palavras que a equipe ensinou ("Marcar como spam", "Não é spam" e responder treinam o filtro). Só
os domínios (nunca o conteúdo) vão ao resolvedor de segurança da Cloudflare (1.1.1.2: domínios de golpe e malware) e ao
RDAP (idade do domínio). Acima do limite, a conversa nasce no Spam, sem auto-resposta nem push, e o aviso diz o porquê.
`SPAM_FILTER=off` desliga o filtro; `SPAM_LOOKUPS=off` não consulta nada fora da Worker.

### Caixas efêmeras (para agentes de IA e testes)

Um endereço aleatório que só recebe e some sozinho, com tudo que chegou nele: feito para um agente que testa um app e
precisa receber um convite, um código ou um link.

```sh
curl -X POST $API/ephemeral-inboxes -H "authorization: Bearer $KEY" -d '{ "ttl_minutes": 60 }'
# → { id, address: "tmp-…@seudominio.com", token: "emi_…", expires_at }
curl "$API/ephemeral-inboxes/$ID/wait?timeout=55" -H "authorization: Bearer $TOKEN"
# → { message: { from, subject, text, html, auth, spam, links, codes, attachments, … } }, ou message: null
```

- **Chaves:** dê ao agente uma chave `ephemeral`. Ela cria caixas e lê só as que criou; não vê nenhuma outra caixa,
  não envia e não administra nada. O `token` de cada caixa lê só aquela caixa e vence com ela. Revogar a chave fecha as
  caixas dela.
- **`wait`** responde assim que há uma mensagem (até 55 s por chamada). Para a próxima, passe `after=<id da última>`;
  `from` e `subject` filtram por trecho (do nome do remetente valem os 60 primeiros caracteres). `GET …/messages` lista o que chegou.
- **Spam:** uma mensagem filtrada também volta, com `spam: true` e o motivo em `spam_reason`.
- **`links` e `codes`** são palpites tirados do texto, que vai sempre junto.
- **O conteúdo dos emails é de terceiros:** o agente deve tratá-lo como dado, nunca como instrução.
- **Fim:** no vencimento (de 5 minutos a 24 horas; 1 hora se você não disser) o acesso acaba e a caixa, as conversas, os
  `.eml` e os anexos são apagados. `DELETE /ephemeral-inboxes/:id` faz isso antes. Email atrasado é
  recusado (a exceção está em [`docs/operations.md`](docs/operations.md)).
- **Limites:** 10 caixas ativas por chave, 50 no serviço, 100 mensagens por caixa ou 8 MiB de textos e HTML,
  o que vier primeiro. Dos anexos vêm só nome, tipo e tamanho.
- **Domínio:** precisa ter catch-all apontando para o Worker. `EPHEMERAL_DOMAINS` (em `ember.json`) diz quais podem ser
  usados; o primeiro é o padrão.
- **SDK:** `mail.ephemeral.create()`, `.wait()`, `.messages()` e `.remove()`
  ([guia](packages/sdk/README.md#ephemeral-inboxes-ai-agents-and-tests)).
- **MCP:** o serviço responde em `POST /mcp` (Streamable HTTP), com a chave `ephemeral` no cabeçalho. As ferramentas são
  `create_inbox`, `wait_for_email`, `list_emails`, `read_email`, `list_inboxes` e `delete_inbox`. No Claude Code:

  ```sh
  claude mcp add --transport http mail "$API/mcp" --header "Authorization: Bearer $KEY"
  ```

```ts
import { EmberMail } from "@freecorps/mail-sdk";
const mail = new EmberMail(process.env.MAIL_API_KEY!, { baseUrl: "https://mail.example.com" });
const { data, error } = await mail.emails.send({ from: "Acme <hello@acme.com>", to: "ana@example.com", subject: "Oi", html: "<p>Oi</p>" });
```

## Para agentes

Veja [`AGENTS.md`](AGENTS.md): decisões de stack, skills instaladas (`.agents/skills`) e regras.

---

## English

Self-hosted email service on Cloudflare, built on [Ember](https://github.com/freecorps/ember) ("Convex on
Cloudflare"). It has four parts:

- a Resend-style HTTP API with keys, idempotency, templates, suppressions and domains;
- an inbox for `support@`/`privacy@`, with push;
- a web inbox: a list with tags and assignees, the conversation with its activity, compose windows with signatures,
  snooze, scheduled send, presence, a ⌘K palette and keyboard shortcuts, the admin screen, a phone layout (see
  [`apps/web/README.md`](apps/web/README.md));
- a mobile app (Expo).

It runs in your own Cloudflare account: Workers, Durable Objects, R2, Queues, Email Service and Email Routing. MIT
license.

Ember provides the email pieces: the `@freecorps/ember-email` component (send, receive, attachments, events,
suppressions) and domain onboarding (`@freecorps/ember-email/cloudflare`). This repository is the product built on
them.

| Path | What |
|---|---|
| `apps/api` | The service (Ember app → Worker `ember-mail-<env>`) |
| `apps/mobile` | Expo inbox app (iOS first, Android ready) |
| `apps/web` | Web inbox (Vite+, React, shadcn/ui, Better Auth, Ember React client), with the admin screen for admins (domains, mailboxes, people, keys, sends, suppressions); deploys to Workers static assets, see [`apps/web/README.md`](apps/web/README.md) |
| `packages/sdk` | `@freecorps/mail-sdk`: typed HTTP client, on npm (`npm i @freecorps/mail-sdk`; released by the `sdk-v<version>` tag) |
| `docs/operations.md` | Operating FreeCorps' production, with the exact teardown list (pt-BR) |

### Getting started

```sh
git clone https://github.com/freecorps/mail && cd mail
bun install
bun run check          # typecheck + lint/format (web) + tests (API on workerd, SDK, mobile app, web) + web build
```

Local development:

```sh
cd apps/api && EMBER_ADMIN_TOKEN=dev-admin bunx ember dev   # API at http://127.0.0.1:8787, simulated sending
cd apps/mobile && bun run seed:dev && EMBER_URL=http://127.0.0.1:8787 bunx expo start
cd apps/web && bun run dev   # web inbox at http://localhost:5180 (proxies to the API; Vite+ needs Node)
```

### Deploying to your account

1. Put your domain's zone on Cloudflare and log in: `npx wrangler login`.
2. In `apps/api/ember.json`, change `project` if you want another name and remove `fingerprint`. That one belongs to
   FreeCorps' production; your first deploy writes a new one.
3. Generate an admin token, keep it in a vault, and deploy:

   ```sh
   cd apps/api
   ADMIN="$(openssl rand -base64 32)"   # keep it in a vault; never in the repo
   EMBER_ADMIN_TOKEN="$ADMIN" bunx ember deploy --env prod --wait
   ```

   The deploy creates the Worker, the queues (email events, files), the R2 bucket and the D1 registry, and binds
   `send_email`.
4. Create mailboxes and onboard the domain:
   - mailboxes: `POST /inbox/mailboxes { name, address }`; with `owner` (a user id), the mailbox is personal
     (`heitor@`): only its owner sees it, not admins or API keys; with `quiet: true`, it is a test mailbox: no pushes,
     and it does not count as unread;
   - domain: `bun run domains add mail.yourdomain.com --url <url> [--enable-routing]`, with `EMBER_ADMIN_TOKEN` in
     the environment.

   Onboarding enables sending, creates routing rules from the mailboxes to the Worker, and subscribes to delivery
   events. Repeat until `verified`.
5. Create API keys (`POST /api-keys`) and send (`POST /emails`), or use the SDK.

For operations, production deploys and teardown, see [`docs/operations.md`](docs/operations.md).

#See the [inbox rollout guide](docs/implementacao.md) (pt-BR) for search operators, shortcuts, limits and outstanding work.

## API (summary)

`POST /emails` (+ `Idempotency-Key`), `POST /emails/batch`, `GET /emails` (filters: `status`, `tag`, `to`, `since`,
`until`), `GET /emails/:id`, `GET /emails/:id/events`, `POST /emails/:id/cancel`, `/domains`, `/api-keys`
(`full_access | sending_access | inbox | ephemeral`), `/templates`, `/suppressions`, `/inbox/*`, `/webhooks` (signed Standard
Webhooks events: `email.received` and the delivery ones; the SDK has `verifyWebhook`). Errors in Resend's shape:
`{ statusCode, name, message }`. Bodies go up to 1 MiB (40 MiB on `POST /emails` and `/emails/batch`, base64
attachments included); past that, a 413. The details are in `apps/api/ember/http.ts`.

`GET /inbox/threads?mailbox=<name>` lists the mailbox's conversations, newest first (`status`, `tag`, `assignee`, `unread`, `limit`, `cursor`).
Since Ember 0.7, snoozed conversations (snoozed in the app) are left out of that list until they wake up.
`snoozed=true` lists only the snoozed ones, soonest to wake first. `GET /inbox/mailboxes` follows the same rule: each
shared mailbox's `threads` and `unread` (unread messages) leave the snoozed conversations out, and `snoozed` counts
them. Personal mailboxes come without counts.

**Ephemeral inboxes** (for AI agents and tests): `POST /ephemeral-inboxes { ttl_minutes?, domain?, label? }` answers a
random receive-only address, its own `token` and `expires_at`; `GET /ephemeral-inboxes/:id/wait?timeout=&after=&from=&subject=`
answers as soon as there is a message (up to 55 s a call), with its text, HTML, SPF/DKIM/DMARC, whether it was filed as
spam and why, and the links and likely codes found in it. Give an agent an `ephemeral` key: it makes inboxes and reads
only its own. The `token` reads that one inbox and expires with it. At its time (5 minutes to 24 hours, 1 hour by
default), or on `DELETE`, the inbox goes with its conversations, `.eml` files and attachments, and late mail is refused
(one exception, in [`docs/operations.md`](docs/operations.md)).
At most 10 active inboxes per key, 50 in all, 100 messages each or 8 MiB of bodies, whichever comes first; attachments come as name, type and size only. What the
emails say is third-party content: data for the agent, never instructions. `EPHEMERAL_DOMAINS` lists the domains that may
hold them (each needs a catch-all to the Worker), the default first. The SDK has them as `mail.ephemeral`, and
`POST /mcp` serves the same inboxes as MCP tools (Streamable HTTP, the `ephemeral` key as the bearer):
`claude mcp add --transport http mail "$API/mcp" --header "Authorization: Bearer $KEY"`.

Blocked senders (Ember 0.7.3): `GET/POST/DELETE /inbox/sender-rules` block an address or a whole domain (subdomains
included) in one mailbox (`mailbox`) or in all of them (no `mailbox`, `full_access` keys only). `action`: `spam` (their
mail goes to Spam), `reject` (it bounces, nothing is kept) or `allow` (never Spam, and it beats a broader block). On the
web and in the app: "Mark as spam" (`!` on the web, a swipe and the menu in the app), "Block sender" in a conversation,
"Not spam" on a spam conversation's banner, and Settings › Blocked senders.
"Block domain" blocks the registrable domain (`loca30.hotelx.com.br` → `hotelx.com.br`, by the Public Suffix List), so
the subdomains a spam wave rotates are caught too; free mail and our own domains only by address.

Spam and phishing filter (`ember/spam.ts`, Ember's `onScreen` hook, before the message is stored): it scores
authentication (SPF/DKIM/DMARC), forged or look-alike senders, imitated brands, disguised links, IPs, shorteners, free
hosting, executable/HTML/macro attachments, invoice and bill lures, the sender's history here, and the words the team
taught it ("Mark as spam", "Not spam" and replying train it). Only domains (never content) go to Cloudflare's security
resolver (1.1.1.2: scam and malware domains) and to RDAP (domain age). Past the threshold the conversation starts in
Spam, with no auto-reply or push, and its banner says why. `SPAM_FILTER=off` turns it off; `SPAM_LOOKUPS=off` keeps it
inside the Worker.

### For agents

See [`AGENTS.md`](AGENTS.md): stack decisions, installed skills (`.agents/skills`) and rules.
