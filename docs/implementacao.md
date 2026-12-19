# Revisão da inbox

A [stack de PRs](https://github.com/freecorps/mail/stack/71) reúne mudanças no produto. Este documento descreve
o resultado combinado no topo da stack. Uma correção em um PR posterior pode alterar o comportamento de uma camada
anterior. A publicação em produção e a distribuição dos apps são etapas separadas.

## Como revisar

| Frente | Onde começar | Comportamento esperado |
|---|---|---|
| Privacidade | [HTTP](../apps/api/ember/http.ts), [chaves](../apps/api/ember/keys.ts), [testes](../apps/api/test/mail.test.ts) | O projeto interno de uma caixa pessoal fica fora das listagens, detalhes, eventos e cancelamentos por chave, inclusive com acesso total. O prefixo `mailbox:` é reservado. |
| Sessão | [Web](../apps/web/src/App.tsx), [celular](../apps/mobile/src/session.tsx) | Cada conta web tem conexão e coordenação entre abas próprias. A troca recarrega a aplicação. A saída explícita no celular limpa a réplica, anexos em cache, encaminhamentos agendados locais, remetentes de confiança e ações pendentes. |
| Envio | [Inbox](../apps/api/ember/inbox.ts), [compositor](../apps/api/ember/composer.ts), [fila](../packages/core/src/outbox.ts) | Um identificador acompanha o envio nas retentativas. Editar um agendamento mantém o original até a substituição em uma transação. A resposta usa o contato da conversa e preserva a lista exata de cópias. |
| Desempenho | [Spam](../apps/api/ember/spam.ts), [notificações](../apps/api/ember/support.ts), [núcleo comum](../packages/core/src) | Treino de palavras em segundo plano, marcadores de entrega, contagens restritas às caixas dos destinatários, projeção de contatos, relógios compartilhados na web e redução de atualizações de listas no celular. |
| Triagem | [Web](../apps/web/src/features/Inbox.tsx), [celular](../apps/mobile/src/screens/HomeScreen.tsx) | Rascunhos, agendados, enviados, spam, sem responsável, favoritos e fixados. Favoritos e fixados são privados e têm listas próprias. Notas podem mencionar colegas com acesso, sem incluir o texto no aviso. |
| Administração e SDK | [Console](../apps/api/ember/console.ts), [SDK](../packages/sdk), [app](../apps/mobile/src/app) | Auditoria no console, aprovação de pedidos no celular, filtros HTTP, opções de requisição no cliente e exclusão de conversa. |

## Decisões que afetam o uso

- **Exclusão definitiva.** A API aceita lotes de até 300 conversas para status, atribuição, leitura, etiqueta,
  adiamento e exclusão. Um item sem permissão interrompe a transação. O botão de desfazer arquivamento restaura
  o status anterior. Ele não recupera uma conversa excluída.
- **Anexos e prazos.** O total de arquivos que cabem como anexos é 10 MiB. O excedente vira link que expira
  sete dias após sua criação. Se houver links, o envio pode ser agendado com até seis dias de antecedência.
  A validade restante no horário previsto é de pelo menos um dia. Um atraso na entrega reduz esse intervalo.
  O servidor confere os tamanhos. Na web, a edição do agendamento preserva os destinatários e os arquivos.
- **Desfazer envio.** A fila web vive na memória. Ao sair da página, o navegador pode exibir um aviso e o app
  tenta despachar a fila. Fechar o processo pode interromper essa tentativa. A saída da conta cancela a fila local.
- **Conteúdo.** Texto simples tem limite de 50 mil caracteres e o HTML de 200 mil. No celular, a formatação
  opcional usa `**negrito**`, `_itálico_`, linhas começando com `- ` e links HTTPS. O texto simples preserva a marcação.
  Editar o texto de um rascunho com HTML externo ao editor móvel pode remover a formatação. Assinaturas com esse
  HTML ficam disponíveis para edição na web.
- **Leitura.** Ambos os clientes mostram autenticação do remetente, avisos de truncamento e acesso temporário
  ao original .eml quando disponível. Autorizar imagens remotas permite que o servidor de origem veja a conexão.
  A opção de escurecer HTML na web usa um filtro visual. A impressão usa a versão em texto.
- **Notificações.** A web avisa com uma aba aberta e permissão local. As preferências de push por caixa são
  do membro. A menção `@[Nome]` exige nome único e respeita as caixas silenciadas. O sistema operacional pode
  limitar o número de ações exibidas em uma notificação.
- **Proteção local.** A autenticação ao voltar do segundo plano é opcional por conta e dispositivo. O sistema
  pode oferecer o código do aparelho. Esse bloqueio protege a interface do app. Notificações, extensões e dados
  já exportados têm controles próprios. Voltar da câmera também pode exigir autenticação.
- **Limites de uso.** Pedidos de acesso têm taxa de seis por hora por usuário, URLs de upload de 60 por minuto
  por usuário e chaves inválidas de 30 por minuto por IP quando identificado. A verificação da chave precede
  a contabilização da falha.

## Busca e atalhos

A busca simples retorna até 50 ocorrências entre as caixas permitidas. A busca com operadores percorre caixas
e, em cada caixa, conversas ativas e adiadas em intervalos separados. Analisa até 16 conversas por página.
A ordem por data vale dentro da página. Uma página sem correspondências pode ter continuação.

| Consulta | O que seleciona |
|---|---|
| `from:ana@example.org has:attachment` | Mensagens de Ana com anexo, sem contar imagens embutidas com identificador de conteúdo |
| `to:suporte@example.org direction:inbound` | Mensagens recebidas com esse endereço em Para ou Cc |
| `status:open assignee:none is:unread` | Conversas abertas sem responsável e com mensagens não lidas |
| `assignee:me tag:"Pedido urgente"` | Conversas atribuídas a mim com a etiqueta indicada |
| `after:2026-01-01 before:2026-02-01 fatura` | Termo no mês de janeiro em UTC, com início inclusivo e fim exclusivo |

Na conversa web, **R** responde, **Shift+R** inclui os demais participantes, **F** encaminha a última mensagem
que não seja uma nota e **A** abre a atribuição em caixas compartilhadas. **?** abre a lista de atalhos.

## Validação e publicação

1. Na raiz, rode `bun install --frozen-lockfile` e `bun run check`. O segundo comando gera os tipos da API,
   verifica TypeScript, formatação e lint, executa testes e cria o build web.
2. Em `apps/mobile`, confira os bundles com `bunx expo export --platform ios --platform android`.
   Câmera, galeria e autenticação local exigem um **novo build nativo**. Um bundle JavaScript sozinho não
   valida módulos, permissões ou comportamento do sistema.
3. Antes de promover a versão, valide em ambiente de desenvolvimento a troca de conta em duas abas, o cancelamento
   de um agendamento já alterado, uma operação em lote com acesso revogado e uma resposta com Cc diferente do
   último email. Use apenas mensagens de teste.
4. Em aparelhos, valide VoiceOver e TalkBack em mensagens longas com links, bloqueio ao retornar da câmera,
   notificações com caixa silenciada, prazo do Desfazer e edição offline. O [guia móvel](../apps/mobile/README.md)
   descreve a massa de dados de desenvolvimento para listas grandes.
5. Para uma publicação autorizada, revise o [schema](../apps/api/ember/schema.ts) e a
   [configuração dos componentes](../apps/api/ember/ember.config.ts). Disponibilize as funções da API antes
   dos novos clientes. Preserve a mesma origem na web. Consulte o [guia operacional](operations.md).

## Itens da análise ainda em aberto

| Área | Trabalho restante |
|---|---|
| Componente de email | Lixeira com retenção e restauração, mover, mesclar e separar conversas, envio de imagens por CID no compositor da inbox, assinatura de links no disparo, paginação nativa da busca textual e índice leve de contatos. As primitivas devem entrar no Ember e ser publicadas antes de atualizar a dependência. |
| Serviço e operação | Limite de taxa para buscas reativas, regras de roteamento e SLA, respostas automáticas, edição e arquivos em notas, novos eventos de webhook, proxy de imagens, descadastro em um clique e exportação em lote. Ainda há consultas por caixa e leituras de compatibilidade para entregas antigas. |
| Conta | Recuperação de senha, segundo fator, passkeys, login por provedor e sincronização completa de tema, densidade e remetentes confiáveis. A gestão web atual cobre nome de exibição, troca de senha e sessões. |
| Web | Push com a aba fechada, visualizador de PDF, baixar todos os anexos, trocar o contato principal de uma resposta, responder a uma mensagem antiga específica e concluir a divisão dos componentes maiores. |
| Mobile | Compartilhamento a partir de outros apps, integração com busca e atalhos do sistema, atualização de widgets com app fechado, teclado físico no Android, revisão de gestos, diálogos Material e navegação de retorno. |
| Qualidade | Concluir a unificação de contratos e atualizações otimistas, ampliar os erros tipados, medir latência, consumo de memória, fluidez e Web Vitals em condições comparáveis e executar a validação nativa. |
