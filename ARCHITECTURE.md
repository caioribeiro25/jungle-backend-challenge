# Arquitetura

Este documento registra as decisões, os trade-offs e as limitações do Wagering Processor. O princípio que guia tudo: **as invariantes financeiras são garantidas pelo banco de dados e pelo desenho das classes — não pela disciplina de quem escreve o código nem por estado em memória.** Por isso o sistema é correto com uma ou com N instâncias.

## Sumário
1. [Visão geral e camadas](#1-visão-geral-e-camadas)
2. [ORM e estratégia transacional](#2-orm-e-estratégia-transacional)
3. [Money](#3-money)
4. [Modelo de domínio e transições](#4-modelo-de-domínio-e-transições)
5. [Regras de negócio e interpretações](#5-regras-de-negócio-e-interpretações)
6. [Concorrência](#6-concorrência)
7. [Taxonomia de falhas](#7-taxonomia-de-falhas)
8. [Garantias no schema](#8-garantias-no-schema)
9. [Idempotência](#9-idempotência)
10. [Processamento por SQS](#10-processamento-por-sqs)
11. [Transactional Outbox](#11-transactional-outbox)
12. [Referências fora de ordem](#12-referências-fora-de-ordem)
13. [API HTTP](#13-api-http)
14. [Autenticação (não implementada)](#14-autenticação-não-implementada)
15. [Observabilidade](#15-observabilidade)
16. [Estratégia de testes](#16-estratégia-de-testes)
17. [Trade-offs e limitações](#17-trade-offs-e-limitações)

---

## 1. Visão geral e camadas

Arquitetura hexagonal (portas e adaptadores). A dependência aponta para dentro.

```
        HTTP (NestJS)        SQS consumer        workers (outbox, pending-reference)
              │                    │                       │
              └───────── mesmo caso de uso ────────────────┘
                                   ▼
   application/   casos de uso · portas (interfaces) · consultas · hash canônico
                                   ▼
   domain/        Money · Wallet · WalletLedgerEntry · WagerTransaction · WagerSettlement
                  IntegrationEvent · OutboxMessage · InboxMessage        (sem ORM, sem Nest)
                                   ▲
   infrastructure/ MikroORM (records, mappers, repositórios, migrations) · SQS · pino · Prometheus
```

- **Domínio** puro: construtores privados, factories `create`/`open`/`rehydrate`, nenhuma dependência de framework. Ids e horário entram por parâmetro → determinístico.
- **Aplicação** orquestra: abre a transação, trava, busca, chama o domínio, registra. Conhece só interfaces (`TransactionManager`, `*Repository`, `EventPublisher`, `Clock`, `IdGenerator`, `Logger`, `WageringMetrics`).
- **Infraestrutura** implementa as portas.
- **`composition.ts`** é a raiz de composição: o único lugar que conhece as classes concretas. O Nest cuida só de HTTP (rotas, guard, filtro de erros); os objetos chegam prontos.
- **Um processo, vários papéis** (`ROLES`): API, consumidor, publicador da outbox e worker de pendências podem rodar juntos ou escalar separadamente.

## 2. ORM e estratégia transacional

**MikroORM 7** (preferencial no enunciado), pelos recursos explícitos de Unit of Work, Identity Map, `em.transactional()` e `LockMode`.

| Decisão | Justificativa |
|---|---|
| **Records + mappers**, não o domínio mapeado direto | O enunciado proíbe o domínio de depender do ORM. E o ORM hidrata objetos sem passar pelo construtor, contornando invariantes. O mapper usa `rehydrate`. Custo: uma classe de mapeamento por agregado. |
| `EntitySchema` (sem decorators) | Records são estruturas simples; nada de metadata de runtime. |
| `em.fork().transactional(...)` por operação | Identity Map isolado por operação; BEGIN → flush → COMMIT, ou ROLLBACK se lançar. |
| Unit of Work | Repositórios só registram (`persist`, alterações em records); o SQL sai no flush, no commit. Wallet, transação, lançamento, inbox e outbox na **mesma transação SQL**. |
| Identity Map | `save(wallet)` reaproveita o record carregado no lock — sem novo `SELECT`; o UoW emite um `UPDATE` só das colunas alteradas. |
| `LockMode.PESSIMISTIC_WRITE` | `SELECT … FOR UPDATE` na linha da wallet (ver §6). |
| `SET LOCAL lock_timeout` | Wallet muito disputada → erro transitório (503 / retry da fila) em vez de espera indefinida. |
| FKs entre tabelas `DEFERRABLE INITIALLY DEFERRED` | A ordem dos INSERTs no flush é decisão do ORM; verificada no COMMIT, a ordem não importa. |
| Tradução de erros | `UniqueConstraintViolation` → `ConcurrencyConflictError` (retry limitado); SQLSTATE `55P03`, `40P01`, `40001`, `08xxx` → `TransientInfrastructureError`. A aplicação nunca vê classes do MikroORM. |
| Migrations escritas à mão, lista explícita | Constraints compostas, índices parciais e triggers são parte do que se avalia; geradores de ORM não produzem isso. Cada migration tem `up`/`down` (teste de reversibilidade). |
| SQL explícito onde o query builder atrapalha | `claimDue` da outbox (advisory lock + ordem) e a reconciliação (um único snapshot). |

## 3. Money

- `decimal.js` isolado (`Decimal.clone({ precision: 40 })`) — nunca `number`. Precisão ≫ `NUMERIC(19,2)`: soma e subtração são exatas.
- **Entrada estrita**: exatamente 2 casas, sem sinal, sem zeros à esquerda, sem notação científica, até 17 dígitos inteiros (`^(0|[1-9]\d{0,16})\.\d{2}$`). Cada valor tem **uma única** forma textual — isso protege o hash de idempotência (`"25.5"` vs `"25.50"` nunca colidem).
- `from()` recusa negativos (contratos de entrada); `subtract`/`negate` podem produzir negativos para uso interno (diferença da reconciliação). Quem impede saldo negativo é a `Wallet` + `CHECK`.
- Nunca arredonda: `"10.005"` é rejeitado, não vira `"10.01"`.
- Imutável (`Object.freeze`), conflito de moeda lança `CurrencyMismatchError`, `-0` normalizado para `"0.00"`.
- **Persistência**: `NUMERIC(19,2)` + coluna `char(3)` de moeda. O driver `pg` devolve `NUMERIC` como **string**, que vai direto para `Money.from`.
- O desafio usa só BRL, mas o modelo é multi-moeda: `UNIQUE (player_id, currency)`, FKs compostas com moeda e testes de conflito de moeda.

## 4. Modelo de domínio e transições

- **`Wallet`** (aggregate root): `debit`/`credit` são a **única** forma de mudar saldo e **devolvem o `WalletLedgerEntry`** — é impossível, por construção, mudar o saldo sem o lançamento. O lançamento é criado **antes** de mudar o estado (falhou → wallet intacta). `version` nasce em 1 (já contando a abertura) e só incrementa quando o saldo muda. `hasSufficientFunds` permite ao serviço escolher o `failureCode` certo.
- **`WalletLedgerEntry`**: imutável por estrutura (`readonly`, `Object.freeze`, `Date` copiado na entrada e na saída — `freeze` é raso). `create` valida `balanceBefore ± money == balanceAfter`, valor positivo e saldo final não negativo. Guarda `walletVersion` (a version que a wallet passou a ter).
- **`WagerTransaction`**: campos de negócio imutáveis; ciclo de vida por métodos de transição:

```
PENDING ──────────────┬──► PROCESSED   (terminal)
   │                  ├──► REJECTED    (terminal)
   ▼                  └──► FAILED      (terminal)
PENDING_REFERENCE ────┘
   ▲  │
   └──┘ nova tentativa (attempts + 1, backoff)
```
Transicionar um estado terminal lança `InvalidTransactionStateError` (erro de programação). O banco reforça com trigger.

**Quando cada terminal acontece:** `PROCESSED` — regra aplicada. `REJECTED` — regra de negócio violada. `FAILED` — operação **válida** que esgotou as tentativas por erro de infraestrutura (ex.: lock timeout persistente); gravada pelo `RecordPermanentFailureUseCase` antes de a mensagem ir para a DLQ (§10).

- **`WagerSettlement`** (serviço de domínio): aplica as regras da seção 7 juntando transação + wallet + referência. Puro — a mesma lógica para HTTP, SQS e worker; cada regra testada sem banco. Rejeição de negócio é **valor de retorno**, não exceção.
- **Eventos**: `IntegrationEvent<T>` abstrata; `eventType` e `version` fixos em cada subclasse; `data` só com JSON estável (`MoneyProps`, datas ISO), congelado.

## 5. Regras de negócio e interpretações

| Operação | Saldo | Ledger | Regra |
|---|---|---|---|
| `BET` | débito | 1 DEBIT | sem saldo → `REJECTED INSUFFICIENT_FUNDS` |
| `WIN` | crédito | 1 CREDIT | referência à BET **opcional** |
| `LOSS` | — | — | `PROCESSED`, sem lançamento; referência à BET opcional; valor pode ser `0.00` |
| `REFUND` | crédito | 1 CREDIT | exige referência a uma `BET` `PROCESSED`; valor igual |
| `ROLLBACK` | inverso da referência | 1 invertido | exige referência a `BET`, `WIN` ou `REFUND` `PROCESSED`; valor igual; se deixaria saldo negativo → `REVERSAL_WOULD_OVERDRAW` |

**Interpretações adotadas (decisões minhas, documentadas):**
1. **Uma transação é revertida no máximo uma vez, por qualquer tipo** (mais estrito que "uma vez por tipo"): se `REFUND` e `ROLLBACK` pudessem reverter a mesma `BET`, o crédito seria duplicado. Garantido por índice único parcial.
2. **`WIN` e `LOSS` só podem referenciar `BET`** (domínio + trigger).
3. **Referência que existe mas ainda não terminou** (ex.: `ROLLBACK` de um `WIN` que espera a própria `BET`) → **espera** (`PENDING_REFERENCE`), não rejeita.
4. **Referência `REJECTED`/`FAILED`** → `REJECTED REFERENCE_NOT_PROCESSED`.
5. **Wallet inexistente, de outro player ou outra moeda** → respondido **sem persistir** (404 / 422). O schema não aceita transação apontando para wallet de outro player/moeda (FK composta); é tratado como payload inválido.
6. **Replay devolve o saldo observado na decisão** (`balance_after` gravado na transação), mesmo que o saldo atual tenha mudado. Para `PENDING_REFERENCE`, o saldo atual.
7. **Mesmo id externo com outra idempotency key** → conflito (é outra requisição para a mesma operação).
8. Reversão parcial está fora de escopo.

## 6. Concorrência

**Unidade de concorrência: a wallet.** Estratégia: **lock pessimista por linha** + **checagem otimista no schema**.

| Mecanismo | Papel |
|---|---|
| `SELECT … FROM wallets WHERE id = ? FOR UPDATE` | Caminho normal. Operações da mesma wallet fazem fila; a segunda lê o saldo **já atualizado** e é decidida corretamente (ex.: `INSUFFICIENT_FUNDS`). Wallets diferentes em paralelo. **Não há lock global.** |
| Lock **antes** da checagem de idempotência | Duas entregas simultâneas da mesma operação fazem fila; a segunda já encontra a primeira → replay limpo. |
| `UNIQUE (wallet_id, wallet_version)` no ledger | Rede de segurança: dois débitos calculados sobre a mesma version não conseguem ser gravados os dois. Provado por teste **sem lock**. |
| Trigger: version +1 exatamente quando o saldo muda | Impede `read → calculate → update` sem controle. |
| `CHECK (balance >= 0)` | Saldo negativo impossível, mesmo com bug. |
| Retry limitado (3×) em `ConcurrencyConflictError` | Conflitos de unicidade que o lock não cobre (mesma key em wallets diferentes; duas criações da mesma wallet). |
| `lock_timeout` | Wallet saturada → 503 / retry da fila, em vez de esgotar conexões. |
| Ordem de lock única (sempre a wallet primeiro; uma wallet por transação) | **Deadlock impossível por desenho.** |

**Por que pessimista e não otimista puro:** em cassino, uma wallet recebe muitas operações seguidas — conflito é a regra, não a exceção. Otimista geraria tempestade de retries (o teste sem lock mostrou as transações esgotando tentativas). O pessimista serializa sem desperdício. A combinação (lock + `UNIQUE` de version) é aceita pelo enunciado.

**Multi-instância:** o lock é do PostgreSQL, compartilhado por todas as instâncias. Nenhuma garantia depende de memória do processo — provado com 3 processos reais (§16).

## 7. Taxonomia de falhas

| `failureCode` | Persistido? | Status | Ação do provedor |
|---|---|---|---|
| `INSUFFICIENT_FUNDS` | sim (`REJECTED`) | 422 | não reenviar; definitivo |
| `REVERSAL_WOULD_OVERDRAW` | sim | 422 | não reenviar; caso operacional (prêmio já gasto) |
| `REFERENCE_NOT_FOUND` | sim | 422 | verificar se a referência foi enviada; se sim, nova transação |
| `REFERENCE_MISMATCH` | sim | 422 | corrigir payload; nova transação (novo id externo) |
| `REFERENCE_KIND_NOT_ALLOWED` | sim | 422 | corrigir payload |
| `REFERENCE_NOT_PROCESSED` | sim | 422 | não reenviar; nada a reverter |
| `REFERENCE_ALREADY_REVERSED` | sim | 422 | não reenviar |
| `REVERSAL_AMOUNT_MISMATCH` | sim | 422 | corrigir payload (reversão parcial fora de escopo) |
| `WALLET_NOT_FOUND` | não | 404 | corrigir payload |
| `WALLET_PLAYER_MISMATCH`, `CURRENCY_MISMATCH` | não | 422 | corrigir payload |
| `PERMANENT_INFRASTRUCTURE_FAILURE` | sim (`FAILED`) | 422 | não reenviar a mesma key (definitivo); contatar operador ou enviar **nova** transação |

Erros de requisição (não persistidos): `INVALID_REQUEST`, `INVALID_MONEY`, `INVALID_WAGER_TRANSACTION` (400), `IDEMPOTENCY_CONFLICT`, `WALLET_ALREADY_EXISTS` (409), `TRANSIENT_INFRASTRUCTURE_ERROR` (503 — **reenviar com a mesma key**).

## 8. Garantias no schema

| Invariante | Onde |
|---|---|
| Saldo nunca negativo | `CHECK (balance >= 0)` |
| Uma wallet por player + moeda | `UNIQUE (player_id, currency)` |
| Idempotência | `UNIQUE (provider_id, idempotency_key)`, `UNIQUE (provider_id, external_transaction_id)`, `PRIMARY KEY (consumer_name, message_id)` no inbox |
| Transação na wallet certa (player e moeda) | FK composta `(wallet_id, player_id, currency)` |
| Referência do mesmo provider, wallet, rodada, id externo | FK composta para `wager_transactions` |
| Tipos de referência e referência `PROCESSED` | trigger `wager_transactions_guard_reference` |
| Reverter no máximo uma vez | índice único parcial `uq_wager_reversal_once` |
| Terminal imutável; campos de negócio imutáveis; sem DELETE | triggers |
| Ledger imutável (sem UPDATE/DELETE/TRUNCATE) | triggers `forbid_operation()` |
| Aritmética do lançamento | `CHECK (balance_after = balance_before ± amount)` |
| Encadeamento (before = after anterior; 1º começa em zero) | trigger `ledger_guard_chain` |
| Lost update impossível de gravar | `UNIQUE (wallet_id, wallet_version)` |
| version +1 só quando o saldo muda | trigger `wallets_guard_update` |
| **saldo == último lançamento ⇒ saldo == soma do ledger** | constraint trigger adiado `assert_wallet_matches_ledger` |
| Transação que move saldo tem lançamento (e vice-versa); direção e valor coerentes; `balance_after` da transação == do lançamento | constraint triggers adiados |
| Evento da outbox imutável; publicado não volta | trigger `outbox_guard_update` |

Constraints adiadas (`DEFERRABLE INITIALLY DEFERRED`) validam o **estado final** no COMMIT — dentro da transação, wallet e lançamento são gravados em comandos separados. Todas testadas com SQL puro (simulando bug no código) em `schema-constraints.test.ts`.

**Migrations:** as 001–005 foram consolidadas antes da primeira entrega. A partir dela, qualquer mudança de schema entra **somente por migration nova** — nunca editando uma já aplicada (aprendi isso na prática: o banco de dev ficou com uma versão antiga das FKs).

## 9. Idempotência

- **Fonte da verdade:** o header `Idempotency-Key` (HTTP) ou `data.idempotencyKey` (SQS). Escopo: **por provider** (`UNIQUE (provider_id, idempotency_key)`). Padrão recomendado: `{providerId}:{externalTransactionId}`.
- **`payloadHash`** = SHA-256 (hex minúsculo) do **JSON canônico** do subconjunto de negócio: `providerId, externalTransactionId, playerId, walletId, roundId, gameId, kind, money{amount,currency}, referenceExternalTransactionId`. **Fora:** a key, `messageId`, `occurredAt`, headers.
- **JSON canônico:** chaves ordenadas recursivamente (ordem Unicode), sem espaços, `undefined` omitido (= ausente), arrays em ordem, `number` recusado (dinheiro é string).
- **Semântica:** mesma key + mesmo hash → **replay** (resultado original, mesmo status HTTP, `idempotentReplay: true`, sem efeitos nem eventos novos). Mesma key + hash diferente → **409**. Mesmo id externo com outra key → 409.
- **Persistente**, nunca em memória: o "cache" de idempotência é a própria tabela de transações.
- **Inbox** (SQS): dedup por `(consumerName, messageId)` na mesma transação do efeito. Camada adicional à idempotency key: uma trata a **mensagem**, a outra a **operação**. Mesmo `messageId` com conteúdo diferente → DLQ (`INBOX_PAYLOAD_MISMATCH`).

## 10. Processamento por SQS

- **Mesmo caso de uso** e **mesmo parser** da API; inbox opcional.
- **Ack (`DeleteMessage`) só depois do COMMIT.** Morreu entre commit e ack → a mensagem volta → o inbox reconhece → ack. Testado derrubando o ack e com `SIGKILL` em processo real.
- **Classificação:** negócio → `REJECTED` gravado + ack; transitório → sem ack, `ChangeMessageVisibility` com backoff exponencial por `ApproximateReceiveCount`; permanente → **DLQ** com atributo `failure-reason`; desconhecido → transitório **com limite** → DLQ `RETRIES_EXHAUSTED`. Limite de entregas configurável; redrive nativo do SQS mantido como última rede.
- **`FAILED` antes da DLQ:** esgotadas as tentativas, o consumidor grava a transação como `FAILED` (`PERMANENT_INFRASTRUCTURE_FAILURE`, com o saldo observado) e publica `WagerTransactionFailed`, na mesma transação SQL. Fica auditável e **definitiva para a idempotency key** — um reenvio devolve o mesmo `FAILED` (replay), em vez de circular para sempre; para tentar de novo, o provedor manda uma nova transação. É **melhor esforço**: se o próprio banco estiver fora do ar, não há como gravar e a DLQ é o registro. Não grava se a wallet não existir ou não for do player/moeda (isso já é erro permanente de payload).
- **DLQ:** envia antes de apagar da fila principal (pior caso: duplicata na DLQ, nunca perda).
- **Ordem:** paralelo entre `MessageGroupId`s (wallets), sequencial dentro do grupo. O FIFO é **otimização**; a correção é do banco. Não confiamos na deduplicação do FIFO (5 min, por dedup id) — os testes mandam a mesma mensagem com dedup ids diferentes.
- **SIGTERM:** aborta o long poll, termina o que está em andamento, devolve (visibilidade 0) o que foi recebido e não começou, e só então fecha o banco; timeout de segurança.

## 11. Transactional Outbox

- Eventos gravados em `outbox_messages` **na mesma transação** da mudança financeira (e do inbox). Nunca publicados antes do commit.
- **Eventos:** `WagerTransactionProcessed` (qualquer aplicada, inclusive LOSS e OPENING), `WagerTransactionRejected`, `WalletBalanceChanged` (somente quando o saldo muda), `WagerTransactionPendingReference` (só na primeira vez) e, além do mínimo, `WagerTransactionFailed` (erro permanente de infraestrutura). Replay e nova tentativa ainda pendente não geram evento.
- **Publicador (`OutboxRelay`)**, vários em paralelo:
  - reserva por **agregado** com `pg_try_advisory_xact_lock` (no espírito do `SKIP LOCKED`: quem não pega o lock pula o agregado) → nenhum evento publicado por dois publicadores ao mesmo tempo, nem fora da ordem do agregado;
  - agregados diferentes em paralelo; dentro do agregado, em sequência; falhou → os seguintes do agregado esperam; evento em backoff segura os mais novos;
  - publica e marca na mesma transação: morreu depois de publicar e antes do COMMIT → outra instância republica (**at-least-once**; duplicata segura: `MessageDeduplicationId` = `eventId` e o consumidor deve deduplicar pelo `eventId`);
  - **nunca descarta**: backoff com teto; o atraso vira métrica (`wagering_outbox_lag_seconds`).
- Fila de saída `wagering-events.fifo`: `MessageGroupId` = `aggregateId` (ordem por agregado).
- **Corrida corrigida:** em READ COMMITTED, um publicador podia receber um evento que outro acabara de publicar (snapshot da subconsulta anterior ao lock). O `WHERE` externo repete `published_at IS NULL`, que o Postgres reavalia na versão nova da linha.

## 12. Referências fora de ordem

- Referência ausente (ou ainda pendente) → `PENDING_REFERENCE` com `next_attempt_at`.
- **Worker agendado** (`ReprocessPendingReferences`): busca as vencidas; para cada uma, em transação própria: lock da wallet → relê → settle → grava → eventos. Mesma ordem de lock da entrada (sem deadlock); dois workers na mesma transação → o segundo vê que não está mais pendente.
- **Backoff exponencial**: base 1 s, teto 5 min, **10 tentativas ≈ 13,5 min**. Justificativa: referências fora de ordem vêm de entrega paralela e chegam em segundos; 13 min cobrem atrasos de fila e reinícios sem deixar transações penduradas por horas. Configurável.
- Esgotado → `REJECTED REFERENCE_NOT_FOUND` + `WagerTransactionRejected`.
- **"Acordar" dependentes:** quando uma transação é decidida, quem esperava por ela tem a próxima tentativa antecipada para agora.

## 13. API HTTP

Status por situação (consistente em todos os endpoints, via um único mapeamento): `200` PROCESSED · `202` PENDING_REFERENCE · `422` REJECTED (com `failureCode`) ou payload incompatível com a wallet · `400` payload inválido · `404` · `409` conflito · `503` + `Retry-After` transitório. O replay mantém o status original.

Ledger paginado por **cursor opaco e estável**: base64url da `walletVersion` do último item. Estável porque o ledger é append-only e `walletVersion` é única e crescente (um lançamento novo entre páginas não desloca a paginação — testado). `limit + 1` evita `COUNT`.

Reconciliação: saldo guardado e soma do ledger lidos **em uma única instrução SQL** (mesmo snapshot). Divergência é logada como erro, contabilizada (`wagering_reconciliations_total{result="divergent"}`) e sinalizada (`consistent: false`) — **nunca corrigida** automaticamente.

## 14. Autenticação (não implementada)

Decisão: não implementar (não pontua; não compete com correção financeira). **Ponto de extensão explícito:** `ProviderAuthGuard` (aplicado aos endpoints de wallet e transação; health e métricas abertos) delega a `ProviderIdentityPort`, hoje `NoopProviderIdentity`.

**Desenho previsto:**
- **Keycloak** no Compose; um *client* por provedor com **OAuth2 Client Credentials** (máquina-a-máquina).
- O provedor obtém um JWT; o guard valida assinatura (JWKS com cache e rotação), `iss`, `aud`, `exp`/`nbf`.
- O `providerId` vem de uma claim do token e **precisa ser igual** ao `providerId` do body — senão **403** (o controller já faz essa checagem quando a identidade traz `providerId`).
- Escopos por operação (`wagering:write`, `wallets:read`).
- Fila SQS: canal interno confiável (IAM), mas o `providerId` da mensagem passa pelas mesmas validações de domínio.

Para ligar: implementar `ProviderIdentityPort` com a validação do JWT e trocar uma linha na composição.

## 15. Observabilidade

- **Logs JSON** (pino), uma linha por evento, com `correlationId`, `messageId`, `transactionId`, `walletId`, `providerId`. Nenhum valor financeiro nem payload; `redact` como segunda barreira (testado).
- **Métricas Prometheus** (`/metrics`): transações por canal/kind/status, latência (histograma), replays, conflitos de idempotência, duplicatas de mensagem, retries, conflitos de lock (timeout/escrita/deadlock), DLQ por motivo, outbox (pendentes, lag, publicações), reconciliações.
- **Health:** `/health/live` (processo) separado de `/health/ready` (PostgreSQL + SQS, timeout 2 s). Liveness não olha dependências — senão um banco fora do ar reiniciaria todas as instâncias à toa.
- **Correlação ponta a ponta:** `x-correlation-id` (ou `messageId`) nos logs e nos eventos (`correlationId`/`causationId`).

## 16. Estratégia de testes

**298 testes.** Nenhum substitui PostgreSQL ou SQS por mock.

| Camada | O que prova |
|---|---|
| Unidade (domínio) | `Money` (escala, entradas inválidas, aritmética exata, imutabilidade, moeda), `Wallet`, ledger, transições, cada regra de `BET/WIN/LOSS/REFUND/ROLLBACK`, referência fora de ordem, hash canônico, payload divergente, eventos, logger |
| Schema (Postgres real, SQL puro) | cada constraint/trigger recusa a violação; migrations reversíveis; lost update sem lock barrado pelo banco |
| Casos de uso (Postgres real) | regras persistidas, idempotência, atomicidade (queda antes do COMMIT não deixa nada), outbox |
| HTTP (Nest real) | contrato, status por situação, paginação, reconciliação com divergência, health, métricas |
| SQS (LocalStack real) | inbox, redelivery, DLQ, retry, crash entre commit e ack, shutdown |
| Workers | 2 publicadores sem duplicata, crash antes do commit, ordem por agregado, pendências, 2 workers |
| **Sistema (3 processos reais)** | hot wallet, duplicatas entre instâncias, REFUND antes da BET, SQS com duplicatas, **SIGKILL** e **reinício**; ao fim: saldo == ledger, reconciliação, DLQ vazia, nenhum evento perdido |

Invariante `wallet.balance == saldo reconstruído pelo ledger` conferida por SQL independente ao fim dos testes. Para validar os próprios testes, removi o lock de propósito e confirmei que os testes de concorrência falham.

**Determinismo:** domínio com relógio e ids injetados; esperas por condição (não `sleep` fixo); filas exclusivas por arquivo; banco recriado por arquivo.

## 17. Trade-offs e limitações

- **Wallet muito quente** é serializada pelo lock: correção acima de throughput numa única wallet. Mitigações possíveis: reduzir o trabalho dentro do lock; particionar saldo.
- **Outbox numa wallet quente**: os eventos de um mesmo agregado saem em sequência (uma chamada SQS por evento) para preservar a ordem — é o gargalo medido no teste de carga. Próximo passo: `SendMessageBatch` por agregado com tratamento de falha parcial que não inverta a ordem.
- **Transação aberta durante a publicação** na outbox (com timeout e lotes pequenos). Alternativa: *lease* (`locked_until`) e publicação fora da transação — menos tempo de transação, mais complexidade de recuperação.
- **Crescimento de `inbox_messages` e `outbox_messages`**: falta job de retenção (apagar inbox antigo e outbox publicada há mais de N dias).
- **Reconciliação** soma o ledger inteiro (O(n)). Para wallets enormes: checkpoints de saldo.
- **Consumidores de eventos** precisam deduplicar por `eventId` (at-least-once).
- **`FAILED` só pela fila**: na API HTTP, falha transitória responde 503 e o cliente reenvia com a mesma key; não gravamos `FAILED` por HTTP para não transformar uma indisponibilidade momentânea em resultado definitivo. Um item do worker de pendências que falhe sempre (bug) fica pendente e é logado como erro a cada rodada; não vira `FAILED` automaticamente.
- **Windows**: SIGTERM não é entregue como sinal POSIX; o shutdown gracioso é testado via `stop()` e o teste multiprocesso usa SIGKILL (pior caso). Em Linux/containers o `SIGTERM` aciona o shutdown normalmente — verificado com `docker compose stop app` nas 3 réplicas: workers e consumidor param, `shutdown complete` no log e saída com código 0. Essa verificação é manual (não está na suíte automatizada).
- **LocalStack fixado em 4.4** (versões novas exigem token de conta).
- **Autenticação** não implementada (§14). Sem rate limiting.
- Reversão parcial fora de escopo; ledger de partidas dobradas não implementado (opcional).
