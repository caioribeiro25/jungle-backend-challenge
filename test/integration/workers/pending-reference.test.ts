import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { Container } from '../../../src/composition';
import { WagerTransactionKind as Kind } from '../../../src/domain/wagering/wager-transaction-kind';
import { WagerTransactionStatus as Status } from '../../../src/domain/wagering/wager-transaction-status';
import { createPendingReferenceReprocessor } from '../../../src/interface/workers/background';
import { createTestPool, resetTestDatabase } from '../support/database';
import { findInconsistentWallets, walletSnapshot } from '../support/invariants';
import { betCommand } from '../support/test-application';
import { createTestContainer } from '../support/test-container';

let a: Container;
let b: Container;
let pool: pg.Pool;

// Backoff curto para o teste: 10 ms, 20 ms, … e 3 tentativas.
const FAST_RETRY = {
  PENDING_REFERENCE_RETRY_BASE_MS: '10',
  PENDING_REFERENCE_RETRY_MAX_MS: '20',
  PENDING_REFERENCE_MAX_ATTEMPTS: '3',
};

beforeAll(async () => {
  await resetTestDatabase();
  a = await createTestContainer(FAST_RETRY);
  b = await createTestContainer(FAST_RETRY);
  pool = createTestPool();
});

afterEach(async () => {
  expect(await findInconsistentWallets(pool)).toEqual([]);
});

afterAll(async () => {
  await Promise.all([a.close(), b.close()]);
  await pool.end();
});

async function newWallet(amount = '100.00') {
  const playerId = randomUUID();
  const wallet = await a.createWallet.execute({ playerId, initialBalance: { amount, currency: 'BRL' } });
  return { walletId: wallet.id, playerId };
}

const status = async (transactionId: string) =>
  (await pool.query('SELECT status, failure_code, attempts FROM wager_transactions WHERE id = $1', [transactionId])).rows[0];

describe('worker de PENDING_REFERENCE', () => {
  test('REFUND antes da BET: quando a BET chega, o worker aplica o REFUND', async () => {
    const { walletId, playerId } = await newWallet('100.00');
    const refund = await a.submitTransaction.execute(
      betCommand(walletId, playerId, { kind: Kind.Refund, money: { amount: '30.00', currency: 'BRL' }, referenceExternalTransactionId: 'bet-late' }),
    );
    expect(refund.status).toBe(Status.PendingReference);

    // A BET chega depois — e "acorda" quem esperava por ela.
    await a.submitTransaction.execute(
      betCommand(walletId, playerId, { externalTransactionId: 'bet-late', money: { amount: '30.00', currency: 'BRL' } }),
    );
    expect(await walletSnapshot(pool, walletId)).toMatchObject({ balance: '70.00' });

    await createPendingReferenceReprocessor(a).runBatch();

    expect(await status(refund.transactionId)).toMatchObject({ status: 'PROCESSED' });
    expect(await walletSnapshot(pool, walletId)).toMatchObject({ balance: '100.00', debits: '1', credits: '2' });
    const events = await pool.query("SELECT event_type FROM outbox_messages WHERE aggregate_id = $1 ORDER BY occurred_at", [refund.transactionId]);
    expect(events.rows.map((r) => r.event_type)).toEqual(['WagerTransactionPendingReference', 'WagerTransactionProcessed']);
  });

  test('ROLLBACK antes da BET também é resolvido', async () => {
    const { walletId, playerId } = await newWallet('100.00');
    const rollback = await a.submitTransaction.execute(
      betCommand(walletId, playerId, { kind: Kind.Rollback, money: { amount: '10.00', currency: 'BRL' }, referenceExternalTransactionId: 'bet-late-2' }),
    );
    await a.submitTransaction.execute(
      betCommand(walletId, playerId, { externalTransactionId: 'bet-late-2', money: { amount: '10.00', currency: 'BRL' } }),
    );
    await createPendingReferenceReprocessor(a).runBatch();
    expect(await status(rollback.transactionId)).toMatchObject({ status: 'PROCESSED' });
    expect(await walletSnapshot(pool, walletId)).toMatchObject({ balance: '100.00' });
  });

  test('referência que nunca chega → REJECTED REFERENCE_NOT_FOUND ao esgotar as tentativas, com evento', async () => {
    const { walletId, playerId } = await newWallet('100.00');
    const refund = await a.submitTransaction.execute(
      betCommand(walletId, playerId, { kind: Kind.Refund, referenceExternalTransactionId: 'nunca-vai-chegar' }),
    );
    const worker = createPendingReferenceReprocessor(a);

    for (let i = 0; i < 20 && (await status(refund.transactionId)).status === 'PENDING_REFERENCE'; i++) {
      await Bun.sleep(30);
      await worker.runBatch();
    }

    expect(await status(refund.transactionId)).toEqual({ status: 'REJECTED', failure_code: 'REFERENCE_NOT_FOUND', attempts: 3 });
    expect(await walletSnapshot(pool, walletId)).toMatchObject({ balance: '100.00', version: 1 });
    const rejected = await pool.query(
      "SELECT payload->'data'->>'failureCode' AS code FROM outbox_messages WHERE aggregate_id = $1 AND event_type = 'WagerTransactionRejected'",
      [refund.transactionId],
    );
    expect(rejected.rows).toEqual([{ code: 'REFERENCE_NOT_FOUND' }]);
  });

  test('dois workers (duas instâncias) ao mesmo tempo: o REFUND é aplicado uma única vez', async () => {
    const { walletId, playerId } = await newWallet('100.00');
    const refunds = [];
    for (let i = 0; i < 5; i++) {
      const betId = `bet-${randomUUID()}`;
      refunds.push(
        await a.submitTransaction.execute(
          betCommand(walletId, playerId, { kind: Kind.Refund, money: { amount: '5.00', currency: 'BRL' }, referenceExternalTransactionId: betId }),
        ),
      );
      await a.submitTransaction.execute(betCommand(walletId, playerId, { externalTransactionId: betId, money: { amount: '5.00', currency: 'BRL' } }));
    }

    await Promise.all([createPendingReferenceReprocessor(a).runBatch(), createPendingReferenceReprocessor(b).runBatch()]);

    for (const refund of refunds) expect((await status(refund.transactionId)).status).toBe('PROCESSED');
    expect(await walletSnapshot(pool, walletId)).toEqual({ balance: '100.00', version: 11, debits: '5', credits: '6' });
  });
});
