import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { TransactionManager, UnitOfWork } from '../../../src/application/ports/unit-of-work';
import { SubmitWagerTransactionUseCase } from '../../../src/application/wagering/submit-wager-transaction.use-case';
import { WagerTransactionKind as Kind } from '../../../src/domain/wagering/wager-transaction-kind';
import { createTestPool, resetTestDatabase } from '../support/database';
import { findInconsistentWallets, walletSnapshot } from '../support/invariants';
import { betCommand, createTestApplication, type TestApplication } from '../support/test-application';

let app: TestApplication;
let pool: pg.Pool;

beforeAll(async () => {
  await resetTestDatabase();
  app = await createTestApplication();
  pool = createTestPool();
});

afterAll(async () => {
  await app.close();
  await pool.end();
});

async function newWallet(amount = '100.00') {
  const playerId = randomUUID();
  const wallet = await app.createWallet.execute({ playerId, initialBalance: { amount, currency: 'BRL' } });
  return { walletId: wallet.id, playerId };
}

async function eventsFor(...aggregateIds: string[]) {
  const { rows } = await pool.query<{ event_type: string; payload: { correlationId: string; data: Record<string, unknown> } }>(
    `SELECT event_type, payload FROM outbox_messages WHERE aggregate_id = ANY($1) ORDER BY occurred_at, event_type`,
    [aggregateIds],
  );
  return rows;
}

describe('eventos gravados na outbox', () => {
  test('criação de wallet com saldo → Processed (OPENING) + WalletBalanceChanged', async () => {
    const { walletId } = await newWallet('50.00');
    const { rows } = await pool.query(
      `SELECT event_type FROM outbox_messages WHERE payload->'data'->>'walletId' = $1 ORDER BY event_type`,
      [walletId],
    );
    expect(rows.map((r) => r.event_type)).toEqual(['WagerTransactionProcessed', 'WalletBalanceChanged']);
  });

  test('BET aplicada → WagerTransactionProcessed + WalletBalanceChanged, com correlationId da requisição', async () => {
    const { walletId, playerId } = await newWallet();
    const result = await app.submitTransaction.execute(betCommand(walletId, playerId), { correlationId: 'req-123' });

    const events = await eventsFor(result.transactionId, walletId);
    const balanceChanged = events.filter((e) => e.event_type === 'WalletBalanceChanged').at(-1)!;
    expect(events.filter((e) => e.payload.correlationId === 'req-123').map((e) => e.event_type).sort()).toEqual([
      'WagerTransactionProcessed',
      'WalletBalanceChanged',
    ]);
    expect(balanceChanged.payload.data).toMatchObject({
      balanceBefore: { amount: '100.00', currency: 'BRL' },
      balanceAfter: { amount: '75.00', currency: 'BRL' },
      walletVersion: 2,
    });
  });

  test('LOSS → só WagerTransactionProcessed (saldo não mudou)', async () => {
    const { walletId, playerId } = await newWallet();
    const result = await app.submitTransaction.execute(betCommand(walletId, playerId, { kind: Kind.Loss }));
    expect((await eventsFor(result.transactionId)).map((e) => e.event_type)).toEqual(['WagerTransactionProcessed']);
  });

  test('rejeição → só WagerTransactionRejected', async () => {
    const { walletId, playerId } = await newWallet('1.00');
    const result = await app.submitTransaction.execute(betCommand(walletId, playerId));
    expect((await eventsFor(result.transactionId)).map((e) => e.event_type)).toEqual(['WagerTransactionRejected']);
  });

  test('referência ausente → WagerTransactionPendingReference', async () => {
    const { walletId, playerId } = await newWallet();
    const result = await app.submitTransaction.execute(
      betCommand(walletId, playerId, { kind: Kind.Refund, referenceExternalTransactionId: 'nao-chegou' }),
    );
    expect((await eventsFor(result.transactionId)).map((e) => e.event_type)).toEqual(['WagerTransactionPendingReference']);
  });

  test('replay idempotente NÃO gera eventos novos', async () => {
    const { walletId, playerId } = await newWallet();
    const command = betCommand(walletId, playerId);
    const first = await app.submitTransaction.execute(command);
    const countAfterFirst = (await eventsFor(first.transactionId, walletId)).length;

    await Promise.all(Array.from({ length: 5 }, () => app.submitTransaction.execute(command)));
    expect((await eventsFor(first.transactionId, walletId)).length).toBe(countAfterFirst);
  });
});

describe('atomicidade: wallet, transação, ledger e outbox confirmam juntos', () => {
  /** Simula o processo morrendo DEPOIS de todo o trabalho e ANTES do COMMIT. */
  class CrashBeforeCommit implements TransactionManager {
    constructor(private readonly inner: TransactionManager) {}

    run<T>(work: (uow: UnitOfWork) => Promise<T>): Promise<T> {
      return this.inner.run(async (uow) => {
        await work(uow);
        throw new Error('process crashed before COMMIT');
      });
    }
  }

  test('queda antes do COMMIT: nada fica gravado (nem a aposta, nem o lançamento, nem o evento)', async () => {
    const { walletId, playerId } = await newWallet('100.00');
    const crashing = new SubmitWagerTransactionUseCase(
      new CrashBeforeCommit(app.transactions), app.settlement, app.events, app.ids, app.clock,
    );
    const outboxBefore = (await pool.query('SELECT count(*)::int AS n FROM outbox_messages')).rows[0].n;
    const command = betCommand(walletId, playerId);

    await expect(crashing.execute(command)).rejects.toThrow('process crashed before COMMIT');

    expect(await walletSnapshot(pool, walletId)).toEqual({ balance: '100.00', version: 1, debits: '0', credits: '1' });
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM wager_transactions WHERE external_transaction_id = $1', [command.externalTransactionId]);
    expect(rows[0].n).toBe(0);
    expect((await pool.query('SELECT count(*)::int AS n FROM outbox_messages')).rows[0].n).toBe(outboxBefore);

    // A redelivery depois do crash processa normalmente, uma única vez.
    const retried = await app.submitTransaction.execute(command);
    expect(retried).toMatchObject({ status: 'PROCESSED', idempotentReplay: false, balance: { amount: '75.00' } });
    expect((await eventsFor(retried.transactionId)).length).toBe(1);
    expect(await findInconsistentWallets(pool)).toEqual([]);
  });

  test('cada lançamento tem exatamente um WalletBalanceChanged, e vice-versa', async () => {
    const { rows } = await pool.query(`
      SELECT
        (SELECT count(*) FROM wallet_ledger_entries)::int AS entries,
        (SELECT count(*) FROM outbox_messages WHERE event_type = 'WalletBalanceChanged')::int AS balance_events,
        (SELECT count(*) FROM wallet_ledger_entries e
           WHERE NOT EXISTS (
             SELECT 1 FROM outbox_messages o
             WHERE o.event_type = 'WalletBalanceChanged'
               AND o.payload->'data'->>'transactionId' = e.transaction_id::text))::int AS entries_without_event
    `);
    expect(rows[0].entries).toBe(rows[0].balance_events);
    expect(rows[0].entries_without_event).toBe(0);
  });
});
