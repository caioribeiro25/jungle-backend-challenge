import type { MoneyProps } from '../shared/money';
import type { FailureCode } from '../wagering/failure-code';
import type { WagerTransaction } from '../wagering/wager-transaction';
import type { WagerTransactionKind } from '../wagering/wager-transaction-kind';
import type { LedgerDirection } from '../wallet/ledger-direction';
import type { Wallet } from '../wallet/wallet';
import type { WalletLedgerEntry } from '../wallet/wallet-ledger-entry';
import { IntegrationEvent, type EventContext } from './integration-event';

/**
 * Os quatro eventos mínimos do enunciado (seção 11). Cada um:
 * - fixa `eventType` e `version` no tipo;
 * - tem construtor privado e uma factory `from(...)` que monta `data`
 *   a partir dos objetos de domínio (quem chama não monta payload à mão).
 */

const optional = <K extends string, V>(key: K, value: V | undefined) =>
  (value === undefined ? {} : { [key]: value }) as Partial<Record<K, V>>;

// ---- WagerTransactionProcessed: qualquer transação aplicada, inclusive LOSS --

export interface WagerTransactionProcessedData {
  transactionId: string;
  providerId: string;
  externalTransactionId: string;
  walletId: string;
  playerId: string;
  roundId?: string;
  gameId?: string;
  kind: WagerTransactionKind;
  money: MoneyProps;
  referenceTransactionId?: string;
  balanceAfter: MoneyProps;
  processedAt: string;
}

export class WagerTransactionProcessed extends IntegrationEvent<WagerTransactionProcessedData> {
  readonly eventType = 'WagerTransactionProcessed';
  readonly version = 1;

  private constructor(ctx: EventContext, transaction: WagerTransaction, data: WagerTransactionProcessedData) {
    super({ ...ctx, aggregateId: transaction.id, data });
  }

  static from(transaction: WagerTransaction, ctx: EventContext): WagerTransactionProcessed {
    return new WagerTransactionProcessed(ctx, transaction, {
      transactionId: transaction.id,
      providerId: transaction.providerId,
      externalTransactionId: transaction.externalTransactionId,
      walletId: transaction.walletId,
      playerId: transaction.playerId,
      ...optional('roundId', transaction.roundId),
      ...optional('gameId', transaction.gameId),
      kind: transaction.kind,
      money: transaction.money.toJSON(),
      ...optional('referenceTransactionId', transaction.referenceTransactionId),
      balanceAfter: requireDefined(transaction.balanceAfter, 'balanceAfter').toJSON(),
      processedAt: requireDefined(transaction.processedAt, 'processedAt').toISOString(),
    });
  }
}

// ---- WagerTransactionRejected: violação de regra de negócio ------------------

export interface WagerTransactionRejectedData {
  transactionId: string;
  providerId: string;
  externalTransactionId: string;
  walletId: string;
  kind: WagerTransactionKind;
  money: MoneyProps;
  failureCode: FailureCode;
  observedBalance?: MoneyProps;
}

export class WagerTransactionRejected extends IntegrationEvent<WagerTransactionRejectedData> {
  readonly eventType = 'WagerTransactionRejected';
  readonly version = 1;

  private constructor(ctx: EventContext, transaction: WagerTransaction, data: WagerTransactionRejectedData) {
    super({ ...ctx, aggregateId: transaction.id, data });
  }

  static from(transaction: WagerTransaction, ctx: EventContext): WagerTransactionRejected {
    return new WagerTransactionRejected(ctx, transaction, {
      transactionId: transaction.id,
      providerId: transaction.providerId,
      externalTransactionId: transaction.externalTransactionId,
      walletId: transaction.walletId,
      kind: transaction.kind,
      money: transaction.money.toJSON(),
      failureCode: requireDefined(transaction.failureCode, 'failureCode'),
      ...optional('observedBalance', transaction.balanceAfter?.toJSON()),
    });
  }
}

