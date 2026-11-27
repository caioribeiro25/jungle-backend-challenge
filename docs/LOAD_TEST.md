# Teste de carga

Gerado por `bun run test:load` em 2026-11-27T19:14:00.640Z.

## Ambiente
| Item | Valor |
|---|---|
| Máquina | AMD Ryzen 5 3600 6-Core Processor               (12 threads), 15.9 GB RAM |
| SO | win32 10.0.22631 |
| Runtime | Bun 1.4.5 |
| Infra | PostgreSQL 17 e LocalStack 4.4 em Docker Desktop (WSL2), **na mesma máquina** que gera a carga |

## Metodologia
- 3 instâncias reais da aplicação (`ROLES=api,outbox`), round-robin no cliente.
- 32 clientes concorrentes em **laço fechado**, por 20 s.
- 50 wallets "frias" + 1 wallet "quente" (20% das requisições, saldo 300.00 — deve acabar durante o teste).
- 10% de reenvios idênticos (replay de idempotência).
- Todas as operações são BET de 1.00 via HTTP. Outbox lag amostrado a cada 500 ms.

## Resultados
| Métrica | Valor |
|---|---|
| Requisições | 5770 em 22.3 s |
| **Throughput** | **259.2 req/s** |
| Latência p50 / p95 / p99 / máx | 46.9 / 408.4 / 634.1 / 2434.0 ms |
| Status HTTP | 200: 4865 · 422: 905 |
| Replays idempotentes | 569 |
| **Taxa de erro** (5xx + rede) | 0.00% (0 5xx, 0 rede) |
| Conflitos de concorrência (lock timeout + escrita concorrente) | 0 |
| Retries | 0 |
| Outbox lag durante a carga (p50 / p95 / máx) | 7.1 / 14.6 / 15.6 s |
| Tempo para a outbox zerar após a carga | 24.8 s |
| **Wallets inconsistentes (saldo ≠ ledger)** | **0** |

## Análise
- 905 respostas 422 (`INSUFFICIENT_FUNDS`): a wallet quente ficou sem saldo, como planejado. É regra de negócio, não erro.
- A cauda de latência (p95 408.4 ms vs p50 46.9 ms) vem da wallet quente: o lock por wallet serializa as operações dela, e as requisições fazem fila. Wallets frias rodam em paralelo.
- Zero conflitos de concorrência e zero retries: o lock pessimista fez as operações esperarem em vez de colidirem.
- Outbox: lag máximo de 15.6 s durante a carga; 24.8 s para zerar depois. É o componente mais lento do pipeline: agregados diferentes saem em paralelo, mas os eventos de um MESMO agregado (a wallet quente) saem em sequência, uma chamada SQS por evento, para preservar a ordem. Próximo passo: SendMessageBatch por agregado, tratando falha parcial sem quebrar a ordem.
- **Nenhuma** wallet com saldo diferente do ledger após a carga.

### Limitações
- Gerador de carga, aplicação, Postgres e LocalStack dividem a mesma máquina (Docker sobre WSL2): os números são **relativos** — servem para comparar mudanças, não para dimensionar produção.
- Sem aquecimento separado nem repetição estatística; laço fechado mede capacidade sob concorrência fixa, não latência sob taxa de chegada constante.
- Só BET via HTTP; o consumo pela fila e o worker de PENDING_REFERENCE não estão na carga.
