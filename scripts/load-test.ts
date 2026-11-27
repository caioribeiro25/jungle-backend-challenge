import { randomUUID } from 'node:crypto';
import { cpus, platform, release, totalmem } from 'node:os';
import { writeFileSync } from 'node:fs';
import { createSqsClient } from '../src/infrastructure/messaging/sqs-client';
import { createTestPool, resetTestDatabase } from '../test/integration/support/database';
import { findInconsistentWallets } from '../test/integration/support/invariants';
import { type Instance, spawnInstance, stopAll } from '../test/integration/support/processes';
import { createTestQueues } from '../test/integration/support/sqs';
import { testConfig } from '../test/integration/support/test-container';

/**
 * Teste de carga — `bun run test:load`
 *
 * Metodologia:
 * - banco de teste zerado e migrado; filas SQS exclusivas;
 * - N instâncias reais da aplicação (API + publicador da outbox), atrás de um round-robin no cliente;
 * - C clientes concorrentes em laço fechado (cada um manda a próxima requisição quando a anterior responde);
 * - mistura: BET em wallets aleatórias, uma fração numa única wallet "quente" (disputa de lock),
 *   e uma fração de reenvios idênticos (replay de idempotência);
 * - outbox lag amostrado no banco a cada 500 ms durante a carga;
 * - ao final: espera a outbox esvaziar e confere saldo == ledger para todas as wallets.
 *
 * Parâmetros (env): LOAD_DURATION_S, LOAD_CONCURRENCY, LOAD_INSTANCES, LOAD_WALLETS, LOAD_HOT_RATIO, LOAD_DUP_RATIO.
 */

const DURATION_S = Number(process.env.LOAD_DURATION_S ?? 20);
const CONCURRENCY = Number(process.env.LOAD_CONCURRENCY ?? 32);
const INSTANCES = Number(process.env.LOAD_INSTANCES ?? 3);
const WALLETS = Number(process.env.LOAD_WALLETS ?? 50);
const HOT_RATIO = Number(process.env.LOAD_HOT_RATIO ?? 0.2);
const DUP_RATIO = Number(process.env.LOAD_DUP_RATIO ?? 0.1);
const HOT_BALANCE = process.env.LOAD_HOT_BALANCE ?? '300.00';

type Command = { body: Record<string, unknown>; key: string };

const percentile = (sorted: number[], p: number) =>
  sorted.length === 0 ? 0 : sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;

