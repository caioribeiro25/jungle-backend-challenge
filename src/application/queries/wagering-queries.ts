import { Money } from '../../domain/shared/money';
import { ApplicationError, WalletNotFoundError } from '../errors';
import type { Logger, WageringMetrics } from '../ports/observability';
import type { LedgerEntryView, TransactionView, WageringReadModel } from '../ports/read-model';
import { assertUuid, InvalidRequestError } from '../shared/input-guards';
import type { WalletView } from '../wallets/wallet-view';

export class TransactionNotFoundError extends ApplicationError {
  readonly code = 'TRANSACTION_NOT_FOUND';

  constructor() {
    super('Transaction not found');
  }
}

export interface LedgerPage {
  walletId: string;
  items: LedgerEntryView[];
  /** Opaco para o cliente. `null` = não há mais páginas. */
  nextCursor: string | null;
}

export interface ReconciliationReport {
  walletId: string;
  storedBalance: { amount: string; currency: string };
  calculatedBalance: { amount: string; currency: string };
  difference: { amount: string; currency: string };
  consistent: boolean;
  checkedEntries: number;
}

export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 200;

/**
 * Cursor = posição do último item entregue (walletVersion), codificada em
 * base64url. É ESTÁVEL porque o ledger é append-only e walletVersion é única
 * e crescente por wallet: novos lançamentos só entram depois do cursor, nunca
 * "empurram" os itens já paginados. É OPACO: o cliente não deve interpretar.
 */
export const LedgerCursor = {
  encode(walletVersion: number): string {
    return Buffer.from(JSON.stringify({ v: walletVersion }), 'utf8').toString('base64url');
  },
  decode(cursor: string): number {
    try {
      const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { v?: unknown };
      if (typeof parsed.v === 'number' && Number.isInteger(parsed.v) && parsed.v >= 0) return parsed.v;
    } catch {
      // cai no erro abaixo
    }
    throw new InvalidRequestError('invalid cursor');
  },
};

export class WageringQueries {
  constructor(
    private readonly readModel: WageringReadModel,
    private readonly logger: Logger,
    private readonly metrics: WageringMetrics,
  ) {}

  async getWallet(walletId: string): Promise<WalletView> {
    assertUuid(walletId, 'walletId');
    const wallet = await this.readModel.findWallet(walletId);
    if (!wallet) throw new WalletNotFoundError();
    return wallet;
  }

  async getLedger(walletId: string, options: { cursor?: string; limit?: number }): Promise<LedgerPage> {
    assertUuid(walletId, 'walletId');
    const limit = options.limit ?? DEFAULT_PAGE_SIZE;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) {
      throw new InvalidRequestError(`limit must be an integer between 1 and ${MAX_PAGE_SIZE}`);
    }
    const afterVersion = options.cursor ? LedgerCursor.decode(options.cursor) : 0;

    if (!(await this.readModel.findWallet(walletId))) throw new WalletNotFoundError();

    // Busca um a mais para saber se existe próxima página sem fazer COUNT.
    const rows = await this.readModel.listLedger(walletId, afterVersion, limit + 1);
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    return {
      walletId,
      items,
      nextCursor: rows.length > limit && last ? LedgerCursor.encode(last.walletVersion) : null,
    };
  }

  async getTransaction(transactionId: string): Promise<TransactionView> {
    assertUuid(transactionId, 'transactionId');
    const transaction = await this.readModel.findTransaction(transactionId);
    if (!transaction) throw new TransactionNotFoundError();
    return transaction;
  }

  async getTransactionByExternalId(providerId: string, externalTransactionId: string): Promise<TransactionView> {
    const transaction = await this.readModel.findTransactionByExternalId(providerId, externalTransactionId);
    if (!transaction) throw new TransactionNotFoundError();
    return transaction;
  }

  /**
   * Compara o saldo materializado com o saldo reconstruído pelo ledger.
   * Divergência NÃO é corrigida: é logada como erro, contabilizada em
   * métrica e sinalizada na resposta, para investigação humana.
   */
  async reconcile(walletId: string): Promise<ReconciliationReport> {
    assertUuid(walletId, 'walletId');
    const totals = await this.readModel.ledgerTotals(walletId);
    if (!totals) throw new WalletNotFoundError();

    const stored = Money.from(totals.storedBalance);
    const calculated = fromPossiblyNegative(totals.calculatedBalance);
    const difference = stored.subtract(calculated);
    const consistent = difference.isZero();

    this.metrics.recordReconciliation(consistent);
    if (!consistent) {
      this.logger.error('wallet reconciliation divergence', {
        walletId,
        checkedEntries: totals.checkedEntries,
        event: 'reconciliation_divergence',
      });
    }

    return {
      walletId,
      storedBalance: stored.toJSON(),
      calculatedBalance: calculated.toJSON(),
      difference: difference.toJSON(),
      consistent,
      checkedEntries: totals.checkedEntries,
    };
  }
}

/** A soma do ledger só seria negativa num banco corrompido — e é justamente isso que a reconciliação precisa mostrar. */
function fromPossiblyNegative(props: { amount: string; currency: string }): Money {
  return props.amount.startsWith('-')
    ? Money.from({ amount: props.amount.slice(1), currency: props.currency }).negate()
    : Money.from(props);
}
