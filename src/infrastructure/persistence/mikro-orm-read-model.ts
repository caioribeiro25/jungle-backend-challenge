import type { MikroORM } from '@mikro-orm/postgresql';
import type {
  LedgerEntryView,
  LedgerTotals,
  TransactionView,
  WageringReadModel,
} from '../../application/ports/read-model';
import type { WalletView } from '../../application/wallets/wallet-view';
import { LedgerEntryRecord, WagerTransactionRecord, WalletRecord } from './records';

const money = (amount: string, currency: string) => ({ amount, currency });

/** Consultas sem lock e sem domínio: record → view de resposta. */
export class MikroOrmWageringReadModel implements WageringReadModel {
  constructor(private readonly orm: MikroORM) {}

  async findWallet(walletId: string): Promise<WalletView | undefined> {
    const record = await this.orm.em.fork().findOne(WalletRecord, { id: walletId });
    return record
      ? { id: record.id, playerId: record.playerId, balance: money(record.balance, record.currency), version: record.version }
      : undefined;
  }

  async listLedger(walletId: string, afterVersion: number, limit: number): Promise<LedgerEntryView[]> {
    const records = await this.orm.em.fork().find(
      LedgerEntryRecord,
      { walletId, walletVersion: { $gt: afterVersion } },
      { orderBy: { walletVersion: 'asc' }, limit },
    );
    return records.map((r) => ({
      id: r.id,
      transactionId: r.transactionId,
      walletVersion: r.walletVersion,
      direction: r.direction,
      money: money(r.amount, r.currency),
      balanceBefore: money(r.balanceBefore, r.currency),
      balanceAfter: money(r.balanceAfter, r.currency),
      createdAt: r.createdAt.toISOString(),
    }));
  }

  async findTransaction(transactionId: string): Promise<TransactionView | undefined> {
    const record = await this.orm.em.fork().findOne(WagerTransactionRecord, { id: transactionId });
    return record ? toTransactionView(record) : undefined;
  }

  async findTransactionByExternalId(providerId: string, externalTransactionId: string): Promise<TransactionView | undefined> {
    const record = await this.orm.em.fork().findOne(WagerTransactionRecord, { providerId, externalTransactionId });
    return record ? toTransactionView(record) : undefined;
  }

  async ledgerTotals(walletId: string): Promise<LedgerTotals | undefined> {
    // Uma única instrução SQL = um único snapshot: saldo e soma do ledger
    // são lidos no mesmo instante, sem chance de um lançamento "entrar no meio".
    const rows = await this.orm.em.fork().execute<
      { stored: string; currency: string; calculated: string; checked: number }[]
    >(
      `SELECT w.balance::text AS stored, w.currency,
              COALESCE(SUM(CASE e.direction WHEN 'CREDIT' THEN e.amount ELSE -e.amount END), 0)::numeric(19,2)::text AS calculated,
              count(e.id)::int AS checked
       FROM wallets w
       LEFT JOIN wallet_ledger_entries e ON e.wallet_id = w.id
       WHERE w.id = ?
       GROUP BY w.id`,
      [walletId],
    );
    const row = rows[0];
    if (!row) return undefined;
    return {
      storedBalance: money(row.stored, row.currency),
      calculatedBalance: money(row.calculated, row.currency),
      checkedEntries: Number(row.checked),
    };
  }
}

function toTransactionView(r: WagerTransactionRecord): TransactionView {
  return {
    id: r.id,
    providerId: r.providerId,
    externalTransactionId: r.externalTransactionId,
    walletId: r.walletId,
    playerId: r.playerId,
    roundId: r.roundId,
    gameId: r.gameId,
    kind: r.kind,
    money: money(r.amount, r.currency),
    status: r.status,
    failureCode: r.failureCode,
    referenceExternalTransactionId: r.referenceExternalTransactionId,
    referenceTransactionId: r.referenceTransactionId,
    balanceAfter: r.balanceAfter === null ? null : money(r.balanceAfter, r.currency),
    attempts: r.attempts,
    nextAttemptAt: r.nextAttemptAt?.toISOString() ?? null,
    createdAt: r.createdAt.toISOString(),
    processedAt: r.processedAt?.toISOString() ?? null,
  };
}
