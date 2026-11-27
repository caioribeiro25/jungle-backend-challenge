import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { EventPublisher } from '../../../src/application/ports/event-publisher';
import type { TransactionManager, UnitOfWork } from '../../../src/application/ports/unit-of-work';
import { OutboxRelay } from '../../../src/application/messaging/outbox-relay';
import type { Container } from '../../../src/composition';
import type { OutboxMessage } from '../../../src/domain/messaging/outbox-message';
import { ExponentialBackoff } from '../../../src/domain/shared/exponential-backoff';
import { SqsEventPublisher } from '../../../src/infrastructure/messaging/sqs-event-publisher';
import { createOutboxRelay } from '../../../src/interface/workers/background';
import { createTestPool, resetTestDatabase } from '../support/database';
import { createTestQueues, drainMessages } from '../support/sqs';
import { createTestContainer } from '../support/test-container';

let a: Container; // "instância A"
let b: Container; // "instância B" — outro processo, outro pool de conexões
let pool: pg.Pool;
let queues: Awaited<ReturnType<typeof createTestQueues>>;

beforeAll(async () => {
  await resetTestDatabase();
  a = await createTestContainer({ OUTBOX_BATCH_SIZE: '10' });
  b = await createTestContainer({ OUTBOX_BATCH_SIZE: '10' });
  pool = createTestPool();
  queues = await createTestQueues(a.sqs, 'outbox');
});

beforeEach(async () => {
  // Cada teste começa sem pendências de testes anteriores.
  await drainOutbox();
  await drainMessages(a.sqs, queues.eventsUrl, 0);
});

afterAll(async () => {
  await queues.destroy();
  await Promise.all([a.close(), b.close()]);
  await pool.end();
});

/** Publicador espião: registra cada publicação e pode falhar sob demanda. */
class SpyPublisher implements EventPublisher {
  readonly published: string[] = [];
  constructor(
    private readonly inner?: EventPublisher,
    private readonly options: { delayMs?: number; failFor?: Set<string> } = {},
  ) {}

  async publish(message: OutboxMessage): Promise<void> {
    if (this.options.delayMs) await Bun.sleep(this.options.delayMs);
    if (this.options.failFor?.has(message.id)) throw new Error('broker unavailable');
    await this.inner?.publish(message);
    this.published.push(message.id);
  }
}

async function generateEvents(bets: number) {
  const playerId = randomUUID();
  const wallet = await a.createWallet.execute({ playerId, initialBalance: { amount: '1000.00', currency: 'BRL' } });
  for (let i = 0; i < bets; i++) {
    const externalTransactionId = `tx-${randomUUID()}`;
    await a.submitTransaction.execute({
      idempotencyKey: `p:${externalTransactionId}`,
      providerId: 'provider-a',
      externalTransactionId,
      playerId,
      walletId: wallet.id,
      roundId: 'r-1',
      gameId: 'g-1',
      kind: 'BET' as never,
      money: { amount: '1.00', currency: 'BRL' },
    });
  }
  return wallet.id;
}

async function pendingCount(): Promise<number> {
  return (await pool.query('SELECT count(*)::int AS n FROM outbox_messages WHERE published_at IS NULL')).rows[0].n;
}

/** Limpeza entre testes: dá como publicado o que sobrou (inclusive eventos em backoff de propósito). */
async function drainOutbox() {
  await pool.query('UPDATE outbox_messages SET published_at = now() WHERE published_at IS NULL');
}

function relayWith(container: Container, publisher: EventPublisher, transactions: TransactionManager = container.transactions) {
  return new OutboxRelay(
    transactions,
    publisher,
    ExponentialBackoff.of({ baseDelayMs: 60_000, maxDelayMs: 60_000, maxAttempts: Number.MAX_SAFE_INTEGER }),
    container.clock,
    container.logger,
    container.metrics,
    10,
  );
}

