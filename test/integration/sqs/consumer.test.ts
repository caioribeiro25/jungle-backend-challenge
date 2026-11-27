import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { DeleteMessageCommand, type SQSClient } from '@aws-sdk/client-sqs';
import type pg from 'pg';
import { TransientInfrastructureError } from '../../../src/application/errors';
import { noopLogger } from '../../../src/application/ports/observability';
import type { TransactionManager, UnitOfWork } from '../../../src/application/ports/unit-of-work';
import { RecordPermanentFailureUseCase } from '../../../src/application/wagering/record-permanent-failure.use-case';
import { SubmitWagerTransactionUseCase } from '../../../src/application/wagering/submit-wager-transaction.use-case';
import type { Container } from '../../../src/composition';
import { WagerTransactionConsumer, type ConsumerOptions } from '../../../src/interface/sqs/wager-transaction-consumer';
import { createTestPool, resetTestDatabase } from '../support/database';
import { findInconsistentWallets, walletSnapshot } from '../support/invariants';
import { createTestQueues, drainMessages, queueDepth, sendMessage, waitFor, wagerMessage } from '../support/sqs';
import { createTestContainer } from '../support/test-container';

let container: Container;
let pool: pg.Pool;
let queues: Awaited<ReturnType<typeof createTestQueues>>;
const running: WagerTransactionConsumer[] = [];

beforeAll(async () => {
  await resetTestDatabase();
  container = await createTestContainer();
  pool = createTestPool();
  queues = await createTestQueues(container.sqs, 'consumer');
});

afterEach(async () => {
  await Promise.all(running.splice(0).map((c) => c.stop()));
  expect(await findInconsistentWallets(pool)).toEqual([]);
});

afterAll(async () => {
  await queues.destroy();
  await container.close();
  await pool.end();
});

function options(overrides: Partial<ConsumerOptions> = {}): ConsumerOptions {
  return {
    queueUrl: queues.queueUrl,
    dlqUrl: queues.dlqUrl,
    consumerName: 'wager-transactions-consumer',
    waitTimeSeconds: 1,
    maxMessages: 10,
    maxReceiveCount: 5,
    retryBackoff: { baseDelayMs: 200, maxDelayMs: 1_000, maxAttempts: 5 },
    visibilityTimeoutSeconds: 2,
    shutdownTimeoutMs: 10_000,
    ...overrides,
  };
}

function startConsumer(
  overrides: Partial<ConsumerOptions> = {},
  deps: { sqs?: SQSClient; submit?: SubmitWagerTransactionUseCase; failures?: RecordPermanentFailureUseCase } = {},
) {
  const consumer = new WagerTransactionConsumer(
    deps.sqs ?? container.sqs,
    deps.submit ?? container.submitTransaction,
    noopLogger,
    container.metrics,
    options(overrides),
    deps.failures ?? container.recordPermanentFailure,
  );
  consumer.start();
  running.push(consumer);
  return consumer;
}

async function newWallet(amount = '100.00') {
  const playerId = randomUUID();
  const wallet = await container.createWallet.execute({ playerId, initialBalance: { amount, currency: 'BRL' } });
  return { walletId: wallet.id, playerId };
}

function betData(walletId: string, playerId: string, overrides: Record<string, unknown> = {}) {
  const externalTransactionId = (overrides.externalTransactionId as string) ?? `tx-${randomUUID()}`;
  return {
    providerId: 'provider-a',
    externalTransactionId,
    idempotencyKey: `provider-a:${externalTransactionId}`,
    playerId,
    walletId,
    roundId: 'round-987',
    gameId: 'fortune-chimp',
    kind: 'BET',
    money: { amount: '10.00', currency: 'BRL' },
    ...overrides,
  };
}

const countTransactions = async (externalId: string) =>
  (await pool.query('SELECT count(*)::int AS n FROM wager_transactions WHERE external_transaction_id = $1', [externalId])).rows[0].n as number;

const queueIsEmpty = (url: string) => async () => (await queueDepth(container.sqs, url)) === 0;

