import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type pg from 'pg';
import {
  createTestPool,
  expectPgError,
  initTestOrm,
  inTransaction,
  resetTestDatabase,
} from '../support/database';
import {
  applyMovement,
  insertEntry,
  insertTransaction,
  insertWallet,
  seedWallet,
} from '../support/fixtures';

/**
 * Prova que as invariantes vivem no SCHEMA: cada teste tenta violar uma regra
 * com SQL direto (simulando um bug no código) e espera que o Postgres recuse.
 */

let pool: pg.Pool;

beforeAll(async () => {
  await resetTestDatabase();
  pool = createTestPool();
});

afterAll(async () => {
  await pool.end();
});

describe('migrations', () => {
  test('são reversíveis: down de todas → up de novo', async () => {
    const tables = async () => {
      const { rows } = await pool.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM information_schema.tables
         WHERE table_schema = 'public' AND table_name <> 'schema_migrations'`,
      );
      return rows[0]!.n;
    };

    const orm = await initTestOrm();
    try {
      expect(await tables()).toBe('5');
      await orm.migrator.down({ to: 0 });
      expect(await tables()).toBe('0');
      await orm.migrator.up();
      expect(await tables()).toBe('5');
    } finally {
      await orm.close(true);
    }
  });
});

describe('wallets', () => {
  test('saldo negativo é recusado', async () => {
    await expectPgError(() => insertWallet(pool, { balance: '-0.01' }), '23514', 'ck_wallets_balance_non_negative');
  });

  test('no máximo uma wallet por player + moeda', async () => {
    const first = await insertWallet(pool);
    await expectPgError(
      () => insertWallet(pool, { player_id: first.player_id }),
      '23505',
      'uq_wallets_player_currency',
    );
    // mesma pessoa, outra moeda: permitido
    await insertWallet(pool, { player_id: first.player_id, currency: 'USD' });
  });

  test('moeda fora do formato ISO-4217 é recusada', async () => {
    await expectPgError(() => insertWallet(pool, { currency: 'brl' }), '23514', 'ck_wallets_currency_iso4217');
  });

  test('saldo não muda sem version + 1', async () => {
    const w = await insertWallet(pool);
    await expectPgError(
      () => pool.query("UPDATE wallets SET balance = '5.00' WHERE id = $1", [w.id]),
      '23514',
      'version must increase by exactly 1',
    );
  });

  test('version não muda sem o saldo mudar', async () => {
    const w = await insertWallet(pool);
    await expectPgError(
      () => pool.query('UPDATE wallets SET version = version + 1 WHERE id = $1', [w.id]),
      '23514',
      'version can only change when balance changes',
    );
  });

  test('player e moeda são imutáveis', async () => {
    const w = await insertWallet(pool);
    await expectPgError(
      () => pool.query("UPDATE wallets SET currency = 'USD' WHERE id = $1", [w.id]),
      '23514',
      'identity columns are immutable',
    );
  });

  test('wallet não pode ser apagada', async () => {
    const w = await insertWallet(pool);
    await expectPgError(() => pool.query('DELETE FROM wallets WHERE id = $1', [w.id]), '23514', 'is forbidden');
  });

  test('wallet aberta com saldo, sem lançamento de abertura, falha no COMMIT', async () => {
    await expectPgError(
      () => inTransaction(pool, (c) => insertWallet(c, { balance: '100.00' })),
      '23514',
      'balance changed without a ledger entry',
    );
  });

  test('saldo alterado sem lançamento falha no COMMIT, mesmo com version correta', async () => {
    const w = await seedWallet(pool, '100.00');
    await expectPgError(
      () =>
        inTransaction(pool, (c) =>
          c.query("UPDATE wallets SET balance = '20.00', version = 2 WHERE id = $1", [w.id]),
        ),
      '23514',
      'do not match last ledger entry',
    );
  });
});

describe('wager_transactions', () => {
  test('idempotency key é única por provider', async () => {
    const w = await insertWallet(pool);
    await insertTransaction(pool, w, { idempotency_key: 'k-1', external_transaction_id: 'e-1' });
    await expectPgError(
      () => insertTransaction(pool, w, { idempotency_key: 'k-1', external_transaction_id: 'e-2' }),
      '23505',
      'uq_wager_idempotency_key',
    );
    // mesma key em outro provider: permitido
    await insertTransaction(pool, w, { provider_id: 'provider-b', idempotency_key: 'k-1', external_transaction_id: 'e-1' });
  });

  test('id externo é único por provider', async () => {
    const w = await insertWallet(pool);
    await insertTransaction(pool, w, { external_transaction_id: 'dup', idempotency_key: 'a' });
    await expectPgError(
      () => insertTransaction(pool, w, { external_transaction_id: 'dup', idempotency_key: 'b' }),
      '23505',
      'uq_wager_external_id',
    );
  });

  test('transação de outro player para a wallet é recusada', async () => {
    const w = await insertWallet(pool);
    const other = await insertWallet(pool);
    await expectPgError(
      () => insertTransaction(pool, w, { player_id: other.player_id }),
      '23503',
      'fk_wager_wallet',
    );
  });

  test('transação em moeda diferente da wallet é recusada', async () => {
    const w = await insertWallet(pool);
    await expectPgError(() => insertTransaction(pool, w, { currency: 'USD' }), '23503', 'fk_wager_wallet');
  });

  test.each(['REFUND', 'ROLLBACK'])('%s sem referência é recusado', async (kind) => {
    const w = await insertWallet(pool);
    await expectPgError(() => insertTransaction(pool, w, { kind }), '23514', 'ck_wager_reference_required');
  });

  test('referência de outra rodada é recusada', async () => {
    const w = await insertWallet(pool);
    const bet = await insertTransaction(pool, w, { round_id: 'round-1' });
    await expectPgError(
      () =>
        insertTransaction(pool, w, {
          kind: 'REFUND',
          round_id: 'round-2',
          reference_transaction_id: bet.id,
          reference_external_transaction_id: bet.external_transaction_id,
        }),
      '23503',
      'fk_wager_reference',
    );
  });

  test('referência com id externo que não bate é recusada', async () => {
    const w = await insertWallet(pool);
    const bet = await insertTransaction(pool, w);
    await expectPgError(
      () =>
        insertTransaction(pool, w, {
          kind: 'REFUND',
          reference_transaction_id: bet.id,
          reference_external_transaction_id: 'outro-id',
        }),
      '23503',
      'fk_wager_reference',
    );
  });

  test('REFUND só pode referenciar BET', async () => {
    const w = await insertWallet(pool);
    const win = await insertTransaction(pool, w, { kind: 'WIN' });
    await expectPgError(
      () =>
        insertTransaction(pool, w, {
          kind: 'REFUND',
          reference_transaction_id: win.id,
          reference_external_transaction_id: win.external_transaction_id,
        }),
      '23514',
      'REFUND can only reference a BET',
    );
  });

  test('status terminal não muda', async () => {
    const w = await insertWallet(pool);
    const tx = await insertTransaction(pool, w, { status: 'REJECTED', failure_code: 'INSUFFICIENT_FUNDS' });
    await expectPgError(
      () => pool.query("UPDATE wager_transactions SET status = 'PENDING', failure_code = NULL WHERE id = $1", [tx.id]),
      '23514',
      'is terminal and cannot change',
    );
  });

  test('campos de negócio são imutáveis mesmo enquanto pendente', async () => {
    const w = await insertWallet(pool);
    const tx = await insertTransaction(pool, w, { status: 'PENDING_REFERENCE', kind: 'WIN', reference_external_transaction_id: 'x' });
    await expectPgError(
      () => pool.query("UPDATE wager_transactions SET amount = '999.00' WHERE id = $1", [tx.id]),
      '23514',
      'business columns are immutable',
    );
  });

  test('REJECTED sem failure_code é recusado', async () => {
    const w = await insertWallet(pool);
    await expectPgError(() => insertTransaction(pool, w, { status: 'REJECTED' }), '23514', 'ck_wager_failure_code');
  });

  test('transação não pode ser apagada', async () => {
    const w = await insertWallet(pool);
    const tx = await insertTransaction(pool, w);
    await expectPgError(() => pool.query('DELETE FROM wager_transactions WHERE id = $1', [tx.id]), '23514', 'is forbidden');
  });

  test('a mesma transação não é revertida duas vezes (nem por REFUND + ROLLBACK)', async () => {
    const w = await seedWallet(pool, '100.00');
    const bet = await inTransaction(pool, (c) => applyMovement(c, w.id, { kind: 'BET', direction: 'DEBIT', amount: '30.00' }));
    await inTransaction(pool, (c) =>
      applyMovement(c, w.id, { kind: 'REFUND', direction: 'CREDIT', amount: '30.00', reference: bet }),
    );

    await expectPgError(
      () =>
        inTransaction(pool, (c) =>
          applyMovement(c, w.id, { kind: 'ROLLBACK', direction: 'CREDIT', amount: '30.00', reference: bet }),
        ),
      '23505',
      'uq_wager_reversal_once',
    );
  });
});

describe('wallet_ledger_entries', () => {
  async function walletWithEntry() {
    const w = await seedWallet(pool, '100.00');
    const { rows } = await pool.query<{ id: string }>('SELECT id FROM wallet_ledger_entries WHERE wallet_id = $1', [w.id]);
    return { wallet: w, entryId: rows[0]!.id };
  }

  test('UPDATE é proibido', async () => {
    const { entryId } = await walletWithEntry();
    await expectPgError(
      () => pool.query("UPDATE wallet_ledger_entries SET amount = '1.00' WHERE id = $1", [entryId]),
      '23514',
      'is forbidden',
    );
  });

  test('DELETE é proibido', async () => {
    const { entryId } = await walletWithEntry();
    await expectPgError(() => pool.query('DELETE FROM wallet_ledger_entries WHERE id = $1', [entryId]), '23514', 'is forbidden');
  });

  test('TRUNCATE é proibido', async () => {
    await expectPgError(() => pool.query('TRUNCATE wallet_ledger_entries CASCADE'), '23514', 'is forbidden');
  });

  test('aritmética errada é recusada', async () => {
    const w = await insertWallet(pool);
    const tx = await insertTransaction(pool, w, { kind: 'WIN' });
    await expectPgError(
      () =>
        insertEntry(pool, {
          wallet_id: w.id, transaction_id: tx.id, wallet_version: 2, direction: 'CREDIT',
          amount: '10.00', currency: 'BRL', balance_before: '0.00', balance_after: '11.00',
        }),
      '23514',
      'ck_ledger_arithmetic',
    );
  });

  test('encadeamento quebrado é recusado (balance_before ≠ balance_after anterior)', async () => {
    const w = await seedWallet(pool, '100.00');
    await expectPgError(
      () =>
        inTransaction(pool, async (c) => {
          const tx = await insertTransaction(c, w, { status: 'PROCESSED', balance_after: '40.00', processed_at: 'now' });
          await insertEntry(c, {
            wallet_id: w.id, transaction_id: tx.id, wallet_version: 2, direction: 'DEBIT',
            amount: '10.00', currency: 'BRL', balance_before: '50.00', balance_after: '40.00',
          });
        }),
      '23514',
      'chain broken',
    );
  });

  test('lançamento em moeda diferente da transação é recusado', async () => {
    const w = await insertWallet(pool);
    const tx = await insertTransaction(pool, w, { kind: 'WIN' });
    await expectPgError(
      () =>
        insertEntry(pool, {
          wallet_id: w.id, transaction_id: tx.id, wallet_version: 2, direction: 'CREDIT',
          amount: '10.00', currency: 'USD', balance_before: '0.00', balance_after: '10.00',
        }),
      '23503',
      'fk_ledger_transaction',
    );
  });

  test('lançamento para transação não PROCESSED falha no COMMIT', async () => {
    const w = await insertWallet(pool);
    await expectPgError(
      () =>
        inTransaction(pool, async (c) => {
          const tx = await insertTransaction(c, w, { kind: 'WIN', status: 'PENDING' });
          await insertEntry(c, {
            wallet_id: w.id, transaction_id: tx.id, wallet_version: 2, direction: 'CREDIT',
            amount: '10.00', currency: 'BRL', balance_before: '0.00', balance_after: '10.00',
          });
          await c.query("UPDATE wallets SET balance = '10.00', version = 2 WHERE id = $1", [w.id]);
        }),
      '23514',
      'entry for transaction in status PENDING',
    );
  });

  test('BET com lançamento de CRÉDITO falha no COMMIT', async () => {
    const w = await insertWallet(pool);
    await expectPgError(
      () =>
        inTransaction(pool, async (c) => {
          const tx = await insertTransaction(c, w, { kind: 'BET', status: 'PROCESSED', balance_after: '10.00', processed_at: 'now' });
          await insertEntry(c, {
            wallet_id: w.id, transaction_id: tx.id, wallet_version: 2, direction: 'CREDIT',
            amount: '10.00', currency: 'BRL', balance_before: '0.00', balance_after: '10.00',
          });
          await c.query("UPDATE wallets SET balance = '10.00', version = 2 WHERE id = $1", [w.id]);
        }),
      '23514',
      'direction CREDIT is not valid for BET',
    );
  });

  test('transação PROCESSED que move saldo, sem lançamento, falha no COMMIT', async () => {
    const w = await seedWallet(pool, '100.00');
    await expectPgError(
      () =>
        inTransaction(pool, (c) =>
          insertTransaction(c, w, { kind: 'BET', status: 'PROCESSED', balance_after: '90.00', processed_at: 'now' }),
        ),
      '23514',
      'is PROCESSED but has no ledger entry',
    );
  });

  test('LOSS PROCESSED sem lançamento é válido', async () => {
    const w = await seedWallet(pool, '100.00');
    await inTransaction(pool, (c) =>
      insertTransaction(c, w, { kind: 'LOSS', amount: '0.00', status: 'PROCESSED', balance_after: '100.00', processed_at: 'now' }),
    );
  });

  test('LOST UPDATE: dois débitos concorrentes SEM lock — o banco aceita só um', async () => {
    // Simula código com bug: as duas transações leem a wallet sem FOR UPDATE,
    // calculam 100 − 80 = 20 sobre a mesma version 1 e tentam gravar a version 2.
    const w = await seedWallet(pool, '100.00');
    const c1 = await pool.connect();
    const c2 = await pool.connect();

    const debitWithoutLock = async (c: pg.PoolClient) => {
      await c.query('BEGIN');
      const tx = await insertTransaction(c, w, { amount: '80.00', status: 'PROCESSED', balance_after: '20.00', processed_at: 'now' });
      await insertEntry(c, {
        wallet_id: w.id, transaction_id: tx.id, wallet_version: 2, direction: 'DEBIT',
        amount: '80.00', currency: 'BRL', balance_before: '100.00', balance_after: '20.00',
      });
      await c.query("UPDATE wallets SET balance = '20.00', version = 2 WHERE id = $1", [w.id]);
      await c.query('COMMIT');
    };

    try {
      // c1 grava a version 2 mas ainda não comitou; c2 começa e fica bloqueado
      // no índice único esperando c1 decidir.
      await c1.query('BEGIN');
      const tx1 = await insertTransaction(c1, w, { amount: '80.00', status: 'PROCESSED', balance_after: '20.00', processed_at: 'now' });
      await insertEntry(c1, {
        wallet_id: w.id, transaction_id: tx1.id, wallet_version: 2, direction: 'DEBIT',
        amount: '80.00', currency: 'BRL', balance_before: '100.00', balance_after: '20.00',
      });
      const second = debitWithoutLock(c2).catch(async (e) => {
        await c2.query('ROLLBACK');
        throw e;
      });
      await c1.query("UPDATE wallets SET balance = '20.00', version = 2 WHERE id = $1", [w.id]);
      await c1.query('COMMIT');

      await expectPgError(() => second, '23505', 'uq_ledger_wallet_version');
    } finally {
      c1.release();
      c2.release();
    }

    const { rows } = await pool.query<{ balance: string; debits: string }>(
      `SELECT w.balance,
              (SELECT count(*)::text FROM wallet_ledger_entries e WHERE e.wallet_id = w.id AND e.direction = 'DEBIT') AS debits
       FROM wallets w WHERE w.id = $1`,
      [w.id],
    );
    expect(rows[0]).toEqual({ balance: '20.00', debits: '1' });
  });

  test('invariante: saldo == soma do ledger depois de uma sequência válida', async () => {
    const w = await seedWallet(pool, '100.00');
    const bet = await inTransaction(pool, (c) => applyMovement(c, w.id, { kind: 'BET', direction: 'DEBIT', amount: '80.00' }));
    const win = await inTransaction(pool, (c) => applyMovement(c, w.id, { kind: 'WIN', direction: 'CREDIT', amount: '150.00', reference: bet }));
    await inTransaction(pool, (c) => applyMovement(c, w.id, { kind: 'ROLLBACK', direction: 'DEBIT', amount: '150.00', reference: win }));

    const { rows } = await pool.query<{ stored: string; from_ledger: string; version: number; last_version: number }>(
      `SELECT w.balance::text AS stored,
              COALESCE(SUM(CASE e.direction WHEN 'CREDIT' THEN e.amount ELSE -e.amount END), 0)::numeric(19,2)::text AS from_ledger,
              w.version, MAX(e.wallet_version) AS last_version
       FROM wallets w JOIN wallet_ledger_entries e ON e.wallet_id = w.id
       WHERE w.id = $1 GROUP BY w.id`,
      [w.id],
    );
    expect(rows[0]).toEqual({ stored: '20.00', from_ledger: '20.00', version: 4, last_version: 4 });
  });

  test('ROLLBACK precisa ter direção inversa à da referência', async () => {
    const w = await seedWallet(pool, '100.00');
    const bet = await inTransaction(pool, (c) => applyMovement(c, w.id, { kind: 'BET', direction: 'DEBIT', amount: '10.00' }));
    await expectPgError(
      () => inTransaction(pool, (c) => applyMovement(c, w.id, { kind: 'ROLLBACK', direction: 'DEBIT', amount: '10.00', reference: bet })),
      '23514',
      'direction DEBIT is not valid for ROLLBACK',
    );
  });
});

describe('inbox e outbox', () => {
  test('a mesma mensagem não entra duas vezes no inbox do mesmo consumidor', async () => {
    const insert = (consumer: string) =>
      pool.query(
        `INSERT INTO inbox_messages (consumer_name, message_id, payload_hash, received_at)
         VALUES ($1, 'msg-123', $2, now())`,
        [consumer, 'b'.repeat(64)],
      );
    await insert('wager-consumer');
    await expectPgError(() => insert('wager-consumer'), '23505', 'pk_inbox_messages');
    await insert('outro-consumer'); // outro consumidor pode processar a mesma mensagem
  });

  test('mensagem publicada da outbox não muda mais', async () => {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO outbox_messages (id, aggregate_id, event_type, payload, occurred_at, next_attempt_at, published_at)
       VALUES (gen_random_uuid(), 'w-1', 'WalletBalanceChanged', '{}', now(), now(), now()) RETURNING id`,
    );
    await expectPgError(
      () => pool.query('UPDATE outbox_messages SET published_at = NULL WHERE id = $1', [rows[0]!.id]),
      '23514',
      'published message cannot change',
    );
  });

  test('conteúdo do evento na outbox é imutável', async () => {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO outbox_messages (id, aggregate_id, event_type, payload, occurred_at, next_attempt_at)
       VALUES (gen_random_uuid(), 'w-1', 'WalletBalanceChanged', '{"a":1}', now(), now()) RETURNING id`,
    );
    await expectPgError(
      () => pool.query(`UPDATE outbox_messages SET payload = '{"a":2}' WHERE id = $1`, [rows[0]!.id]),
      '23514',
      'event content is immutable',
    );
  });
});
