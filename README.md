# Wagering Processor

Serviço financeiro distribuído que processa transações de apostas (`BET`, `WIN`, `LOSS`, `REFUND`, `ROLLBACK`) recebidas de provedores de jogos por **HTTP** e por **SQS**, mantendo-se correto com mensagens **duplicadas**, **fora de ordem** e processadas **simultaneamente por várias instâncias**.

**Stack:** Bun 1.4 · TypeScript estrito · NestJS 12 · PostgreSQL 17 · MikroORM 7 · AWS SQS (LocalStack 4.4) · Docker Compose.

> Decisões, trade-offs e limitações: **[ARCHITECTURE.md](ARCHITECTURE.md)** · Teste de carga: **[docs/LOAD_TEST.md](docs/LOAD_TEST.md)**

---

## Requisitos
- [Bun](https://bun.sh) 1.4+
- Docker com Docker Compose v2

## Subir tudo (3 instâncias da aplicação em Docker)

```bash
docker compose --profile app up -d --build --wait
```

Sobe PostgreSQL, LocalStack (com as filas `wager-transactions.fifo`, `wager-transactions-dlq.fifo` e `wagering-events.fifo`), aplica as migrations e inicia **3 réplicas** da aplicação nas portas **3000, 3001 e 3002**, cada uma rodando API + consumidor SQS + workers.

## Desenvolvimento local

```bash
bun install
bun run infra:up        # só PostgreSQL + LocalStack
bun run db:migrate      # aplica as migrations
bun run start           # API em http://localhost:3000 + consumidor + workers
```

`ROLES` escolhe o que o processo roda: `api`, `consumer`, `outbox`, `pending-reference` (separados por vírgula; padrão `all`). Ex.: `ROLES=consumer bun run start`.

## Comandos

| Comando | O que faz |
|---|---|
| `bun run check` | typecheck + todos os testes |
| `bun run test:unit` | testes de unidade (domínio, hash canônico, logger) |
| `bun run test:integration` | integração com PostgreSQL e LocalStack **reais** |
| `bun run test:concurrency` | concorrência: 50 duplicatas em paralelo, hot wallet, 3 processos reais, SIGKILL, reinício |
| `bun run test:load` | teste de carga (gera `docs/LOAD_TEST.md`) |
| `bun run db:migrate` / `db:rollback` | aplica todas / desfaz a última migration |
| `bun run infra:up` / `infra:down` | sobe / derruba PostgreSQL + LocalStack |

Os testes de integração exigem `bun run infra:up`. Eles usam o banco `wagering_test` (recriado a cada arquivo) e filas exclusivas criadas por teste.

## API

| Método | Rota | Descrição |
|---|---|---|
| `POST` | `/wallets` | Cria wallet (com crédito de abertura `OPENING` quando saldo > 0) |
| `GET` | `/wallets/:walletId` | Consulta wallet |
| `GET` | `/wallets/:walletId/ledger?cursor=&limit=50` | Ledger paginado (cursor opaco e estável; `limit` 1–200) |
| `POST` | `/wallets/:walletId/reconciliation` | Saldo guardado × saldo reconstruído pelo ledger |
| `POST` | `/wagering/transactions` | Submete transação — header **`Idempotency-Key` obrigatório** |
| `GET` | `/wagering/transactions/:transactionId` | Consulta por id interno |
| `GET` | `/providers/:providerId/wagering/transactions/:externalTransactionId` | Consulta por id do provedor |
| `GET` | `/health/live` · `/health/ready` | Liveness · readiness (PostgreSQL + SQS) — sem autenticação |
| `GET` | `/metrics` | Métricas Prometheus |

### Status HTTP

| Situação | Status | Pode reenviar? |
|---|---|---|
| Transação aplicada (`PROCESSED`) | **200** | replay devolve o mesmo |
| Aceita, aguardando referência (`PENDING_REFERENCE`) | **202** | não precisa |
| Rejeitada por regra de negócio (`REJECTED` + `failureCode`) | **422** | não (definitivo) |
| Payload incompatível com a wallet (player/moeda) | **422** `{ error }` | não, corrigir |
| Payload inválido / sem `Idempotency-Key` | **400** | não, corrigir |
| Wallet / transação inexistente | **404** | não |
| Conflito de idempotência / wallet já existe | **409** | não |
| Falha transitória (banco, lock timeout) | **503** + `Retry-After` | **sim, com a mesma key** |

Erros têm sempre o formato `{ "error": { "code": "...", "message": "..." } }`. A taxonomia de `failureCode` está no [ARCHITECTURE.md](ARCHITECTURE.md#7-taxonomia-de-falhas).

### Exemplo

```bash
curl -X POST localhost:3000/wallets -H 'content-type: application/json' \
  -d '{"playerId":"0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1","initialBalance":{"amount":"1000.00","currency":"BRL"}}'

curl -X POST localhost:3000/wagering/transactions -H 'content-type: application/json' \
  -H 'Idempotency-Key: provider-a:transaction-123' \
  -d '{"providerId":"provider-a","externalTransactionId":"transaction-123",
       "playerId":"0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1","walletId":"<id da wallet>",
       "roundId":"round-987","gameId":"fortune-chimp","kind":"BET",
       "money":{"amount":"25.00","currency":"BRL"}}'
```

### Mensagem SQS (`wager-transactions.fifo`)

```json
{
  "messageId": "msg-123",
  "type": "WagerTransactionRequested",
  "occurredAt": "2026-07-29T15:00:00.000Z",
  "data": { "providerId": "provider-a", "externalTransactionId": "transaction-123",
            "idempotencyKey": "provider-a:transaction-123", "playerId": "…", "walletId": "…",
            "roundId": "round-987", "gameId": "fortune-chimp", "kind": "BET",
            "money": { "amount": "25.00", "currency": "BRL" } }
}
```
Recomendado: `MessageGroupId` = `walletId`.

## Configuração (variáveis de ambiente)

| Variável | Padrão | Descrição |
|---|---|---|
| `ROLES` | `all` | `api`, `consumer`, `outbox`, `pending-reference` |
| `PORT` | `3000` | Porta HTTP |
| `DATABASE_URL` | `postgres://wagering:wagering@localhost:5432/wagering` | |
| `DATABASE_POOL_SIZE` | `10` | Conexões por processo |
| `DATABASE_LOCK_TIMEOUT_MS` | `5000` | Espera máxima pelo lock de uma wallet (depois: 503) |
| `SQS_ENDPOINT` | `http://localhost:4566` | Vazio = AWS real |
| `SQS_WAGER_QUEUE_URL` / `SQS_WAGER_DLQ_URL` / `SQS_EVENTS_QUEUE_URL` | filas do LocalStack | |
| `CONSUMER_MAX_RECEIVE_COUNT` | `5` | Entregas antes da DLQ em erro transitório |
| `CONSUMER_RETRY_BASE_MS` / `CONSUMER_RETRY_MAX_MS` | `1000` / `60000` | Backoff do consumidor |
| `CONSUMER_SHUTDOWN_TIMEOUT_MS` | `20000` | Tempo máximo do shutdown gracioso |
| `OUTBOX_BATCH_SIZE` / `OUTBOX_POLL_INTERVAL_MS` | `50` / `500` | Publicador da outbox |
| `PENDING_REFERENCE_RETRY_BASE_MS` / `_MAX_MS` / `_MAX_ATTEMPTS` | `1000` / `300000` / `10` | ≈ 13,5 min até `REFERENCE_NOT_FOUND` |
| `LOG_LEVEL` | `info` | |
| `MIGRATE_ON_START` | — | `true` aplica migrations ao iniciar |

## Estrutura

```
src/
  domain/          regras puras: Money, Wallet, ledger, WagerTransaction, WagerSettlement, eventos, inbox/outbox
  application/     casos de uso, portas (interfaces), consultas, hash canônico
  infrastructure/  MikroORM (records, mappers, repositórios, migrations), SQS, pino, Prometheus
  interface/       HTTP (NestJS), consumidor SQS, workers
  composition.ts   raiz de composição (liga portas às implementações)
  main.ts          ponto de entrada (ROLES, shutdown)
test/
  unit/            domínio e componentes puros
  integration/     schema, casos de uso, HTTP, SQS, workers, multi-processo
docs/
  LOAD_TEST.md     relatório do teste de carga
```

## Autenticação
Não implementada, por decisão documentada (não pontua e não compete com correção financeira). Há um ponto de extensão explícito (`ProviderAuthGuard` + `ProviderIdentityPort`) e o desenho com Keycloak está no [ARCHITECTURE.md](ARCHITECTURE.md#14-autenticação-não-implementada).
