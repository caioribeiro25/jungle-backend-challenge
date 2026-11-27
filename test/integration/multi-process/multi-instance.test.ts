import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { createSqsClient } from '../../../src/infrastructure/messaging/sqs-client';
import { createTestPool, resetTestDatabase } from '../support/database';
import { findInconsistentWallets, walletSnapshot } from '../support/invariants';
import { type Instance, isAlive, killHard, spawnInstance, stopAll } from '../support/processes';
import { createTestQueues, drainMessages, queueDepth, sendMessage, waitFor, wagerMessage } from '../support/sqs';
import { testConfig } from '../support/test-container';

/**
 * Teste de sistema com PROCESSOS REAIS:
 * - 3 instâncias da aplicação (API + consumidor + workers em cada uma),
 *   cada uma com seu pool de conexões e sua memória;
 * - carga concorrente por HTTP e por SQS sobre as mesmas wallets;
 * - duplicatas enviadas a instâncias diferentes;
 * - REFUNDs antes das BETs;
 * - uma instância morta com SIGKILL no meio do consumo da fila;
 * - uma instância nova sobe no lugar (reinício);
 * - no fim: invariantes conferidas por SQL independente e pela reconciliação.
 */

const sqs = createSqsClient(testConfig().sqs);
let pool: pg.Pool;
let queues: Awaited<ReturnType<typeof createTestQueues>>;
const instances: Instance[] = [];

function instanceEnv(): Record<string, string> {
  return {
    SQS_WAGER_QUEUE_URL: queues.queueUrl,
    SQS_WAGER_DLQ_URL: queues.dlqUrl,
    SQS_EVENTS_QUEUE_URL: queues.eventsUrl,
    CONSUMER_WAIT_TIME_SECONDS: '1',
    // Mensagem que estava com a instância morta volta em 5 s.
    CONSUMER_VISIBILITY_TIMEOUT_SECONDS: '5',
    PENDING_REFERENCE_POLL_INTERVAL_MS: '200',
    PENDING_REFERENCE_RETRY_BASE_MS: '200',
    PENDING_REFERENCE_RETRY_MAX_MS: '1000',
    OUTBOX_POLL_INTERVAL_MS: '200',
  };
}

beforeAll(async () => {
  await resetTestDatabase();
  pool = createTestPool();
  queues = await createTestQueues(sqs, 'multi');
  instances.push(
    ...(await Promise.all([1, 2, 3].map((n) => spawnInstance(`instance-${n}`, instanceEnv())))),
  );
}, 120_000);

afterAll(async () => {
  await stopAll(instances);
  await queues.destroy();
  await pool.end();
  sqs.destroy();
});

let rr = 0;
/** Distribui as requisições entre as instâncias vivas (round-robin), como um balanceador. */
function nextInstance(): Instance {
  const alive = instances.filter(isAlive);
  return alive[rr++ % alive.length]!;
}

async function http(instance: Instance, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${instance.baseUrl}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: (await res.json()) as any };
}

async function createWallet(amount: string) {
  const playerId = randomUUID();
  const res = await http(nextInstance(), 'POST', '/wallets', { playerId, initialBalance: { amount, currency: 'BRL' } });
  expect(res.status).toBe(201);
  return { walletId: res.body.id as string, playerId };
}

function tx(walletId: string, playerId: string, overrides: Record<string, unknown> = {}) {
  const externalTransactionId = (overrides.externalTransactionId as string) ?? `tx-${randomUUID()}`;
  return {
    providerId: 'provider-a',
    externalTransactionId,
    idempotencyKey: `provider-a:${externalTransactionId}`,
    playerId,
    walletId,
    roundId: 'round-1',
    gameId: 'fortune-chimp',
    kind: 'BET',
    money: { amount: '10.00', currency: 'BRL' },
    ...overrides,
  };
}

function submitTo(instance: Instance, data: ReturnType<typeof tx>) {
  const { idempotencyKey, ...body } = data;
  return http(instance, 'POST', '/wagering/transactions', body, { 'Idempotency-Key': idempotencyKey });
}