// ---- WalletBalanceChanged: SOMENTE quando o saldo muda ------------------------

export interface WalletBalanceChangedData {
  walletId: string;
  transactionId: string;
  direction: LedgerDirection;
  money: MoneyProps;
  balanceBefore: MoneyProps;
  balanceAfter: MoneyProps;
  walletVersion: number;
}

export class WalletBalanceChanged extends IntegrationEvent<WalletBalanceChangedData> {
  readonly eventType = 'WalletBalanceChanged';
  readonly version = 1;

  private constructor(ctx: EventContext, data: WalletBalanceChangedData) {
    super({ ...ctx, aggregateId: data.walletId, data });
  }

  /** Exige o lançamento: sem lançamento não houve mudança de saldo, logo não há evento. */
  static from(wallet: Wallet, entry: WalletLedgerEntry, ctx: EventContext): WalletBalanceChanged {
    return new WalletBalanceChanged(ctx, {
      walletId: wallet.id,
      transactionId: entry.transactionId,
      direction: entry.direction,
      money: entry.money.toJSON(),
      balanceBefore: entry.balanceBefore.toJSON(),
      balanceAfter: entry.balanceAfter.toJSON(),
      walletVersion: entry.walletVersion,
    });
  }
}

// ---- WagerTransactionPendingReference: referência ausente --------------------

export interface WagerTransactionPendingReferenceData {
  transactionId: string;
  providerId: string;
  externalTransactionId: string;
  walletId: string;
  kind: WagerTransactionKind;
  referenceExternalTransactionId: string;
  nextAttemptAt: string;
}

export class WagerTransactionPendingReference extends IntegrationEvent<WagerTransactionPendingReferenceData> {
  readonly eventType = 'WagerTransactionPendingReference';
  readonly version = 1;

  private constructor(ctx: EventContext, transaction: WagerTransaction, data: WagerTransactionPendingReferenceData) {
    super({ ...ctx, aggregateId: transaction.id, data });
  }

  static from(transaction: WagerTransaction, ctx: EventContext): WagerTransactionPendingReference {
    return new WagerTransactionPendingReference(ctx, transaction, {
      transactionId: transaction.id,
      providerId: transaction.providerId,
      externalTransactionId: transaction.externalTransactionId,
      walletId: transaction.walletId,
      kind: transaction.kind,
      referenceExternalTransactionId: requireDefined(
        transaction.referenceExternalTransactionId,
        'referenceExternalTransactionId',
      ),
      nextAttemptAt: requireDefined(transaction.nextAttemptAt, 'nextAttemptAt').toISOString(),
    });
  }
}

function requireDefined<T>(value: T | undefined, field: string): T {
  if (value === undefined) {
    throw new Error(`Cannot build event: ${field} is missing (transaction not in the expected state)`);
  }
  return value;
}

// ---- WagerTransactionFailed: erro permanente de infraestrutura (auditável) ----

export interface WagerTransactionFailedData {
  transactionId: string;
  providerId: string;
  externalTransactionId: string;
  walletId: string;
  kind: WagerTransactionKind;
  money: MoneyProps;
  failureCode: FailureCode;
}

export class WagerTransactionFailed extends IntegrationEvent<WagerTransactionFailedData> {
  readonly eventType = 'WagerTransactionFailed';
  readonly version = 1;

  private constructor(ctx: EventContext, transaction: WagerTransaction, data: WagerTransactionFailedData) {
    super({ ...ctx, aggregateId: transaction.id, data });
  }

  static from(transaction: WagerTransaction, ctx: EventContext): WagerTransactionFailed {
    return new WagerTransactionFailed(ctx, transaction, {
      transactionId: transaction.id,
      providerId: transaction.providerId,
      externalTransactionId: transaction.externalTransactionId,
      walletId: transaction.walletId,
      kind: transaction.kind,
      money: transaction.money.toJSON(),
      failureCode: requireDefined(transaction.failureCode, 'failureCode'),
    });
  }
}
