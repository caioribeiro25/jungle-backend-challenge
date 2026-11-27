import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { inTransaction } from './database';

/**
 * Fixtures em SQL puro. Os testes de schema propositalmente NÃO passam pelo
 * domínio nem pelo ORM: o objetivo é provar que o banco se defende sozinho,
 * mesmo contra código com bug.
 */

type Queryable = pg.Pool | pg.PoolClient;

export const HASH = 'a'.repeat(64);
const NOW = '2026-11-27T10:00:00.000Z';

export interface WalletRow {
  id: string;
  player_id: string;
  currency: string;
  balance: string;
  version: number;
}

export async function insertWallet(
  db: Queryable,
  overrides: Partial<WalletRow> = {},
): Promise<WalletRow> {
  const row: WalletRow = {
    id: randomUUID(),
    player_id: randomUUID(),
    currency: 'BRL',
    balance: '0.00',
    version: 1,
    ...overrides,
  };
  await db.query(
    `INSERT INTO wallets (id, player_id, currency, balance, version, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $6)`,
    [row.id, row.player_id, row.currency, row.balance, row.version, NOW],
  );
  return row;
}

export interface TransactionRow {
  id: string;
  provider_id: string;
  external_transaction_id: string;
  idempotency_key: string;
  wallet_id: string;
  player_id: string;
  round_id: string | null;
  game_id: string | null;
  kind: string;
  amount: string;
  currency: string;
  reference_external_transaction_id: string | null;
  reference_transaction_id: string | null;
  status: string;
  failure_code: string | null;
  balance_after: string | null;
  processed_at: string | null;
}

export async function insertTransaction(
  db: Queryable,
  wallet: WalletRow,
  overrides: Partial<TransactionRow> = {},
): Promise<TransactionRow> {
  const externalId = overrides.external_transaction_id ?? `ext-${randomUUID()}`;
  const providerId = overrides.provider_id ?? 'provider-a';
  const row: TransactionRow = {
    id: randomUUID(),
    provider_id: providerId,
    external_transaction_id: externalId,
    idempotency_key: `${providerId}:${externalId}`,
    wallet_id: wallet.id,
    player_id: wallet.player_id,
    round_id: 'round-1',
    game_id: 'fortune-chimp',
    kind: 'BET',
    amount: '10.00',
    currency: wallet.currency,
    reference_external_transaction_id: null,
    reference_transaction_id: null,
    status: 'PENDING',
    failure_code: null,
    balance_after: null,
    processed_at: null,
    ...overrides,
  };
  await db.query(
    `INSERT INTO wager_transactions (
       id, provider_id, external_transaction_id, idempotency_key, payload_hash,
       wallet_id, player_id, round_id, game_id, kind, amount, currency,
       reference_external_transaction_id, reference_transaction_id,
       status, failure_code, balance_after, processed_at, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$19)`,
    [
      row.id, row.provider_id, row.external_transaction_id, row.idempotency_key, HASH,
      row.wallet_id, row.player_id, row.round_id, row.game_id, row.kind, row.amount, row.currency,
      row.reference_external_transaction_id, row.reference_transaction_id,
      row.status, row.failure_code, row.balance_after, row.processed_at, NOW,
    ],
  );
  return row;
}

export interface EntryRow {
  id: string;
  wallet_id: string;
  transaction_id: string;
  wallet_version: number;
  direction: string;
  amount: string;
  currency: string;
  balance_before: string;
  balance_after: string;
}

export async function insertEntry(db: Queryable, entry: Omit<EntryRow, 'id'>): Promise<EntryRow> {
  const row: EntryRow = { id: randomUUID(), ...entry };
  await db.query(
    `INSERT INTO wallet_ledger_entries (
       id, wallet_id, transaction_id, wallet_version, direction, amount, currency,
       balance_before, balance_after, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [
      row.id, row.wallet_id, row.transaction_id, row.wallet_version, row.direction, row.amount,
      row.currency, row.balance_before, row.balance_after, NOW,
    ],
  );
  return row;
}

/**
 * Cria uma wallet com saldo de abertura, do jeito "correto": wallet v1 +
 * transação OPENING processada + lançamento de crédito v1, numa só transação.
 */
export async function seedWallet(pool: pg.Pool, balance: string, currency = 'BRL'): Promise<WalletRow> {
  return inTransaction(pool, async (c) => {
    const wallet = await insertWallet(c, { balance, currency });
    if (balance === '0.00') return wallet;

    const opening = await insertTransaction(c, wallet, {
      provider_id: 'internal',
      external_transaction_id: `opening-${wallet.id}`,
      idempotency_key: `opening:${wallet.id}`,
      kind: 'OPENING',
      round_id: null,
      game_id: null,
      amount: balance,
      status: 'PROCESSED',
      balance_after: balance,
      processed_at: NOW,
    });
    await insertEntry(c, {
      wallet_id: wallet.id,
      transaction_id: opening.id,
      wallet_version: 1,
      direction: 'CREDIT',
      amount: balance,
      currency,
      balance_before: '0.00',
      balance_after: balance,
    });
    return wallet;
  });
}

/**
 * Aplica um movimento completo e correto (transação + lançamento + wallet)
 * dentro do client recebido. Lê o estado atual da wallet com FOR UPDATE.
 */
export async function applyMovement(
  c: pg.PoolClient,
  walletId: string,
  movement: {
    kind: string;
    direction: 'DEBIT' | 'CREDIT';
    amount: string;
    reference?: TransactionRow;
  },
): Promise<TransactionRow> {
  const { rows } = await c.query<WalletRow>('SELECT * FROM wallets WHERE id = $1 FOR UPDATE', [walletId]);
  const wallet = rows[0]!;
  const after = await computeAfter(c, wallet.balance, movement.direction, movement.amount);

  const tx = await insertTransaction(c, wallet, {
    kind: movement.kind,
    amount: movement.amount,
    status: 'PROCESSED',
    balance_after: after,
    processed_at: NOW,
    round_id: movement.reference?.round_id ?? 'round-1',
    reference_transaction_id: movement.reference?.id ?? null,
    reference_external_transaction_id: movement.reference?.external_transaction_id ?? null,
  });
  await insertEntry(c, {
    wallet_id: wallet.id,
    transaction_id: tx.id,
    wallet_version: wallet.version + 1,
    direction: movement.direction,
    amount: movement.amount,
    currency: wallet.currency,
    balance_before: wallet.balance,
    balance_after: after,
  });
  await c.query('UPDATE wallets SET balance = $2, version = version + 1, updated_at = now() WHERE id = $1', [
    wallet.id,
    after,
  ]);
  return tx;
}

/** Aritmética no próprio Postgres (NUMERIC exato) — o teste não usa `number` para dinheiro. */
async function computeAfter(
  c: pg.PoolClient,
  before: string,
  direction: 'DEBIT' | 'CREDIT',
  amount: string,
): Promise<string> {
  const op = direction === 'CREDIT' ? '+' : '-';
  const { rows } = await c.query<{ after: string }>(
    `SELECT ($1::numeric(19,2) ${op} $2::numeric(19,2))::numeric(19,2)::text AS after`,
    [before, amount],
  );
  return rows[0]!.after;
}