describe('3+ instâncias reais, carga concorrente, crash e reinício', () => {
  test('o sistema permanece correto', async () => {
    const hot = await createWallet('500.00');
    const dup = await createWallet('1000.00');
    const outOfOrder = await createWallet('1000.00');
    const viaQueueA = await createWallet('1000.00');
    const viaQueueB = await createWallet('1000.00');

    // ---- HTTP: 80 apostas simultâneas de 10.00 na mesma wallet (saldo 500.00), espalhadas pelas 3 instâncias
    const hotResults = await Promise.all(
      Array.from({ length: 80 }, () => submitTo(nextInstance(), tx(hot.walletId, hot.playerId))),
    );

    // ---- HTTP: 20 apostas, cada uma enviada 3× ao mesmo tempo para as 3 instâncias diferentes
    const duplicated = Array.from({ length: 20 }, () => tx(dup.walletId, dup.playerId));
    const dupResults = await Promise.all(
      duplicated.map((data) => Promise.all(instances.map((instance) => submitTo(instance, data)))),
    );

    // ---- HTTP: 10 REFUNDs que chegam ANTES das BETs que eles revertem
    const bets = Array.from({ length: 10 }, () => tx(outOfOrder.walletId, outOfOrder.playerId));
    const refunds = await Promise.all(
      bets.map((bet) =>
        submitTo(nextInstance(), tx(outOfOrder.walletId, outOfOrder.playerId, { kind: 'REFUND', referenceExternalTransactionId: bet.externalTransactionId })),
      ),
    );
    await Promise.all(bets.map((bet) => submitTo(nextInstance(), bet)));

    // ---- SQS: 30 mensagens para cada uma de 2 wallets, cada mensagem enviada 2× (mesmo messageId)
    const messages = [viaQueueA, viaQueueB].flatMap((w) =>
      Array.from({ length: 30 }, () => ({ walletId: w.walletId, message: wagerMessage(tx(w.walletId, w.playerId, { money: { amount: '5.00', currency: 'BRL' } })) })),
    );
    for (const { walletId, message } of messages) {
      await sendMessage(sqs, queues.queueUrl, message, { groupId: walletId });
      await sendMessage(sqs, queues.queueUrl, message, { groupId: walletId }); // duplicata (outro dedup id)
    }

    // ---- CRASH: mata uma instância no meio do consumo, sem chance de limpeza
    await Bun.sleep(700);
    await killHard(instances[1]!);

    // ---- REINÍCIO: uma instância nova assume
    instances.push(await spawnInstance('instance-4', instanceEnv()));

    // ---- Espera o sistema "assentar": fila vazia, nada pendente, outbox publicada
    await waitFor(async () => (await queueDepth(sqs, queues.queueUrl)) === 0, { timeoutMs: 60_000, description: 'wager queue drained' });
    await waitFor(
      async () => (await pool.query("SELECT count(*)::int AS n FROM wager_transactions WHERE status = 'PENDING_REFERENCE'")).rows[0].n === 0,
      { timeoutMs: 30_000, description: 'pending references resolved' },
    );
    await waitFor(
      async () => (await pool.query('SELECT count(*)::int AS n FROM outbox_messages WHERE published_at IS NULL')).rows[0].n === 0,
      { timeoutMs: 30_000, description: 'outbox published' },
    );

    // ================= Verificações =================

    // Hot wallet: exatamente 50 aceitas (500 / 10), 30 rejeitadas, saldo zero, nunca negativo.
    expect(hotResults.filter((r) => r.status === 200)).toHaveLength(50);
    expect(hotResults.filter((r) => r.status === 422 && r.body.failureCode === 'INSUFFICIENT_FUNDS')).toHaveLength(30);
    expect(await walletSnapshot(pool, hot.walletId)).toEqual({ balance: '0.00', version: 51, debits: '50', credits: '1' });

    // Duplicatas em instâncias diferentes: um débito por aposta e a MESMA transação nas 3 respostas.
    for (const triple of dupResults) {
      expect(triple.every((r) => r.status === 200)).toBe(true);
      expect(new Set(triple.map((r) => r.body.transactionId)).size).toBe(1);
      expect(triple.filter((r) => !r.body.idempotentReplay)).toHaveLength(1);
    }
    expect(await walletSnapshot(pool, dup.walletId)).toMatchObject({ balance: '800.00', debits: '20' });

    // REFUND antes da BET: todos aceitos como pendentes e depois aplicados; saldo líquido inalterado.
    expect(refunds.every((r) => r.status === 202)).toBe(true);
    expect(await walletSnapshot(pool, outOfOrder.walletId)).toEqual({ balance: '1000.00', version: 21, debits: '10', credits: '11' });

    // SQS com duplicatas e um consumidor morto no meio: 30 débitos de 5.00 por wallet, nem mais nem menos.
    for (const w of [viaQueueA, viaQueueB]) {
      expect(await walletSnapshot(pool, w.walletId)).toEqual({ balance: '850.00', version: 31, debits: '30', credits: '1' });
    }
    expect(await queueDepth(sqs, queues.dlqUrl)).toBe(0);

    // Invariante global: saldo == ledger para TODAS as wallets (SQL independente) …
    expect(await findInconsistentWallets(pool)).toEqual([]);
    // … e confirmada pela reconciliação da própria API.
    for (const w of [hot, dup, outOfOrder, viaQueueA, viaQueueB]) {
      const report = await http(nextInstance(), 'POST', `/wallets/${w.walletId}/reconciliation`);
      expect(report.body.consistent).toBe(true);
    }

    // Eventos: tudo publicado; nenhum eventId perdido; duplicatas (se houve) descartadas pelo dedup do FIFO.
    const outboxIds = new Set((await pool.query<{ id: string }>('SELECT id FROM outbox_messages')).rows.map((r) => r.id));
    const delivered = await drainMessages(sqs, queues.eventsUrl);
    const deliveredIds = new Set(delivered.map((m) => m.MessageAttributes?.eventId?.StringValue));
    expect(deliveredIds.size).toBe(outboxIds.size);
    for (const id of outboxIds) expect(deliveredIds.has(id)).toBe(true);
  }, 180_000);
});
