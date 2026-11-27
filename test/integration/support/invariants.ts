import type pg from 'pg';

/**
 * A invariante final do enunciado, verificada com SQL independente do código:
 *   wallet.balance == saldo reconstruído pelo ledger
 * Devolve as wallets que violam (lista vazia = tudo consistente).
 */
export async function findInconsistentWallets(pool: pg.Pool): Promise<unknown[]> {
  const { rows } = await pool.query(`
    SELECT w.id, w.balance::text AS stored,
           COALESCE(SUM(CASE e.direction WHEN 'CREDIT' THEN e.amount ELSE -e.amount END), 0)::numeric(19,2)::text AS from_ledger
    FROM wallets w
    LEFT JOIN wallet_ledger_entries e ON e.wallet_id = w.id
    GROUP BY w.id
    HAVING w.balance <> COALESCE(SUM(CASE e.direction WHEN 'CREDIT' THEN e.amount ELSE -e.amount END), 0)
  `);
  return rows;
}

export async function walletSnapshot(pool: pg.Pool, walletId: string) {
  const { rows } = await pool.query<{ balance: string; version: number; debits: string; credits: string }>(
    `SELECT w.balance::text AS balance, w.version,
            (SELECT count(*)::text FROM wallet_ledger_entries e WHERE e.wallet_id = w.id AND e.direction = 'DEBIT')  AS debits,
            (SELECT count(*)::text FROM wallet_ledger_entries e WHERE e.wallet_id = w.id AND e.direction = 'CREDIT') AS credits
     FROM wallets w WHERE w.id = $1`,
    [walletId],
  );
  return rows[0]!;
}
