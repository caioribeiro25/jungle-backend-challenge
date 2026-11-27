import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { FailureCode } from '../../../src/domain/wagering/failure-code';
import { WagerTransactionStatus as Status } from '../../../src/domain/wagering/wager-transaction-status';
import type { Container } from '../../../src/composition';
import { statusForResult } from '../../../src/interface/http/controllers';
import { createTestPool, resetTestDatabase } from '../support/database';
import { findInconsistentWallets, walletSnapshot } from '../support/invariants';
import { betCommand } from '../support/test-application';
import { createTestContainer } from '../support/test-container';

let container: Container;
let pool: pg.Pool;

beforeAll(async () => {
  await resetTestDatabase();
  container = await createTestContainer();
  pool = createTestPool();
});

afterEach(async () => {
  expect(await findInconsistentWallets(pool)).toEqual([]);
});

afterAll(async () => {
  await container.close();
  await pool.end();
});

async function newWallet(amount = '100.00') {
  const playerId = randomUUID();
  const wallet = await container.createWallet.execute({ playerId, initialBalance: { amount, currency: 'BRL' } });
  return { walletId: wallet.id, playerId };
}

const request = { correlationId: 'corr-failed', causationId: 'msg-failed' };

describe('RecordPermanentFailure (status FAILED)', () => {
  test('grava FAILED com código e saldo observado, sem mexer no saldo, e publica WagerTransactionFailed', async () => {
    const { walletId, playerId } = await newWallet('100.00');
    const command = betCommand(walletId, playerId);

    const result = await container.recordPermanentFailure.execute(command, request);

    expect(result).toEqual({
      transactionId: expect.any(String),
      status: Status.Failed,
      balance: { amount: '100.00', currency: 'BRL' },
      failureCode: FailureCode.PermanentInfrastructureFailure,
      idempotentReplay: false,
    });
    expect(await walletSnapshot(pool, walletId)).toMatchObject({ balance: '100.00', version: 1, debits: '0' });
    const { rows } = await pool.query(
      `SELECT event_type, payload->>'correlationId' AS correlation, payload->'data'->>'failureCode' AS code
       FROM outbox_messages WHERE aggregate_id = $1`,
      [result!.transactionId],
    );
    expect(rows).toEqual([{ event_type: 'WagerTransactionFailed', correlation: 'corr-failed', code: 'PERMANENT_INFRASTRUCTURE_FAILURE' }]);
  });

  test('é definitivo para a idempotency key: o reenvio devolve o mesmo FAILED (replay), sem debitar', async () => {
    const { walletId, playerId } = await newWallet('100.00');
    const command = betCommand(walletId, playerId);
    const failed = await container.recordPermanentFailure.execute(command, request);

    await container.submitTransaction.execute(betCommand(walletId, playerId)); // saldo muda depois

    const replay = await container.submitTransaction.execute(command);
    expect(replay).toEqual({ ...failed!, idempotentReplay: true });
    expect(replay.balance.amount).toBe('100.00'); // saldo observado na decisão, não o atual
    expect(statusForResult(replay)).toBe(422);
  });

  test('operação já decidida antes: não altera nada e devolve o registro existente', async () => {
    const { walletId, playerId } = await newWallet('100.00');
    const command = betCommand(walletId, playerId);
    const processed = await container.submitTransaction.execute(command);

    const result = await container.recordPermanentFailure.execute(command, request);

    expect(result).toMatchObject({ transactionId: processed.transactionId, status: Status.Processed, idempotentReplay: true });
    expect(await walletSnapshot(pool, walletId)).toMatchObject({ debits: '1' });
  });

  test('wallet inexistente ou de outro player: nada é gravado (vai para a DLQ com o próprio código)', async () => {
    const { walletId } = await newWallet();
    const before = (await pool.query('SELECT count(*)::int AS n FROM wager_transactions')).rows[0].n;

    expect(await container.recordPermanentFailure.execute(betCommand(randomUUID(), randomUUID()), request)).toBeUndefined();
    expect(await container.recordPermanentFailure.execute(betCommand(walletId, randomUUID()), request)).toBeUndefined();

    expect((await pool.query('SELECT count(*)::int AS n FROM wager_transactions')).rows[0].n).toBe(before);
  });

  test('o banco aceita FAILED e o mantém terminal (trigger)', async () => {
    const { walletId, playerId } = await newWallet();
    const result = await container.recordPermanentFailure.execute(betCommand(walletId, playerId), request);
    await expect(
      pool.query("UPDATE wager_transactions SET status = 'PENDING', failure_code = NULL WHERE id = $1", [result!.transactionId]),
    ).rejects.toThrow('is terminal and cannot change');
  });
});
