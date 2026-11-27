import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import {
  IdempotencyConflictError,
  WalletAlreadyExistsError,
  WalletMismatchError,
  WalletNotFoundError,
} from '../../../src/application/errors';
import { InvalidRequestError } from '../../../src/application/shared/input-guards';
import { InvalidMoneyError } from '../../../src/domain/shared/domain-error';
import { FailureCode } from '../../../src/domain/wagering/failure-code';
import { WagerTransactionKind as Kind } from '../../../src/domain/wagering/wager-transaction-kind';
import { WagerTransactionStatus as Status } from '../../../src/domain/wagering/wager-transaction-status';
import { InvalidWagerTransactionError } from '../../../src/domain/wagering/wagering-errors';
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

afterEach(async () => {
  // Invariante final de TODOS os testes.
  expect(await findInconsistentWallets(pool)).toEqual([]);
});

afterAll(async () => {
  await app.close();
  await pool.end();
});

async function newWallet(amount = '100.00') {
  const playerId = randomUUID();
  const wallet = await app.createWallet.execute({ playerId, initialBalance: { amount, currency: 'BRL' } });
  return { walletId: wallet.id, playerId, wallet };
}

describe('CreateWallet', () => {
  test('saldo inicial gera OPENING + CREDIT na mesma transação; version 1', async () => {
    const { walletId, wallet } = await newWallet('1000.00');
    expect(wallet.balance).toEqual({ amount: '1000.00', currency: 'BRL' });
    expect(wallet.version).toBe(1);
    expect(await walletSnapshot(pool, walletId)).toEqual({ balance: '1000.00', version: 1, debits: '0', credits: '1' });

    const { rows } = await pool.query("SELECT kind, status FROM wager_transactions WHERE wallet_id = $1", [walletId]);
    expect(rows).toEqual([{ kind: 'OPENING', status: 'PROCESSED' }]);
  });

  test('saldo inicial zero não gera OPENING nem lançamento', async () => {
    const { walletId } = await newWallet('0.00');
    expect(await walletSnapshot(pool, walletId)).toEqual({ balance: '0.00', version: 1, debits: '0', credits: '0' });
  });

  test('segunda wallet para o mesmo player + moeda é conflito', async () => {
    const { playerId } = await newWallet();
    await expect(app.createWallet.execute({ playerId, initialBalance: { amount: '1.00', currency: 'BRL' } })).rejects.toThrow(
      WalletAlreadyExistsError,
    );
  });

  test('10 criações simultâneas para o mesmo player → exatamente 1 wallet', async () => {
    const playerId = randomUUID();
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () =>
        app.createWallet.execute({ playerId, initialBalance: { amount: '50.00', currency: 'BRL' } }),
      ),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(rejected.every((r) => r.reason instanceof WalletAlreadyExistsError)).toBe(true);
  });

  test('playerId inválido e valor inválido são recusados antes de gravar', async () => {
    await expect(app.createWallet.execute({ playerId: 'abc', initialBalance: { amount: '1.00', currency: 'BRL' } })).rejects.toThrow(InvalidRequestError);
    await expect(app.createWallet.execute({ playerId: randomUUID(), initialBalance: { amount: '1.5', currency: 'BRL' } })).rejects.toThrow(InvalidMoneyError);
  });
});

