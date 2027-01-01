# Operação (produção da FreeCorps)

Guia de operação do serviço de email em produção. Tudo roda na conta Cloudflare da FreeCorps; nenhum segredo fica
no repositório.

## O que está no ar

| Recurso | Nome | Criado por |
|---|---|---|
| Worker | `ember-mail-prod` (projeto Ember `mail`, env `prod`; Durable Objects `Shard`, `System` e `Auth`; desde o Ember 0.11 os Cron Triggers só cobrem os minutos em que um cron do app ou de componente vence, no Ember 0.14.0 `0,5,10,15,20,30,40,45,50 3-6 * * *` UTC) | `ember deploy` |
| Segredos do Worker | `EMBER_ADMIN_TOKEN`, `EMBER_STORAGE_SECRET`, `EMBER_AUTH_SECRET`, `EMBER_AUTH_JWKS` | `ember deploy` |
| Segredos de arquivos | `EMBER_R2_ACCESS_KEY_ID`, `EMBER_R2_SECRET_ACCESS_KEY`: token do R2 com "Object Read & Write" só no bucket `ember-mail-prod`. Com eles, os anexos sobem direto para o R2 por URL pré-assinada (multipart acima de 32 MiB), sem passar pelo Worker | `ops deploy` com as duas variáveis no ambiente, uma vez (o deploy mantém os segredos depois) |
| Segredos de push | `APNS_KEY`, `APNS_KEY_ID`, `APNS_TEAM_ID` (a chave de APNs da equipe FreeCorps, a mesma do relay do Brigade) e `FCM_SERVICE_ACCOUNT` (projeto Firebase `freecorps-brigade`); `APNS_TOPIC` = `app.freecorps.mail` é variável em `ember.json` | `ember env set … --env prod` (valores por stdin) |
| R2 | bucket `ember-mail-prod` (`.eml` e anexos), com notificação de eventos → fila `ember-mail-prod-files` | `ember deploy` (`resources.files`) |
| Queues | `ember-mail-prod-email-events` (eventos de entrega do Email Service → componente `email`), `ember-mail-prod-files` (eventos do R2) | `ember deploy` |
| D1 | `ember-registry` (registro de projetos Ember da conta; o dono do nome `mail` é o `fingerprint` de `apps/api/ember.json`) | primeiro `ember deploy` da conta |
| Email Sending | domínio de envio `atendimento.freecorps.com.br` (registros DNS gerenciados pela Cloudflare: `cf-bounce` MX/SPF, DKIM, DMARC) | onboarding (`ops onboard`) |
| Email Routing | subdomínio de roteamento `atendimento.freecorps.com.br` (MX/SPF só nesse nome) | onboarding com `enableRouting` |
| Regras de roteamento | `support@atendimento.freecorps.com.br` → Worker `ember-mail-prod`; `privacy@atendimento.freecorps.com.br` → Worker `ember-mail-prod` | onboarding |
| Assinatura de eventos | `ember-mail-prod-email-events atendimento.freecorps.com.br` (`email.sending` → fila `ember-mail-prod-email-events`) | onboarding |
| Email Sending (apex) | domínio de envio `freecorps.com.br` (DKIM `cf-bounce._domainkey`, `cf-bounce` MX/SPF) | `bun run domains add freecorps.com.br`, 2026-11-10 |
| Email Routing (apex) | `freecorps.com.br` saiu do Openship em 2026-11-10: MX `route1–3.mx.cloudflare.net`, SPF `v=spf1 include:_spf.mx.cloudflare.net ~all` (o DMARC `p=quarantine` ficou; os relatórios para `postmaster@` caem no catch-all) | troca do MX, abaixo |
| Regras do apex | `heitor@`, `wolf.stievano@`, `geral@` → Worker `ember-mail-prod`; **catch-all da zona** → Worker `ember-mail-prod`. O resto do apex vai para `geral@`. O catch-all é da zona: um endereço sem regra num subdomínio roteado (`atendimento.`, `nfe.`) também chega à Worker, que o recusa (`Address not found`, sem catch-all nesse domínio), como a zona fazia antes com o catch-all desligado. As regras literais desses subdomínios continuam valendo primeiro | `bun run domains add freecorps.com.br` com a mailbox `geral` `catch_all` |
| Assinatura de eventos (apex) | `ember-mail-prod-email-events freecorps.com.br` | o mesmo onboarding |
| Mailboxes | pessoais: `heitor@freecorps.com.br` (dono Heitor), `wolf.stievano@freecorps.com.br` (dono Wolf) e `vinicius.menis@freecorps.com.br` (`vini`, dono Vinicius, 2026-12-21). Quem recebe acesso pela tela Pessoas ganha a sua já na mesma hora (ligado por padrão, endereço sugerido `nome.sobrenome@`; HTTP: `personal_address` em `POST /inbox/members`); compartilhada: `geral@freecorps.com.br` ("FreeCorps", catch-all do domínio, vista pelos admins) | `POST /inbox/mailboxes`, 2026-11-10 |
| Worker web | `ember-mail-web` em `mail.freecorps.com.br` (custom domain) e workers.dev: assets + proxy de `/api/*` e `/ws`, binding `API` → `ember-mail-prod` | `wrangler deploy` com uma config temporária fora do repositório, 2026-11-10 |
| API pública | `mail-api.freecorps.com.br` (custom domain → `ember-mail-prod`), a URL que os apps clientes usam no SDK | `PUT /accounts/{a}/workers/domains`, 2026-11-10 |
| GroceryOps | `groceryops.app` (envio e recebimento no apex); regras `support@`, `privacy@`, `security@`, `postmaster@`, `abuse@` e o catch-all da zona → Worker `ember-mail-prod`; mailboxes compartilhadas `grocery-support` ("GroceryOps Support", catch-all do domínio: recebe também `postmaster@` e `abuse@`), `grocery-privacy`, `grocery-security`; chave `groceryops` (`sending_access`, só `groceryops.app`) no Keychain (`ember-mail-groceryops-key`) e no Convex do GroceryOps (`MAIL_API_URL`, `MAIL_API_KEY`). A caixa de suporte do painel do GroceryOps foi aposentada em 2026-11-10 (freecorps/groceryops#1226) | `bun run domains add groceryops.app`, `POST /inbox/mailboxes`, regras movidas de `groceryops-prod` |
| Retenção | as três caixas do GroceryOps guardam conversas fechadas 730 dias e spam 30 dias (Política de Privacidade do GroceryOps); o cron diário `purge` (04:00 UTC) apaga o que passou, com mensagens, `.eml` e anexos. As outras caixas guardam tudo | `POST /inbox/mailboxes` com `retention` (Ember 0.5.8) |
| Token admin | Keychain do macOS: serviço `ember-mail-prod-admin`, conta `ember` | `ops deploy` (primeiro) |
| Dashboard do Ember | Worker `ember-dashboard` (Cloudflare Access, time `freecorps`), bindings para `ember-mail-prod` e `ember-prunae-prod`; segredo `EMBER_ADMIN_TOKEN__EMBER_MAIL_PROD` só da mail | `ember dashboard deploy` (atualizada com o CLI 0.11.0 em 2026-12-18; mantém segredos, token e Access) |

Medido em 2026-11-05, com envios entre `support@` e `privacy@`:

- inbound em 1,7–3,7 s;
- eventos `delivered` em 3,1–7,6 s até o shard;
- a resposta entrou na thread original;
- 0 duplicatas.

## Pré-requisitos

- Bun ≥ 1.4, `bun install` (o Ember vem do npm, `@freecorps/ember-*`).
- Login da Cloudflare: `npx wrangler login` (OAuth) ou `CLOUDFLARE_API_TOKEN` no ambiente. Os scripts buscam o token
  como a CLI do Ember faz e o mantêm só em memória. Nada é enviado ao Worker.
- macOS com o item do Keychain acima, para operações que usam o token admin.

## Script de operação (`apps/api/scripts/prod.ts`)

```sh
cd apps/api
export MAIL_PROD_OUT=~/mail-ops   # fora do repositório: snapshots de inventário têm ids reais
bun run ops inventory antes       # snapshot de tudo que a conta tem (Workers, filas, R2, D1, assinaturas, Email Sending/Routing, regras, DNS público)
bun run ops diff antes depois     # compara dois snapshots ("additions only" = nada existente mudou)
bun run ops status                # domínios e mailboxes, pela API do serviço
bun run ops e2e                   # prova ponta a ponta entre duas caixas de teste silenciosas (nenhum destinatário externo, nenhuma notificação)
bun run ops onboard               # mailboxes + onboarding do domínio (idempotente)
bun run ops deploy                # publica apps/api como ember-mail-prod (ver "Deploy")
```

- **O `e2e` não notifica ninguém.** Ele cria e usa as caixas `teste-a@` e `teste-b@atendimento.freecorps.com.br`, marcadas
  como silenciosas, e para antes de enviar se a API não disser que elas são. No fim apaga as conversas que criou (se algo
  falhar, elas ficam para investigar: apague depois). O email delas chega pelo catch-all da zona, ou por regras próprias
  depois do próximo onboarding do domínio. `support@` e `privacy@` não entram no trajeto, então o script confere que as
  duas caixas existem, não são silenciosas e têm a regra na Cloudflare apontando para o Worker. Se um envio voltar com
  bounce definitivo, o endereço de teste fica suprimido e as próximas execuções falham até você liberá-lo em
  Administração › Supressões, no projeto do envio: `default` para os dois primeiros, `mailbox:teste-b` e
  `mailbox:teste-a` para as respostas (`DELETE /suppressions/<endereço>` só alcança o projeto da própria chave).
- **Caixa silenciosa** (`POST /inbox/mailboxes { name, address, quiet: true }`, chave `full_access`; `quiet: false`
  desfaz): as mensagens entram e aparecem como sempre, mas não geram push para ninguém nem somam nos contadores de não
  lidas. Use em toda caixa criada só para teste; um catch-all nunca é silencioso, e a caixa que vira catch-all perde a
  marca de vez. Nada na mensagem (remetente, assunto, cabeçalho) tem esse efeito. A
  marca é da caixa, não do nome: apagada e criada de novo, ela volta a notificar. Quem marcou fica no log de auditoria.
  Os webhooks continuam recebendo essas mensagens.
- **Caixas efêmeras** (`/ephemeral-inboxes`, ver o README): vivem em `tmp-<16 letras e números>@freecorps.com.br`
  (`EPHEMERAL_DOMAINS` em `ember.json`) e chegam pelo catch-all da zona, sem regra nem DNS novo. Não aparecem no inbox,
  no app nem na administração. `GET /ephemeral-inboxes` com o token admin lista as ativas (nunca o conteúdo) e
  `DELETE /ephemeral-inboxes/:id` apaga uma. Para dar acesso a um agente, crie uma chave "Caixas temporárias (agentes)" em
  Administração › Chaves de API. Email para um endereço `tmp-…` vencido, apagado ou cheio é
  recusado, venha de quem vier (`hooks.onRoute`). Um remetente com regra de "permitir" ou de spam não passa pelo filtro
  que conta o tamanho das mensagens, então a caixa fecha sozinha na 20ª mensagem assim. Se essas mensagens trouxerem listas
  enormes de `Cc` (milhares de endereços), a caixa pode ficar grande demais para apagar. O mesmo vale se ele mandar dezenas
  de mensagens grandes para uma caixa em que dezenas de outras, aceitas pelo filtro, não chegaram a ser guardadas. Nos dois
  casos o conteúdo segue escondido de todos e o cron diário tenta de novo.
- A saída é redigida: id da conta, subdomínio workers.dev, token admin e caminhos.
- O token admin é lido do Keychain para uma variável e nunca é impresso.
- Para usar o token admin à mão, leia-o numa variável sem ecoar:

  ```sh
  ADMIN="$(security find-generic-password -a ember -s ember-mail-prod-admin -w)"
  curl -s -H "authorization: Bearer $ADMIN" https://<url do serviço>/domains
  unset ADMIN
  ```

## Deploy

- `apps/api/ember.json` tem o `fingerprint` do deploy de produção. Com ele, `ember deploy --env prod` continua dono do
  Worker `ember-mail-prod` no registro. **Não apague nem troque esse campo.**
- Antes de publicar:
  1. Faça um snapshot com `bun run ops inventory antes`.
  2. Rode `bun run check` na raiz.
- Depois de publicar:
  1. Rode `bun run ops inventory depois` e `bun run ops diff antes depois`.
  2. Rode `bun run ops e2e`.
- **Ember 0.14.0** (do 0.13.5)
  - Antes de publicar em produção, em `apps/api`, use `bunx ember deploy --preview <nome-único> --wait` com um
    token admin exclusivo e temporário. A prévia tem Worker, filas e bucket próprios. Não recebe as chaves de push
    nem os domínios de produção. Depois de conferir o shard, remova só essa prévia com
    `bunx ember deploy --preview <nome-único> --destroy`.
  - Em produção, confira `bunx ember keys status --env prod` e `bunx ember deploy --preflight --env prod` com o
    token do Keychain. O componente de auditoria cria a tabela `audit$held` no primeiro acesso. Não há migração
    manual. Confirme a versão em serviço depois do `ops deploy`, pois o runtime anterior pode sinalizar que o
    shard está pronto antes da troca de código. Republique a web e rode `bunx ember dashboard deploy`.
  - O pacote `@freecorps/ember-expo-push` passa de 0.12.3 para 0.14.0. A mudança do fingerprint exige novo
    build nativo pelo workflow `Mobile`.
  - **Para voltar ao 0.13.5**, o CLI exige `--allow-schema-rollback` por causa da tabela nova. Confira primeiro o
    preflight do commit anterior e mantenha os segredos de autenticação, inclusive as gerações antigas.
- **Deploy de 2026-11-09** (Ember 0.5.1): Better Auth (Durable Object `Auth` novo, `EMBER_AUTH_SECRET` e
  `EMBER_AUTH_JWKS` gerados nesse deploy), a API da inbox móvel e push direto criptografado (APNs/FCM,
  `encryption: "required"`). Inventário antes e depois: só adição (o namespace `Auth`); `ops e2e` passou.
  - Uma classe de Durable Object nova precisa do `ember-cli` 0.5.2 ou mais novo (freecorps/ember#39): antes dele, a
    Cloudflare recusa a versão (`100406`, binding para classe ainda não provisionada). Esse deploy usou um build local
    do CLI com essa correção.
  - O Ember 0.5 converte as tabelas do shard para o armazenamento compacto no primeiro boot. Depois disso não se volta
    o Worker para um build com Ember < 0.5: corrija para frente, ou restaure o shard junto com o código.
- **Deploy de 2026-11-09, recusado** (Ember 0.5.3, anexos da #8): o shard recusou a migração no boot
  (`field attachments changes type`). O `attachmentV.link` novo é opcional e só amplia o tipo, mas o planejador do
  Ember 0.5.3 tratava isso como troca de tipo. O shard rejeitou requisições por cerca de 2 minutos, até o redeploy do
  commit anterior (72fd8de). Depois disso o `ops e2e` passou e os segredos do R2 continuaram no Worker. Correção no
  Ember 0.5.4 (freecorps/ember#45): ampliar um campo (campo opcional novo, união maior) não exige migração de dados.
  - Até o Ember fazer o preflight da migração contra o shard antes de trocar o tráfego, ensaie localmente um deploy
    que muda o schema: rode `ember dev` no commit em produção, faça uma requisição ao shard `global:main` e ponha uma
    linha em cada tabela do SQLite do shard (a recusa só acontece em tabela com dados). Depois copie o
    `.ember/state` para o commit novo e repita a requisição: `MigrationRefused` é o que o deploy faria. Depois do
    deploy, rode o `ops e2e` logo em seguida, com o commit anterior pronto para redeploy. O ensaio do Ember 0.5.4
    recusou com o 0.5.3 e passou com o 0.5.4.
- **O CI não publica a API nem a web.** O `ci.yml` só roda `bun run check`; o `mobile.yml` publica o app (EAS Update)
  depois de um CI verde em `main`. A API sai com `bun run ops deploy`. Depois de um merge que muda a API, publique
  logo: o app atualizado chama funções novas. Entre 2026-11-09 e 2026-11-10, as #14–#18 ficaram só no app, e o
  servidor recusava as funções novas.
- **Deploy de 2026-11-10** (Ember 0.5.6, #14–#18: mailboxes pessoais, responder a todos, encaminhar, Enviadas,
  pedidos de acesso). O schema ganhou só as tabelas `personal` e `accessRequests`. Do Ember 0.5.4 ao 0.5.6, nem os
  schemas dos componentes nem o runtime mudaram, por isso não houve ensaio. O shard migrou no deploy. Inventário
  antes e depois: só adição. `ops e2e` passou: entregas em 2–7 s, SPF, DKIM e DMARC `pass`, e as respostas entraram
  nas threads certas.
- **Deploy de 2026-11-11** (Ember 0.7.2, a reforma da UI: #31–#55). O schema ganhou tabelas (`signatures`,
  `drafts`, `savedReplies`, `notificationPrefs`, `sendRequests`; no componente `email`: `tags`, `threadTags`,
  `threadEvents`, `presence`), campos opcionais e índices/agregados novos em `threads`, `messages` e `emails`.
  - Ensaio local antes: `ember dev` em `main` (e5d8897) com o seed, depois o mesmo `.ember/state` aberto pelo código
    final: sem `MigrationRefused`, mesmo usuário e conversas, gravações novas (inbound, tags) ok.
  - Merges dos três stacks (api → web → mobile) com o workflow `Mobile` desligado, para nenhum commit intermediário
    gerar build; depois do CI verde no `main`, `ops deploy`: o shard migrou com backfill dos índices novos (o
    `hasUnread` das conversas antigas é preenchido pelo cron do Ember). Inventário antes e depois: só adição. `ops e2e`
    passou: entregas em 2–6 s, SPF, DKIM e DMARC `pass`, respostas nas threads certas.
  - Web: `ember-mail-web` publicado com a config de produção refeita a partir do Worker no ar (vars, binding `API`,
    custom domain), fora do repositório. Depois, `Mobile` religado e disparado à mão (build novo: widgets, `mail-keys`,
    App Group dos widgets).
  - Não volte o Worker para um build com Ember < 0.7 depois desta migração: corrija para frente.
- **Deploy de 2026-11-17** (Ember 0.8.0, do 0.7.3; o schema do app não mudou).
  - Ensaio local antes: `ember dev` no commit em produção (0.7.3) com o `seed:dev` do mobile, depois o `.ember/state`
    copiado para o commit da 0.8.0. O shard subiu sem recusa, com o mesmo schema e as mesmas conversas, as tabelas
    internas foram para a versão 5, e mensagens novas entraram por cima. O `_jobs` desse estado estava vazio: a
    atualização dessa tabela com jobs pendentes não foi ensaiada.
  - `ops deploy` a partir do commit do PR, antes do merge, para o app novo nunca falar com a API antiga: 26 s, shard
    `global:main` pronto no mesmo schema, sem `migrationError`. Inventário antes e depois: só adição. `ops e2e`
    passou: entregas em 2–5 s, SPF, DKIM e DMARC `pass`, respostas nas threads certas. Nenhuma exceção no log do
    Worker durante o deploy e o e2e.
  - Não exercitado em produção: `ember deploy --preflight`, a checagem de volta de schema com `--allow-schema-rollback`,
    `ember restore` e `ember files orphans`.
- **Deploy de 2026-11-17, o segundo** (Ember 0.8.1, do 0.8.0; só o runtime mudou, sem schema nem tabelas internas).
  - Motivo: o objeto `Auth` deste serviço estava num laço de alarms, cerca de 500 por minuto (uns 32 mil por hora),
    pelo menos desde 2026-11-16 e ainda na 0.7.3. Este serviço usa auth sem sync de perfil (`users:sync`), o journal
    de escritas de usuário nunca era consumido e o alarm se rearmava para uma linha que nunca saía (freecorps/ember#120).
    Não havia erro nem efeito no serviço: só o objeto acordado o tempo todo.
  - `ops deploy` do commit do PR, antes do merge: 25 s, shard `global:main` pronto no mesmo schema. Inventário antes e
    depois: só adição. `ops e2e` passou: entregas em 2–5 s, respostas nas threads certas.
  - Os alarms do `Auth` (invocações por minuto, análise da Cloudflare): cerca de 500 até 22:49 UTC, 281 em 22:50, 1 em
    22:51 e nenhum depois. A instância antiga do objeto ficou cerca de 5 minutos depois do deploy, como no deploy da
    0.8.0.
  - `@freecorps/ember-expo-push` ficou na 0.8.0 de propósito: o código é o mesmo da 0.8.1 e a versão dele entra no
    fingerprint nativo do app, então subir só o número faria um build de iOS novo. Sobe junto com a próxima mudança
    nativa.
- **Deploy de 2026-11-25** (Ember 0.9.0, do 0.8.1; #64: bloqueio por domínio registrável, filtro de spam e
  phishing no hook `onScreen`, faixa de conexão estável no mobile).
  - O schema ganhou as tabelas do filtro (`spamTokens`, `spamTrained`, `spamReputation`, `spamDomains`). O componente
    de email ganhou `messages.spam.{category,score,signals}` (só amplia), `emails.threadMessageId`, o índice
    `emails.by_claim` (backfill em etapas), `presence.by_expires` e a tabela `maintenance`. O índice
    `threads.unread`, sem leitor, saiu. O push ganhou `pendingReceipts` e `receiptsDrain`.
  - Ensaio com `ember deploy --preflight --env prod` (o runtime no ar era 0.8.1): `global:main` aceitaria, 11 passos
    e 1 backfill em etapas, nenhuma recusa.
  - `ops deploy` do commit do PR, antes do merge: 28 s, shard `global:main` pronto no schema novo, sem
    `migrationError`. Inventário antes e depois: só adição. `ops e2e` passou: entregas em 2–5 s, SPF, DKIM e DMARC
    `pass`, respostas nas threads certas.
  - Web: `ember-mail-web` republicado com a config de produção (`web-wrangler.json`, fora do repositório), conferida
    antes contra o Worker no ar (bindings, var, data de compatibilidade e domínio iguais).
  - `@freecorps/ember-expo-push` subiu junto para a 0.9.0: o fingerprint nativo muda e o workflow `Mobile` faz um build
    novo (TestFlight) em vez de um EAS Update.
  - O filtro decide antes de guardar a mensagem: uma mensagem que ele pontua como spam nasce no Spam, sem auto-resposta
    nem push, e o aviso da conversa diz o porquê. Para desligar sem deploy de código: `SPAM_FILTER=off` (ou
    `SPAM_LOOKUPS=off` para não consultar o resolvedor de segurança da Cloudflare nem o RDAP) nas variáveis do Worker.
- **Ember 0.10.0** (do 0.9.0; Better Auth 1.7.29; publicado junto com o 0.11.0 em 2026-12-18, abaixo). O que muda para quem opera:
  - O componente de email passa a gravar o email uma vez só (com o job) e torna esparsos os índices de campos
    opcionais (chave de idempotência, id do provedor, thread, adiamento): eles são refeitos com backfill depois do
    deploy. Até o backfill acabar, o componente responde pelos outros índices, mas a lista de adiados fica incompleta.
    Ensaie com `ember deploy --preflight --env prod` e publique com `--wait` (ou acompanhe o shard até ficar pronto)
    antes do `ops e2e`.
  - `@freecorps/ember-expo-push` sobe para a 0.10.0: o fingerprint nativo muda e o workflow `Mobile` faz um build
    novo (TestFlight) em vez de um EAS Update.
  - As entregas de webhook também nascem numa escrita só (`insert` com callback, novo no 0.10).
  - `defineApp({ env })` declara os segredos de push (`APNS_KEY`, `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_TOPIC`,
    `FCM_SERVICE_ACCOUNT`) como obrigatórios: o deploy para se faltar um no Worker (o `APNS_TOPIC` vem do
    `ember.json`). Prod tem todos. Um deploy do env `dev`, que não tem chaves de push, precisa de
    `--allow-missing-env`.
  - Componente novo `audit` (`@freecorps/ember-audit`, triggers em `apps/api/ember/triggers.ts`): uma linha por
    mudança em `members`, `personal`, `apiKeys`, `domains` e `webhooks`, com quem fez (o usuário logado, ou `system`
    para a API HTTP, jobs e crons). Hash de chave e segredo de webhook ficam `[redacted]`. As linhas ficam 90 dias no
    shard e depois vão para o bucket de arquivos (`audit/…ndjson.gz`) pelo cron diário do componente (03:00 UTC). Lê-se
    na tela "Audit log" do painel. O deploy cria as tabelas do componente (só adição).
  - Cron novo `push-devices` (05:15 UTC): apaga aparelhos de push que não se registram há 60 dias. O app registra a
    cada abertura e o componente renova o `updatedAt` uma vez por dia.
  - A API HTTP lê o corpo até 1 MiB (40 MiB em `POST /emails` e `/emails/batch`): acima disso responde 413
    `payload_too_large` sem rodar nada.
  - Web: as abas compartilham um socket (`multiTab`), frames grandes vêm comprimidos (`zframe`, um pouco de CPU do
    shard) e cada sessão manda latência real (RUM) para `/api/_ember/rum`. O runtime grava só no Analytics Engine,
    sem dado pessoal. `EMBER_RUM=0` no Worker desliga.
- **Deploy de 2026-12-18** (Ember 0.11.0, do 0.9.0 em produção: inclui as mudanças do 0.10.0 acima; #65 e #68).
  - Ensaio com `ember deploy --preflight --env prod` (runtime no ar 0.9.0): `global:main` aceitaria, 19 passos e
    8 backfills de índice em etapas (índices esparsos do email, `rateLimits.by_expires`, índices de `push$devices`),
    tabelas novas do `audit` e do rate limit do email, nenhuma recusa.
  - `ops deploy` do commit da PR, antes do merge: 42 s, shard `global:main` pronto no schema novo, backfills já
    concluídos (`staged` vazio), sem `migrationError`. Inventário antes e depois: só adição. `ops e2e` passou:
    entregas em 2–4 s, SPF, DKIM e DMARC `pass`, respostas nas threads certas.
  - Os Cron Triggers do Worker deixaram de ser `* * * * *`: o CLI 0.11 calcula os minutos em que algum cron vence
    (`cronTriggers`), e o `lib:sweep` do email virou job, sem cron. O único cron do componente é o `maintain` diário.
  - Web: `ember-mail-web` republicado do mesmo commit com a config de produção (`web-wrangler.json`, fora do
    repositório), conferida antes contra o Worker no ar (var, binding `API`, data de compatibilidade iguais).
  - `ember-dashboard` republicado com o CLI 0.11.0 (`ember dashboard deploy`), que ligou também `ember-prunae-prod`
    (sem token admin: só métricas dela).
- **Deploy de 2026-12-30** (#105: caixas silenciosas e o `e2e` que não notifica ninguém; Ember 0.12.3, sem mudança).
  - Ensaio com `ember deploy --preflight --env prod`: `global:main` aceitaria, 1 passo (a tabela `quietMailboxes`). Num
    checkout sem deploy anterior, o comando pede `--url https://<url do serviço>` e `CLOUDFLARE_ACCOUNT_ID`.
  - `ops deploy` do `main`: 20 s, shard pronto no schema novo, sem `migrationError`. Inventário antes e depois: só
    adição. O `e2e` novo criou `teste-a@` e `teste-b@` já silenciosas e passou: entregas em 2–3 s, SPF, DKIM e DMARC
    `pass`, respostas nas threads certas, conversas apagadas no fim.
- **Segundo deploy de 2026-12-30** (#107: caixas efêmeras, API e a permissão da chave na web; Ember 0.12.3, sem mudança).
  - Preflight: `global:main` aceitaria, 3 passos (as tabelas `ephemeralInboxes`, `ephemeralMessages` e
    `ephemeralAdmitted`). `ops deploy` do `main`: 41 s, shard pronto no schema novo. Inventário: só adição. `e2e`: ok.
  - Prova com email real, de `teste-a@` para uma caixa nova: chegou em 2,6 s com o link e o código, SPF, DKIM e DMARC
    `pass`. O token da caixa e a chave `ephemeral` não abriram nenhuma outra rota testada, e nada apareceu na busca nem na
    lista de caixas. Depois de apagada, a leitura deu 404 e um email atrasado voltou com bounce. Chave, caixa e
    supressão da prova foram apagadas.
  - Web: `ember-mail-web` republicado do mesmo commit com a config de produção (`web-wrangler.json`, fora do
    repositório), conferida antes contra o Worker no ar.
- **Terceiro deploy de 2026-12-30** (#109: MCP das caixas efêmeras em `POST /mcp`; Ember 0.12.3, sem mudança).
  - Preflight: 2 passos (as tabelas `rateLimit$rateLimits` e `rateLimit$gc`, do limite de chamadas). `ops deploy` do
    `main`: 30 s, sem `migrationError`. Inventário: só adição. `e2e`: ok.
  - Prova com os clientes MCP oficiais (`@modelcontextprotocol/sdk` 1.x e `@modelcontextprotocol/client` 2.x na revisão
    2026-07-28): cada um criou uma caixa, recebeu um email real de `teste-a@` em 3 a 4 s, com o link e o código, e a
    apagou. A chave da prova foi revogada e passou a receber 401.
  - A web não mudou.
- **Quarto deploy de 2026-12-30** (#112: Ember 0.12.3 → 0.13.5; caixa efêmera vencida, apagada ou cheia recusa todo email).
  - Preflight: 1 passo (a tabela `email$sensitive`, vazia). `ops deploy` do `main`: 52 s, shard pronto no schema novo, sem
    `migrationError`. Inventário: só adição. `e2e`: ok.
  - Prova das caixas efêmeras por HTTP e por MCP: ok. Com uma regra de "permitir" para `teste-a@`, o email atrasado dele
    voltou com bounce e não entrou em nenhuma caixa. A chave, a caixa, a regra e a supressão da prova foram apagadas.
  - Web: `ember-mail-web` republicado do mesmo commit, porque parte da correção de segurança do Ember 0.12.3 fica no
    cliente. O app sai pelo `mobile.yml`, sem build nativo (`ember-expo-push` continua em 0.12.3).
  - **Para voltar ao 0.12:** o `ops deploy` do commit anterior deve parar na checagem de volta de schema (a tabela nova).
    Em `apps/api`, no commit 284d28b, com `bun install` feito e as variáveis da Cloudflare, rode
    `EMBER_ADMIN_TOKEN="$(security find-generic-password -a ember -s ember-mail-prod-admin -w)" bunx ember deploy --env prod --wait --allow-schema-rollback`.
    Isso só vale enquanto o `defineApp` tiver `storage: { compactFormat: 3 }`: sem ele, as tabelas novas passam a um
    formato que o 0.12 recusa. A ida e a volta foram ensaiadas localmente, com poucos dados. Tire o `compactFormat` num
    deploy seguinte, quando o 0.13 tiver rodado sem problema.
  - `ember deploy` sem `--env` agora é recusado, porque o `ember.json` tem mais de um ambiente. O script `deploy` de
    `apps/api` saiu: a produção é publicada pelo `ops deploy`.
- **Quinto deploy de 2026-12-30** (a pilha #69–#96, 27 PRs: privacidade das caixas pessoais, ações em lote, busca com
  operadores, favoritas, menções, auditoria, formatação e bloqueio do app; o que mudou está em `docs/implementacao.md`).
  - Ordem: API, publicada do topo da pilha (`e551746`); merge da pilha (a `main` ficou com o mesmo conteúdo); web. O app
    novo depende da API nova, e o `mobile.yml` publica sozinho depois do merge: a API sempre vai antes.
  - Preflight: 5 passos (as tabelas `deliveryMarkers`, `bookmarks` e `trainingQueue`, vazias, e o índice
    `drafts.by_thread` recriado). `ops deploy`: 25 s, shard pronto. Inventário: só adição.
  - `e2e`: a primeira execução, segundos depois do deploy, parou em `Function admin:writeMailbox not found` (404), antes
    de enviar qualquer mensagem. A função é nova; a explicação provável é um pedido atendido pela instância anterior
    durante a troca. A segunda, menos de um minuto depois, passou inteira. Se acontecer de novo, espere um minuto e
    rode outra vez; se continuar, é outro problema.
  - Prova das caixas efêmeras por HTTP e por MCP: ok. Web: `ember-mail-web` republicado, HTML no ar igual ao do build.
  - **Para voltar:** o caminho é o do quarto deploy, a partir do commit 5dbaac3. A volta com as tabelas e o índice desta
    pilha não foi ensaiada: rode antes o preflight desse commit.
- **Sexto deploy de 2026-12-30** (#118, #119, #120, #123 e #125: editar uma mensagem agendada com arquivos grandes ou de
  colegas, conteúdo coberto no seletor de apps, rascunhos que não se perdem, build de release do Android; SDK 0.4.0).
  - Ordem: API, publicada da branch do #118 antes do merge; os cinco PRs de uma vez (um só build do app, porque o #119 e
    o #125 mudam o código nativo); web; SDK.
  - Preflight aceito, `ops deploy` em 28 s, shard pronto, inventário só com adição, `e2e` ok. A API não mudou entre esse
    deploy e o merge. Web: `ember-mail-web` republicado, HTML e arquivos no ar iguais aos do build.
  - SDK: a tag `sdk-v0.4.0` publicou `@freecorps/mail-sdk` pelo `sdk-release.yml`.
  - App: 1.1.0 (38) no TestFlight, compilado num Mac com `eas build --local`: o GitHub não conseguiu uma máquina `xcode-27`.
    Um build feito à mão não deixa a marca do `mobile.yml`, então ele tenta outro build no próximo push
    da `main`, mesmo que seja só de documentação: cancele essa execução se o app não mudou.
  - **Para voltar:** a API volta ao commit do quinto deploy (`e551746`), sem mudança de schema a desfazer. Um app novo
    com a API antiga não consegue salvar a edição de uma mensagem agendada que leva arquivos de um colega.
- **Ember 0.11.0** (do 0.10.0). Se partir do 0.9.0, valem também os passos do 0.10.0 acima.
  - O Worker pode responder a `/api/auth/token` e `/api/auth/get-session` com uma autorização temporária
    vinculada à sessão (grant). A web a recebe num cookie HttpOnly e o app a mantém em memória.
    O Worker aceita dados de revogação com até 2 s de idade (`feedMaxAge`). Com a margem de relógio de 1 s
    do Ember, ainda pode renovar uma sessão por até 3 s após a revogação. O JWT continua com validade de
    5 minutos. O Mail continua conferindo o acesso às caixas na tabela `members`.
  - Se o shard recusar um JWT por revogação, o cliente pede outro diretamente ao Durable Object de Auth
    (`x-ember-grant: none`). Para voltar a consultar o Auth em toda renovação, troque o modo de `refresh`
    para `"do"` em `apps/api/ember/auth.config.ts` e publique a API.
  - O Ember aplica os limites de requisições do Better Auth em produção. Tentativas repetidas de login
    podem receber HTTP 429. As rotas de renovação acima ficam fora do limite padrão.
  - A versão fixa de `@freecorps/ember-expo-push` agora é 0.11.0. A mudança do fingerprint exige novo
    build nativo pelo workflow `Mobile`.
- **Ember 0.8.0** (em produção desde o deploy de 2026-11-17, acima). O que muda para quem opera:
  - **O primeiro boot do shard na 0.8.0 atualiza as tabelas internas do runtime** (versão 4 → 5: `_jobs.scheduled_at`,
    e jobs encerrados passam a ficar guardados). O bookmark `deploy:<versão>` desse deploy é tirado antes dessa
    atualização.
  - **Não volte o Worker para um build com Ember < 0.8 depois desse deploy.** O guard que recusa tabelas internas mais
    novas (`RuntimeSchemaTooNew`) só existe da 0.8.0 em diante: um runtime 0.7.x rodaria em silêncio sobre as tabelas
    já atualizadas. Corrija para frente. Se o código tiver mesmo de voltar, restaure o shard junto, para o
    `deploy:<versão>` do deploy da 0.8.0 (`ember restore --shard global:main --to deploy:<versão>`), o que descarta
    o que foi gravado depois dele.
  - **Ensaio da migração:** a partir da 0.8.0 existe `ember deploy --preflight --env prod`, que pergunta ao shard no ar
    o que o planejador faria com o schema novo e não grava nem sobe nada. Ele substitui o ensaio local com
    `.ember/state` descrito acima, com uma exceção: o runtime no ar precisa já ser 0.8.0 para responder. No deploy
    que leva o serviço da 0.7.3 para a 0.8.0 o preflight responde "runtime too old", e o ensaio local continua sendo
    o caminho.
  - **Volta de schema:** `ember deploy` agora para antes de subir quando o schema do app é um que este ambiente já
    deixou por um mais novo, e só segue com `--allow-schema-rollback`. O redeploy do commit anterior depois de um
    deploy recusado (o que foi feito em 2026-11-09) cai nessa checagem, porque o deploy recusado fica registrado no
    histórico: ali a flag é o caminho, já que o shard recusou a migração e continuou no schema antigo. Em qualquer
    outro caso, leia o custo que a mensagem descreve antes de usá-la.
  - **Shard recusado:** um shard com migração recusada não roda mais nada (nem jobs de action pela fila, nem action
    com token), em vez de continuar rodando parte das coisas com o schema antigo.
  - **CLI:** `--url http://` para outra máquina é recusado nos comandos que mandam o admin token
    (`EMBER_ALLOW_INSECURE_HTTP=1` é a saída explícita). `ember files orphans` lista objetos do R2 sem linha de
    arquivo; só apaga com `--delete`.
- **Troca do MX do apex, 2026-11-10** (`freecorps.com.br` saiu do Openship; o conteúdo de lá não foi importado):
  1. API publicada com o catch-all (#20, Ember 0.5.7) e mailbox `geral` criada com `catch_all: true`.
  2. Com um token da API da Cloudflare (DNS Edit + Email Routing Rules Edit na zona; o login OAuth do wrangler não
     edita DNS): os MX `route1–3` e o SPF do Email Routing entraram **antes** de sair o MX `mail.freecorps.com.br` e
     o SPF do Openship; os registros A/AAAA de `mail.freecorps.com.br` saíram.
  3. O status do apex ficou `unlocked` (registros certos, mas não travados), e o onboarding só aceita `ready`.
     `POST /zones/{zona}/email/routing/enable` travou os registros e deixou `ready`. (`POST /email/routing/dns`
     com o nome do apex é recusado: aceita só subdomínio.)
  4. `bun run domains add freecorps.com.br`: regras de `heitor@`, `wolf.stievano@`, `geral@` e catch-all → Worker;
     status `verified`.
  5. `mail.freecorps.com.br` virou custom domain do `ember-mail-web` (`PUT /accounts/{conta}/workers/domains`, com o
     login do wrangler; o token de DNS não tinha permissão de Workers).
  6. Prova: envios de `support@atendimento` para `heitor@`, `wolf.stievano@` e `contato@` saíram sem bounce, e o
     de `contato@` entrou em `geral@`. Inventário antes e depois: só as mudanças acima.
  - Para voltar ao Openship: recoloque o MX `10 mail.freecorps.com.br`, o SPF antigo e o A/AAAA de
    `mail.freecorps.com.br` (o IP está no snapshot `antes-mx`), e tire o custom domain do `ember-mail-web`.
- **Ember 0.7 (#45):** no primeiro deploy, as conversas de antes do 0.7 ainda não têm `hasUnread`. Elas ficam fora da
  visão "Não lidas" e das contagens de conversas não lidas até a primeira rodada do cron `lib:maintain` do componente
  de email (até 10 min depois do deploy). As outras listas e contagens já saem certas. Desde então,
  `GET /inbox/threads` deixa de fora as conversas adiadas (`snoozed=true` lista só elas), e as contagens de
  `GET /inbox/mailboxes` também (`snoozed` conta as adiadas).
- Logs: `bunx ember logs --env prod` (em `apps/api`).

## Domínios

- Para adicionar ou remover um domínio da máquina do operador, sem token da Cloudflare no Worker:

  ```sh
  cd apps/api
  ADMIN="$(security find-generic-password -a ember -s ember-mail-prod-admin -w)"
  EMBER_ADMIN_TOKEN="$ADMIN" bun run domains add novo.freecorps.com.br --url https://<url do serviço> [--enable-routing]
  EMBER_ADMIN_TOKEN="$ADMIN" bun run domains remove novo.freecorps.com.br --url https://<url do serviço>
  unset ADMIN
  ```

- O onboarding usa `@freecorps/ember-email/cloudflare` (Ember). Ele é idempotente: rode de novo até `verified`. Um
  domínio novo de envio leva 1–2 min para aceitar mensagens.
- `--enable-routing` cria um subdomínio de roteamento. **Não há API para removê-lo**: o único `DELETE` desliga o Email
  Routing da zona inteira, então a remoção é feita no dashboard.
- O onboarding nunca muda uma regra de roteamento que aponta para outro destino.

## Para apagar

Ordem: tudo que o onboarding criou → o Worker e o que é dele → o resto. Antes de começar, rode
`bun run ops inventory antes-de-apagar`.

1. **Regras de Email Routing** (zona `freecorps.com.br` → Email → Email Routing → Routing rules):
   - `support@atendimento.freecorps.com.br` → Worker `ember-mail-prod`
   - `privacy@atendimento.freecorps.com.br` → Worker `ember-mail-prod`

   (`bun run domains remove atendimento.freecorps.com.br --url ...` apaga as regras, a assinatura e o domínio de
   envio pelos ids guardados, e depois o registro no serviço.)
   Para o apex: `bun run domains remove freecorps.com.br --url ...` apaga o domínio de envio `freecorps.com.br`, a
   assinatura dele e as regras que o onboarding criou nesse domínio, e desliga o catch-all da zona (volta a
   desligado/`drop`).
   **Antes disso, decida para onde vai o email do apex.** O MX e o SPF do apex são do Email Routing (`route1–3`), e
   sem as regras o domínio inteiro deixa de receber. Aponte o MX para o novo servidor (ou o do Openship, que está no
   snapshot `antes-mx`) **antes** de apagar as regras, e troque o SPF junto.
2. **Assinaturas de eventos** `ember-mail-prod-email-events atendimento.freecorps.com.br` e
   `ember-mail-prod-email-events freecorps.com.br` (conta → Event subscriptions).
3. **Domínios de envio** `atendimento.freecorps.com.br` e `freecorps.com.br` no Email Sending. Apagar um domínio
   remove os registros gerenciados dele (`cf-bounce` MX/SPF, DKIM; no subdomínio, também o DMARC). O DMARC do apex
   (`_dmarc.freecorps.com.br`) não é da Cloudflare e fica. Confira com `dig` depois.
4. **Subdomínio de roteamento** `atendimento.freecorps.com.br` (Email Routing → Settings → Subdomains). Só pelo
   dashboard. **Não** use `DELETE /email/routing/dns`: ele desliga o Email Routing da zona inteira, incluindo o apex
   (`heitor@`, `wolf.stievano@`, `geral@` e o catch-all) e `nfe.freecorps.com.br`.
5. **Worker** `ember-mail-prod`, com os Durable Objects `Shard`/`System` (e `Auth`, se já publicado), os dados deles,
   os segredos e o cron. Use `bunx ember destroy --env prod --yes` em `apps/api`. Ele desliga o Worker das filas e
   apaga também:
   - a fila `ember-mail-prod-email-events`;
   - a fila `ember-mail-prod-files` e a notificação de eventos do R2;
   - o bucket, só se estiver vazio.
   Depois apague o **Worker web** `ember-mail-web`: `bunx wrangler delete --name ember-mail-web` (em `apps/web`). Ele
   só tem assets e o binding `API`; não tem dados nem segredos. Apagar o Worker tira o custom domain
   `mail.freecorps.com.br` (e o registro DNS dele); recrie o nome se ele for servir outra coisa.
6. **Bucket R2** `ember-mail-prod`: esvazie (tem `.eml` e anexos; exporte antes se precisar) e apague, se o
   `destroy` não apagou.
7. **Queues** `ember-mail-prod-email-events` e `ember-mail-prod-files`, se sobrarem.
8. **D1** `ember-registry`: só se nenhum outro projeto Ember da conta usar. Hoje só existe o `mail`, mas confira
   `bunx ember projects ls`. Se outros usarem, deixe; a linha do projeto `mail` é histórico.
9. **Keychain:** `security delete-generic-password -a ember -s ember-mail-prod-admin`.

Depois de apagar, rode `bun run ops inventory depois-de-apagar` e
`bun run ops diff antes-de-apagar depois-de-apagar`. Só os itens acima podem ter sumido. As regras e os subdomínios de
`nfe.freecorps.com.br` e os outros domínios de envio (`brigade`, `validacao.fiscal`, `nfe`) continuam iguais; o MX e o
SPF do apex mudam só se você os trocou no passo 1.