async function main() {
  console.log('preparing environment…');
  await resetTestDatabase();
  const sqs = createSqsClient(testConfig().sqs);
  const queues = await createTestQueues(sqs, 'load');
  const pool = createTestPool();
  const env = {
    ROLES: 'api,outbox',
    SQS_WAGER_QUEUE_URL: queues.queueUrl,
    SQS_WAGER_DLQ_URL: queues.dlqUrl,
    SQS_EVENTS_QUEUE_URL: queues.eventsUrl,
    OUTBOX_POLL_INTERVAL_MS: '100',
    DATABASE_POOL_SIZE: '10',
  };
  const instances: Instance[] = await Promise.all(
    Array.from({ length: INSTANCES }, (_, i) => spawnInstance(`load-${i + 1}`, env)),
  );

  let rr = 0;
  const pick = () => instances[rr++ % instances.length]!;
  const post = async (path: string, body: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`${pick().baseUrl}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as any };
  };

  try {
    const wallets: Array<{ walletId: string; playerId: string }> = [];
    for (let i = 0; i < WALLETS + 1; i++) {
      const playerId = randomUUID();
      const amount = i === 0 ? HOT_BALANCE : '1000000.00'; // a 1ª é a "quente": o saldo acaba durante o teste
      const res = await post('/wallets', { playerId, initialBalance: { amount, currency: 'BRL' } });
      wallets.push({ walletId: res.body.id, playerId });
    }
    const [hot, ...others] = wallets;

    const sent: Command[] = [];
    const newCommand = (target: { walletId: string; playerId: string }): Command => {
      const externalTransactionId = `load-${randomUUID()}`;
      return {
        key: `provider-load:${externalTransactionId}`,
        body: {
          providerId: 'provider-load', externalTransactionId, playerId: target.playerId, walletId: target.walletId,
          roundId: 'r', gameId: 'g', kind: 'BET', money: { amount: '1.00', currency: 'BRL' },
        },
      };
    };

    const latencies: number[] = [];
    const statuses = new Map<string, number>();
    let replays = 0;
    let networkErrors = 0;
    const lagSamples: number[] = [];

    const sampler = setInterval(async () => {
      const { rows } = await pool.query<{ lag: number | null }>(
        'SELECT EXTRACT(EPOCH FROM now() - min(occurred_at))::float AS lag FROM outbox_messages WHERE published_at IS NULL',
      );
      lagSamples.push(rows[0]?.lag ?? 0);
    }, 500);

    console.log(`running: ${DURATION_S}s, ${CONCURRENCY} clients, ${INSTANCES} instances, ${WALLETS} wallets…`);
    const startedAt = performance.now();
    const deadline = Date.now() + DURATION_S * 1000;

    await Promise.all(
      Array.from({ length: CONCURRENCY }, async () => {
        while (Date.now() < deadline) {
          const roll = Math.random();
          const command =
            roll < DUP_RATIO && sent.length > 0
              ? sent[Math.floor(Math.random() * sent.length)]!
              : newCommand(roll < DUP_RATIO + HOT_RATIO ? hot! : others[Math.floor(Math.random() * others.length)]!);
          if (!sent.includes(command)) sent.push(command);

          const t0 = performance.now();
          try {
            const res = await post('/wagering/transactions', command.body, { 'Idempotency-Key': command.key });
            latencies.push(performance.now() - t0);
            statuses.set(String(res.status), (statuses.get(String(res.status)) ?? 0) + 1);
            if (res.body?.idempotentReplay) replays++;
          } catch {
            networkErrors++;
          }
        }
      }),
    );
    const elapsedS = (performance.now() - startedAt) / 1000;
    clearInterval(sampler);

    // Espera a outbox esvaziar e mede quanto tempo levou depois do fim da carga.
    const drainStart = performance.now();
    for (;;) {
      const { rows } = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM outbox_messages WHERE published_at IS NULL');
      if (rows[0]!.n === 0) break;
      await Bun.sleep(200);
    }
    const drainS = (performance.now() - drainStart) / 1000;

    // Métricas agregadas das instâncias (Prometheus).
    const scrape = async (name: string) => {
      let total = 0;
      for (const instance of instances) {
        const text = await (await fetch(`${instance.baseUrl}/metrics`)).text();
        for (const line of text.split('\n')) {
          if (line.startsWith(name) && !line.startsWith('#')) total += Number(line.split(' ').at(-1));
        }
      }
      return total;
    };
    const lockConflicts = await scrape('wagering_lock_conflicts_total');
    const retries = await scrape('wagering_retries_total');
    const inconsistent = await findInconsistentWallets(pool);

    const sorted = [...latencies].sort((a, b) => a - b);
    const total = latencies.length + networkErrors;
    const errors5xx = [...statuses].filter(([s]) => s.startsWith('5')).reduce((n, [, c]) => n + c, 0);
    const lagSorted = [...lagSamples].sort((a, b) => a - b);
    const fmt = (n: number) => n.toFixed(1);
    const rejected = statuses.get('422') ?? 0;
    const p50 = percentile(sorted, 50);
    const p95 = percentile(sorted, 95);
    const analysis = [
      rejected > 0
        ? `- ${rejected} respostas 422 (\`INSUFFICIENT_FUNDS\`): a wallet quente ficou sem saldo, como planejado. É regra de negócio, não erro.`
        : '- Nenhuma rejeição por saldo: a wallet quente não chegou a zerar nesta execução.',
      `- A cauda de latência (p95 ${fmt(p95)} ms vs p50 ${fmt(p50)} ms) vem da wallet quente: o lock por wallet serializa as operações dela, e as requisições fazem fila. Wallets frias rodam em paralelo.`,
      lockConflicts === 0
        ? '- Zero conflitos de concorrência e zero retries: o lock pessimista fez as operações esperarem em vez de colidirem.'
        : `- ${lockConflicts} conflitos de concorrência registrados (lock timeout ou escrita concorrente); tratados com retry/503.`,
      `- Outbox: lag máximo de ${fmt(lagSorted.at(-1) ?? 0)} s durante a carga; ${fmt(drainS)} s para zerar depois. É o componente mais lento do pipeline: agregados diferentes saem em paralelo, mas os eventos de um MESMO agregado (a wallet quente) saem em sequência, uma chamada SQS por evento, para preservar a ordem. Próximo passo: SendMessageBatch por agregado, tratando falha parcial sem quebrar a ordem.`,
      inconsistent.length === 0
        ? '- **Nenhuma** wallet com saldo diferente do ledger após a carga.'
        : `- **${inconsistent.length} wallet(s) inconsistente(s) — falha.**`,
    ];

    const report = `# Teste de carga

Gerado por \`bun run test:load\` em ${new Date().toISOString()}.

## Ambiente
| Item | Valor |
|---|---|
| Máquina | ${cpus()[0]?.model ?? 'n/d'} (${cpus().length} threads), ${(totalmem() / 1024 ** 3).toFixed(1)} GB RAM |
| SO | ${platform()} ${release()} |
| Runtime | Bun ${Bun.version} |
| Infra | PostgreSQL 17 e LocalStack 4.4 em Docker Desktop (WSL2), **na mesma máquina** que gera a carga |

## Metodologia
- ${INSTANCES} instâncias reais da aplicação (\`ROLES=api,outbox\`), round-robin no cliente.
- ${CONCURRENCY} clientes concorrentes em **laço fechado**, por ${DURATION_S} s.
- ${WALLETS} wallets "frias" + 1 wallet "quente" (${(HOT_RATIO * 100).toFixed(0)}% das requisições, saldo ${HOT_BALANCE} — deve acabar durante o teste).
- ${(DUP_RATIO * 100).toFixed(0)}% de reenvios idênticos (replay de idempotência).
- Todas as operações são BET de 1.00 via HTTP. Outbox lag amostrado a cada 500 ms.

## Resultados
| Métrica | Valor |
|---|---|
| Requisições | ${total} em ${fmt(elapsedS)} s |
| **Throughput** | **${fmt(latencies.length / elapsedS)} req/s** |
| Latência p50 / p95 / p99 / máx | ${fmt(percentile(sorted, 50))} / ${fmt(percentile(sorted, 95))} / ${fmt(percentile(sorted, 99))} / ${fmt(sorted.at(-1) ?? 0)} ms |
| Status HTTP | ${[...statuses].sort().map(([s, c]) => `${s}: ${c}`).join(' · ')} |
| Replays idempotentes | ${replays} |
| **Taxa de erro** (5xx + rede) | ${(((errors5xx + networkErrors) / Math.max(total, 1)) * 100).toFixed(2)}% (${errors5xx} 5xx, ${networkErrors} rede) |
| Conflitos de concorrência (lock timeout + escrita concorrente) | ${lockConflicts} |
| Retries | ${retries} |
| Outbox lag durante a carga (p50 / p95 / máx) | ${fmt(percentile(lagSorted, 50))} / ${fmt(percentile(lagSorted, 95))} / ${fmt(lagSorted.at(-1) ?? 0)} s |
| Tempo para a outbox zerar após a carga | ${fmt(drainS)} s |
| **Wallets inconsistentes (saldo ≠ ledger)** | **${inconsistent.length}** |

## Análise
${analysis.join('\n')}

### Limitações
- Gerador de carga, aplicação, Postgres e LocalStack dividem a mesma máquina (Docker sobre WSL2): os números são **relativos** — servem para comparar mudanças, não para dimensionar produção.
- Sem aquecimento separado nem repetição estatística; laço fechado mede capacidade sob concorrência fixa, não latência sob taxa de chegada constante.
- Só BET via HTTP; o consumo pela fila e o worker de PENDING_REFERENCE não estão na carga.
`;
    writeFileSync('docs/LOAD_TEST.md', report);
    console.log(report);
    if (inconsistent.length > 0) process.exitCode = 1;
  } finally {
    await stopAll(instances);
    await queues.destroy();
    await pool.end();
    sqs.destroy();
  }
}

await main();