describe('SubmitWagerTransaction — regras', () => {
  test('BET: debita e responde com o saldo', async () => {
    const { walletId, playerId } = await newWallet('1000.00');
    const result = await app.submitTransaction.execute(betCommand(walletId, playerId));
    expect(result).toMatchObject({
      status: Status.Processed,
      balance: { amount: '975.00', currency: 'BRL' },
      idempotentReplay: false,
    });
  });

  test('BET sem saldo: REJECTED persistido com INSUFFICIENT_FUNDS e saldo observado', async () => {
    const { walletId, playerId } = await newWallet('10.00');
    const result = await app.submitTransaction.execute(betCommand(walletId, playerId, { money: { amount: '10.01', currency: 'BRL' } }));
    expect(result).toMatchObject({ status: Status.Rejected, failureCode: FailureCode.InsufficientFunds, balance: { amount: '10.00' } });

    const { rows } = await pool.query('SELECT status, failure_code FROM wager_transactions WHERE id = $1', [result.transactionId]);
    expect(rows[0]).toEqual({ status: 'REJECTED', failure_code: 'INSUFFICIENT_FUNDS' });
  });

  test('LOSS: PROCESSED sem lançamento', async () => {
    const { walletId, playerId } = await newWallet('100.00');
    const result = await app.submitTransaction.execute(betCommand(walletId, playerId, { kind: Kind.Loss }));
    expect(result.status).toBe(Status.Processed);
    expect(await walletSnapshot(pool, walletId)).toMatchObject({ balance: '100.00', version: 1 });
  });

  test('BET → WIN → ROLLBACK do WIN', async () => {
    const { walletId, playerId } = await newWallet('100.00');
    const bet = betCommand(walletId, playerId, { money: { amount: '80.00', currency: 'BRL' } });
    await app.submitTransaction.execute(bet);
    const win = betCommand(walletId, playerId, {
      kind: Kind.Win, money: { amount: '150.00', currency: 'BRL' }, referenceExternalTransactionId: bet.externalTransactionId,
    });
    expect((await app.submitTransaction.execute(win)).balance.amount).toBe('170.00');

    const rollback = betCommand(walletId, playerId, {
      kind: Kind.Rollback, money: { amount: '150.00', currency: 'BRL' }, referenceExternalTransactionId: win.externalTransactionId,
    });
    expect((await app.submitTransaction.execute(rollback)).balance.amount).toBe('20.00');
    expect(await walletSnapshot(pool, walletId)).toEqual({ balance: '20.00', version: 4, debits: '2', credits: '2' });
  });

  test('REFUND reverte uma vez; o segundo REFUND é REJECTED REFERENCE_ALREADY_REVERSED', async () => {
    const { walletId, playerId } = await newWallet('100.00');
    const bet = betCommand(walletId, playerId, { money: { amount: '30.00', currency: 'BRL' } });
    await app.submitTransaction.execute(bet);

    const refund = (id: string) =>
      betCommand(walletId, playerId, {
        externalTransactionId: id, kind: Kind.Refund, money: { amount: '30.00', currency: 'BRL' }, referenceExternalTransactionId: bet.externalTransactionId,
      });
    expect((await app.submitTransaction.execute(refund('refund-1'))).status).toBe(Status.Processed);
    expect(await app.submitTransaction.execute(refund('refund-2'))).toMatchObject({
      status: Status.Rejected, failureCode: FailureCode.ReferenceAlreadyReversed, balance: { amount: '100.00' },
    });
  });

  test('REFUND antes da BET: PENDING_REFERENCE persistido, saldo intacto', async () => {
    const { walletId, playerId } = await newWallet('100.00');
    const result = await app.submitTransaction.execute(
      betCommand(walletId, playerId, { kind: Kind.Refund, referenceExternalTransactionId: 'bet-que-ainda-nao-chegou' }),
    );
    expect(result).toMatchObject({ status: Status.PendingReference, balance: { amount: '100.00' } });

    const { rows } = await pool.query('SELECT status, next_attempt_at IS NOT NULL AS scheduled FROM wager_transactions WHERE id = $1', [result.transactionId]);
    expect(rows[0]).toEqual({ status: 'PENDING_REFERENCE', scheduled: true });
  });

  test('wallet inexistente, de outro player ou outra moeda: erro sem gravar nada', async () => {
    const { walletId, playerId } = await newWallet('100.00');
    const countBefore = (await pool.query('SELECT count(*)::int AS n FROM wager_transactions')).rows[0].n;

    await expect(app.submitTransaction.execute(betCommand(randomUUID(), playerId))).rejects.toThrow(WalletNotFoundError);
    await expect(app.submitTransaction.execute(betCommand(walletId, randomUUID()))).rejects.toThrow(WalletMismatchError);
    await expect(app.submitTransaction.execute(betCommand(walletId, playerId, { money: { amount: '1.00', currency: 'USD' } }))).rejects.toThrow(WalletMismatchError);

    expect((await pool.query('SELECT count(*)::int AS n FROM wager_transactions')).rows[0].n).toBe(countBefore);
  });

  test('OPENING submetido de fora é recusado', async () => {
    const { walletId, playerId } = await newWallet();
    await expect(app.submitTransaction.execute(betCommand(walletId, playerId, { kind: Kind.Opening }))).rejects.toThrow(InvalidWagerTransactionError);
  });
});