describe('OutboxRelay', () => {
  test('publica os pendentes no SQS e marca como publicados', async () => {
    await generateEvents(3);
    const expected = await pendingCount();
    expect(expected).toBe(2 + 3 * 2); // abertura (2) + 3 BETs × (Processed + BalanceChanged)

    const relay = createOutboxRelay(a, new SqsEventPublisher(a.sqs, queues.eventsUrl));
    while ((await pendingCount()) > 0) await relay.relayBatch();

    const messages = await drainMessages(a.sqs, queues.eventsUrl);
    expect(messages).toHaveLength(expected);
    const envelope = JSON.parse(messages[0]!.Body!);
    // Compara ANTES do toMatchObject: o matcher assimétrico do Bun pode alterar o objeto recebido.
    expect(messages[0]!.MessageAttributes?.eventType?.StringValue).toBe(envelope.eventType);
    expect(messages[0]!.MessageAttributes?.eventId?.StringValue).toBe(envelope.eventId);
    expect(envelope).toMatchObject({ eventId: expect.any(String), eventType: expect.any(String), version: 1 });
  });

  test('dois publicadores concorrentes sobre a mesma outbox: cada evento publicado exatamente uma vez', async () => {
    await generateEvents(30);
    const total = await pendingCount();
    const spyA = new SpyPublisher(undefined, { delayMs: 5 });
    const spyB = new SpyPublisher(undefined, { delayMs: 5 });
    const relayA = relayWith(a, spyA);
    const relayB = relayWith(b, spyB);

    const runUntilEmpty = async (relay: OutboxRelay) => {
      while ((await pendingCount()) > 0) await relay.relayBatch();
    };
    await Promise.all([runUntilEmpty(relayA), runUntilEmpty(relayB)]);

    const all = [...spyA.published, ...spyB.published];
    expect(all).toHaveLength(total);
    expect(new Set(all).size).toBe(total); // nenhuma duplicata
    expect(spyA.published.length).toBeGreaterThan(0); // os dois trabalharam
    expect(spyB.published.length).toBeGreaterThan(0);
  });

  test('morre depois de publicar e antes do COMMIT: outra instância republica; nada se perde', async () => {
    await generateEvents(1);
    const total = await pendingCount();
    const sqsPublisher = new SqsEventPublisher(a.sqs, queues.eventsUrl);

    const crashBeforeCommit: TransactionManager = {
      run: <T>(work: (uow: UnitOfWork) => Promise<T>) =>
        a.transactions.run(async (uow) => {
          await work(uow);
          throw new Error('process killed before COMMIT');
        }),
    };
    const dying = new SpyPublisher(sqsPublisher);
    await expect(relayWith(a, dying, crashBeforeCommit).relayBatch()).rejects.toThrow('process killed');
    expect(dying.published).toHaveLength(total); // publicou…
    expect(await pendingCount()).toBe(total); // …mas o banco não registrou

    const survivor = new SpyPublisher(sqsPublisher);
    await relayWith(b, survivor).relayBatch();
    expect(survivor.published.sort()).toEqual([...dying.published].sort()); // republicou os mesmos eventIds
    expect(await pendingCount()).toBe(0);

    // A duplicata é segura: mesmo eventId → o SQS FIFO descarta a segunda cópia.
    const delivered = await drainMessages(a.sqs, queues.eventsUrl);
    expect(delivered).toHaveLength(total);
  });

  test('falha ao publicar: agenda nova tentativa e segura os eventos seguintes do mesmo agregado', async () => {
    const walletId = await generateEvents(1);
    const { rows } = await pool.query<{ id: string; aggregate_id: string }>(
      `SELECT id, aggregate_id FROM outbox_messages WHERE published_at IS NULL AND aggregate_id = $1 ORDER BY occurred_at, id`,
      [walletId],
    );
    expect(rows).toHaveLength(2); // WalletBalanceChanged da abertura e da BET
    const [first, second] = rows;

    const spy = new SpyPublisher(undefined, { failFor: new Set([first!.id]) });
    await relayWith(a, spy).relayBatch();

    expect(spy.published).not.toContain(first!.id);
    expect(spy.published).not.toContain(second!.id); // não fura a fila do agregado
    const failed = await pool.query(
      'SELECT attempts, last_error, next_attempt_at > now() AS deferred, published_at FROM outbox_messages WHERE id = $1',
      [first!.id],
    );
    expect(failed.rows[0]).toEqual({ attempts: 1, last_error: 'Error: broker unavailable', deferred: true, published_at: null });
  });

  test('expõe outbox lag e pendências como métrica', async () => {
    await generateEvents(1);
    const spy = new SpyPublisher(undefined, { failFor: new Set(['nenhum']) });
    await relayWith(a, spy).relayBatch();
    const metrics = await a.metrics.registry.metrics();
    expect(metrics).toContain('wagering_outbox_pending_messages');
    expect(metrics).toContain('wagering_outbox_lag_seconds');
    expect(metrics).toMatch(/wagering_outbox_publish_total\{result="published"\} \d+/);
  });
});