describe('WagerTransactionConsumer', () => {
  test('processa a mensagem pelo mesmo caso de uso, grava o inbox e dá ack', async () => {
    const { walletId, playerId } = await newWallet();
    const data = betData(walletId, playerId);
    const message = wagerMessage(data);
    await sendMessage(container.sqs, queues.queueUrl, message, { groupId: walletId });

    startConsumer();
    await waitFor(async () => (await countTransactions(data.externalTransactionId)) === 1, { description: 'transaction' });
    await waitFor(queueIsEmpty(queues.queueUrl), { description: 'ack' });

    expect(await walletSnapshot(pool, walletId)).toMatchObject({ balance: '90.00', debits: '1' });
    const inbox = await pool.query('SELECT consumer_name, processed_at IS NOT NULL AS processed FROM inbox_messages WHERE message_id = $1', [message.messageId]);
    expect(inbox.rows).toEqual([{ consumer_name: 'wager-transactions-consumer', processed: true }]);
  });

  test('mesma mensagem entregue 3 vezes → um único efeito', async () => {
    const { walletId, playerId } = await newWallet();
    const message = wagerMessage(betData(walletId, playerId));
    for (let i = 0; i < 3; i++) {
      // Deduplication ids diferentes: o SQS NÃO deduplica — quem garante é o inbox.
      await sendMessage(container.sqs, queues.queueUrl, message, { groupId: walletId });
    }

    startConsumer();
    await waitFor(queueIsEmpty(queues.queueUrl), { description: 'all acked' });
    expect(await walletSnapshot(pool, walletId)).toMatchObject({ balance: '90.00', debits: '1' });
  });

  test('rejeição de negócio → REJECTED gravado e ack (não vai para a DLQ)', async () => {
    const { walletId, playerId } = await newWallet('5.00');
    const data = betData(walletId, playerId);
    await sendMessage(container.sqs, queues.queueUrl, wagerMessage(data), { groupId: walletId });

    startConsumer();
    await waitFor(queueIsEmpty(queues.queueUrl), { description: 'ack' });
    const { rows } = await pool.query('SELECT status, failure_code FROM wager_transactions WHERE external_transaction_id = $1', [data.externalTransactionId]);
    expect(rows).toEqual([{ status: 'REJECTED', failure_code: 'INSUFFICIENT_FUNDS' }]);
    expect(await queueDepth(container.sqs, queues.dlqUrl)).toBe(0);
  });

  test.each([
    ['JSON inválido', '{nope', 'INVALID_MESSAGE'],
    ['payload inválido (valor com 3 casas)', null, 'INVALID_MONEY'],
    ['wallet inexistente', 'missing-wallet', 'WALLET_NOT_FOUND'],
  ])('erro permanente (%s) → DLQ com o motivo', async (_label, variant, reason) => {
    const { walletId, playerId } = await newWallet();
    let body: unknown;
    if (variant === '{nope') body = '{nope';
    else if (variant === 'missing-wallet') body = wagerMessage(betData(randomUUID(), playerId));
    else body = wagerMessage(betData(walletId, playerId, { money: { amount: '1.001', currency: 'BRL' } }));
    await sendMessage(container.sqs, queues.queueUrl, body, { groupId: walletId });

    startConsumer();
    await waitFor(queueIsEmpty(queues.queueUrl), { description: 'removed from main queue' });
    const dead = await drainMessages(container.sqs, queues.dlqUrl);
    expect(dead).toHaveLength(1);
    expect(dead[0]!.MessageAttributes?.['failure-reason']?.StringValue).toBe(reason);
  });

  test('falha transitória → sem ack, tenta de novo com backoff e processa uma vez', async () => {
    const { walletId, playerId } = await newWallet();
    const data = betData(walletId, playerId);
    let failuresLeft = 2;
    const flaky: TransactionManager = {
      run: <T>(work: (uow: UnitOfWork) => Promise<T>) => {
        if (failuresLeft-- > 0) return Promise.reject(new TransientInfrastructureError('database unavailable'));
        return container.transactions.run(work);
      },
    };
    const submit = new SubmitWagerTransactionUseCase(flaky, container.settlement, container.events, container.ids, container.clock);
    await sendMessage(container.sqs, queues.queueUrl, wagerMessage(data), { groupId: walletId });

    startConsumer({}, { submit });
    await waitFor(async () => (await countTransactions(data.externalTransactionId)) === 1, { description: 'eventual success' });
    await waitFor(queueIsEmpty(queues.queueUrl), { description: 'ack' });
    expect(failuresLeft).toBeLessThan(0);
    expect(await walletSnapshot(pool, walletId)).toMatchObject({ debits: '1' });
  });

  test('falha de infraestrutura persistente → transação gravada como FAILED (auditável) e mensagem na DLQ', async () => {
    const { walletId, playerId } = await newWallet();
    const data = betData(walletId, playerId);
    // O caminho de processamento falha sempre (ex.: lock timeout repetido), mas o banco está no ar.
    const alwaysFailing: TransactionManager = {
      run: () => Promise.reject(new TransientInfrastructureError('lock timeout')),
    };
    const submit = new SubmitWagerTransactionUseCase(alwaysFailing, container.settlement, container.events, container.ids, container.clock);
    await sendMessage(container.sqs, queues.queueUrl, wagerMessage(data), { groupId: walletId });

    startConsumer({ maxReceiveCount: 3, retryBackoff: { baseDelayMs: 100, maxDelayMs: 200, maxAttempts: 3 } }, { submit });
    await waitFor(queueIsEmpty(queues.queueUrl), { timeoutMs: 30_000, description: 'dead-lettered' });

    const dead = await drainMessages(container.sqs, queues.dlqUrl);
    expect(dead.map((m) => m.MessageAttributes?.['failure-reason']?.StringValue)).toEqual(['RETRIES_EXHAUSTED']);
    const { rows } = await pool.query(
      'SELECT id, status, failure_code, balance_after::text AS balance FROM wager_transactions WHERE external_transaction_id = $1',
      [data.externalTransactionId],
    );
    expect(rows).toEqual([{ id: expect.any(String), status: 'FAILED', failure_code: 'PERMANENT_INFRASTRUCTURE_FAILURE', balance: '100.00' }]);
    const events = await pool.query('SELECT event_type FROM outbox_messages WHERE aggregate_id = $1', [rows[0].id]);
    expect(events.rows).toEqual([{ event_type: 'WagerTransactionFailed' }]);
    expect(await walletSnapshot(pool, walletId)).toMatchObject({ balance: '100.00', debits: '0' });
  });

  test('banco totalmente fora do ar: não dá para gravar FAILED, mas a mensagem ainda vai para a DLQ', async () => {
    const { walletId, playerId } = await newWallet();
    const data = betData(walletId, playerId);
    const down: TransactionManager = {
      run: () => Promise.reject(new TransientInfrastructureError('database unavailable')),
    };
    const submit = new SubmitWagerTransactionUseCase(down, container.settlement, container.events, container.ids, container.clock);
    const failures = new RecordPermanentFailureUseCase(down, container.events, container.ids, container.clock);
    await sendMessage(container.sqs, queues.queueUrl, wagerMessage(data), { groupId: walletId });

    startConsumer({ maxReceiveCount: 2, retryBackoff: { baseDelayMs: 100, maxDelayMs: 200, maxAttempts: 2 } }, { submit, failures });
    await waitFor(queueIsEmpty(queues.queueUrl), { timeoutMs: 30_000, description: 'dead-lettered' });

    expect((await drainMessages(container.sqs, queues.dlqUrl)).map((m) => m.MessageAttributes?.['failure-reason']?.StringValue)).toEqual(['RETRIES_EXHAUSTED']);
    expect(await countTransactions(data.externalTransactionId)).toBe(0);
  });

  test('processo morre DEPOIS do commit e ANTES do ack → redelivery não duplica', async () => {
    const { walletId, playerId } = await newWallet();
    const data = betData(walletId, playerId);
    await sendMessage(container.sqs, queues.queueUrl, wagerMessage(data), { groupId: walletId });

    // SQS que "perde" o primeiro ack — equivalente a morrer logo após o COMMIT.
    let acksToDrop = 1;
    const sqsDroppingAck = new Proxy(container.sqs, {
      get(target, prop, receiver) {
        if (prop !== 'send') return Reflect.get(target, prop, receiver);
        return (command: unknown, ...rest: unknown[]) => {
          if (command instanceof DeleteMessageCommand && acksToDrop-- > 0) {
            return Promise.reject(new Error('process killed before ack'));
          }
          return (target.send as (...args: unknown[]) => Promise<unknown>)(command, ...rest);
        };
      },
    }) as SQSClient;

    startConsumer({ visibilityTimeoutSeconds: 1 }, { sqs: sqsDroppingAck });
    await waitFor(async () => (await countTransactions(data.externalTransactionId)) === 1, { description: 'first processing' });
    // A mensagem volta depois do visibility timeout, é reconhecida pelo inbox e recebe ack.
    await waitFor(queueIsEmpty(queues.queueUrl), { timeoutMs: 20_000, description: 'redelivered and acked' });

    expect(acksToDrop).toBeLessThan(0);
    expect(await walletSnapshot(pool, walletId)).toMatchObject({ balance: '90.00', debits: '1' });
    const metrics = await container.metrics.registry.metrics();
    expect(metrics).toMatch(/wagering_duplicate_messages_total [1-9]/);
  });

  test('stop() (SIGTERM): termina a mensagem em andamento e encerra', async () => {
    const { walletId, playerId } = await newWallet();
    const data = betData(walletId, playerId);
    let release!: () => void;
    let entered = false;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const slow: TransactionManager = {
      run: async <T>(work: (uow: UnitOfWork) => Promise<T>) => {
        entered = true;
        await gate;
        return container.transactions.run(work);
      },
    };
    const submit = new SubmitWagerTransactionUseCase(slow, container.settlement, container.events, container.ids, container.clock);
    await sendMessage(container.sqs, queues.queueUrl, wagerMessage(data), { groupId: walletId });

    const consumer = startConsumer({}, { submit });
    // Espera o processamento COMEÇAR (sem sleep fixo: o momento depende do broker).
    await waitFor(async () => entered, { timeoutMs: 20_000, description: 'message in flight' });

    const stopped = consumer.stop();
    release(); // a mensagem em andamento termina durante o shutdown
    await stopped;

    expect(await countTransactions(data.externalTransactionId)).toBe(1);
    await waitFor(queueIsEmpty(queues.queueUrl), { description: 'acked during shutdown' });
  });
});