describe('SubmitWagerTransaction — idempotência', () => {
  test('replay devolve o resultado ORIGINAL, inclusive o saldo daquele momento', async () => {
    const { walletId, playerId } = await newWallet('100.00');
    const command = betCommand(walletId, playerId, { money: { amount: '10.00', currency: 'BRL' } });
    const first = await app.submitTransaction.execute(command);

    await app.submitTransaction.execute(betCommand(walletId, playerId)); // saldo muda depois

    const replay = await app.submitTransaction.execute(command);
    expect(replay).toEqual({ ...first, idempotentReplay: true });
    expect(replay.balance.amount).toBe('90.00');
  });

  test('replay de uma rejeição devolve a mesma rejeição (não tenta de novo)', async () => {
    const { walletId, playerId } = await newWallet('5.00');
    const command = betCommand(walletId, playerId, { money: { amount: '10.00', currency: 'BRL' } });
    const first = await app.submitTransaction.execute(command);
    await app.submitTransaction.execute(betCommand(walletId, playerId, { kind: Kind.Win, money: { amount: '100.00', currency: 'BRL' } }));

    expect(await app.submitTransaction.execute(command)).toEqual({ ...first, idempotentReplay: true });
  });

  test('mesma key com payload diferente é CONFLITO, não replay', async () => {
    const { walletId, playerId } = await newWallet('100.00');
    const command = betCommand(walletId, playerId);
    await app.submitTransaction.execute(command);
    await expect(app.submitTransaction.execute({ ...command, money: { amount: '26.00', currency: 'BRL' } })).rejects.toThrow(IdempotencyConflictError);
  });

  test('mesmo id externo com outra key é conflito', async () => {
    const { walletId, playerId } = await newWallet('100.00');
    const command = betCommand(walletId, playerId);
    await app.submitTransaction.execute(command);
    await expect(app.submitTransaction.execute({ ...command, idempotencyKey: 'outra-key' })).rejects.toThrow(IdempotencyConflictError);
  });
});

describe('Concorrência (paralelismo real contra o Postgres)', () => {
  test('cenário obrigatório: 100.00, duas BETs de 80.00 simultâneas', async () => {
    const { walletId, playerId } = await newWallet('100.00');
    const bet = () => app.submitTransaction.execute(betCommand(walletId, playerId, { money: { amount: '80.00', currency: 'BRL' } }));

    const results = await Promise.all([bet(), bet()]);

    expect(results.map((r) => r.status).sort()).toEqual([Status.Processed, Status.Rejected]);
    expect(results.find((r) => r.status === Status.Rejected)!.failureCode).toBe(FailureCode.InsufficientFunds);
    expect(await walletSnapshot(pool, walletId)).toEqual({ balance: '20.00', version: 2, debits: '1', credits: '1' });
  });

  test('a mesma BET enviada 50 vezes em paralelo → um único débito, 49 replays idênticos', async () => {
    const { walletId, playerId } = await newWallet('100.00');
    const command = betCommand(walletId, playerId, { money: { amount: '10.00', currency: 'BRL' } });

    const results = await Promise.all(Array.from({ length: 50 }, () => app.submitTransaction.execute(command)));

    expect(results.filter((r) => !r.idempotentReplay)).toHaveLength(1);
    expect(new Set(results.map((r) => r.transactionId)).size).toBe(1);
    expect(new Set(results.map((r) => r.balance.amount))).toEqual(new Set(['90.00']));
    expect(await walletSnapshot(pool, walletId)).toMatchObject({ balance: '90.00', debits: '1' });
  });

  test('hot wallet: 30 BETs de 10.00 sobre 200.00 → exatamente 20 aceitas, saldo 0.00', async () => {
    const { walletId, playerId } = await newWallet('200.00');
    const results = await Promise.all(
      Array.from({ length: 30 }, () =>
        app.submitTransaction.execute(betCommand(walletId, playerId, { money: { amount: '10.00', currency: 'BRL' } })),
      ),
    );
    expect(results.filter((r) => r.status === Status.Processed)).toHaveLength(20);
    expect(results.filter((r) => r.failureCode === FailureCode.InsufficientFunds)).toHaveLength(10);
    expect(await walletSnapshot(pool, walletId)).toEqual({ balance: '0.00', version: 21, debits: '20', credits: '1' });
  });

  test('wallets distintas em paralelo: 10 wallets × 10 BETs, todas corretas', async () => {
    const wallets = await Promise.all(Array.from({ length: 10 }, () => newWallet('100.00')));
    await Promise.all(
      wallets.flatMap(({ walletId, playerId }) =>
        Array.from({ length: 10 }, () =>
          app.submitTransaction.execute(betCommand(walletId, playerId, { money: { amount: '7.00', currency: 'BRL' } })),
        ),
      ),
    );
    for (const { walletId } of wallets) {
      expect(await walletSnapshot(pool, walletId)).toEqual({ balance: '30.00', version: 11, debits: '10', credits: '1' });
    }
  });
});
