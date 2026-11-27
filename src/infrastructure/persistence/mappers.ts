import { InboxMessage } from '../../domain/messaging/inbox-message';
import type { IntegrationEventEnvelope } from '../../domain/messaging/integration-event';
import { OutboxMessage } from '../../domain/messaging/outbox-message';
import { Money } from '../../domain/shared/money';
import type { FailureCode } from '../../domain/wagering/failure-code';
import { WagerTransaction } from '../../domain/wagering/wager-transaction';
import type { WagerTransactionKind } from '../../domain/wagering/wager-transaction-kind';
import type { WagerTransactionStatus } from '../../domain/wagering/wager-transaction-status';
import type { LedgerDirection } from '../../domain/wallet/ledger-direction';
import { Wallet } from '../../domain/wallet/wallet';
import { WalletLedgerEntry } from '../../domain/wallet/wallet-ledger-entry';
import type { InboxRecord, LedgerEntryRecord, OutboxRecord, WagerTransactionRecord, WalletRecord } from './records';

/**
 * Conversões record ↔ domínio. Única parte do código que conhece as duas
 * formas. Direção "banco → domínio" usa sempre `rehydrate` (não revalida).
 *
 * Os casts de string para enum são seguros porque o schema tem CHECK com os
 * valores permitidos — o banco não guarda valor fora do enum.
 */

const money = (amount: string, currency: string) => Money.from({ amount, currency });
const optionalMoney = (amount: string | null, currency: string) =>
  amount === null ? undefined : money(amount, currency);
const orUndefined = <T>(value: T | null): T | undefined => (value === null ? undefined : value);
const orNull = <T>(value: T | undefined): T | null => (value === undefined ? null : value);

export const WalletMapper = {
  toDomain(record: WalletRecord): Wallet {
    return Wallet.rehydrate({
      id: record.id,
      playerId: record.playerId,
      currency: record.currency,
      balance: money(record.balance, record.currency),
      version: record.version,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    });
  },

  toRecord(wallet: Wallet): WalletRecord {
    return {
      id: wallet.id,
      playerId: wallet.playerId,
      currency: wallet.currency,
      balance: wallet.balance.toJSON().amount,
      version: wallet.version,
      createdAt: wallet.createdAt,
      updatedAt: wallet.updatedAt,
    };
  },
};

export const WagerTransactionMapper = {
  toDomain(record: WagerTransactionRecord): WagerTransaction {
    return WagerTransaction.rehydrate({
      id: record.id,
      providerId: record.providerId,
      externalTransactionId: record.externalTransactionId,
      idempotencyKey: record.idempotencyKey,
      payloadHash: record.payloadHash,
      walletId: record.walletId,
      playerId: record.playerId,
      roundId: orUndefined(record.roundId),
      gameId: orUndefined(record.gameId),
      kind: record.kind as WagerTransactionKind,
      money: money(record.amount, record.currency),
      referenceExternalTransactionId: orUndefined(record.referenceExternalTransactionId),
      createdAt: record.createdAt,
      status: record.status as WagerTransactionStatus,
      referenceTransactionId: orUndefined(record.referenceTransactionId),
      failureCode: orUndefined(record.failureCode) as FailureCode | undefined,
      processedAt: orUndefined(record.processedAt),
      balanceAfter: optionalMoney(record.balanceAfter, record.currency),
      attempts: record.attempts,
      nextAttemptAt: orUndefined(record.nextAttemptAt),
    });
  },

  /** Campos que mudam ao longo do ciclo de vida (o resto é imutável). */
  toLifecycleFields(tx: WagerTransaction) {
    return {
      status: tx.status,
      referenceTransactionId: orNull(tx.referenceTransactionId),
      failureCode: orNull(tx.failureCode),
      balanceAfter: tx.balanceAfter ? tx.balanceAfter.toJSON().amount : null,
      attempts: tx.attempts,
      nextAttemptAt: orNull(tx.nextAttemptAt),
      processedAt: orNull(tx.processedAt),
    };
  },

  toRecord(tx: WagerTransaction): WagerTransactionRecord {
    return {
      id: tx.id,
      providerId: tx.providerId,
      externalTransactionId: tx.externalTransactionId,
      idempotencyKey: tx.idempotencyKey,
      payloadHash: tx.payloadHash,
      walletId: tx.walletId,
      playerId: tx.playerId,
      roundId: orNull(tx.roundId),
      gameId: orNull(tx.gameId),
      kind: tx.kind,
      amount: tx.money.toJSON().amount,
      currency: tx.money.currency,
      referenceExternalTransactionId: orNull(tx.referenceExternalTransactionId),
      createdAt: tx.createdAt,
      updatedAt: tx.createdAt,
      ...WagerTransactionMapper.toLifecycleFields(tx),
    };
  },
};

export const LedgerEntryMapper = {
  toDomain(record: LedgerEntryRecord): WalletLedgerEntry {
    return WalletLedgerEntry.rehydrate({
      id: record.id,
      walletId: record.walletId,
      transactionId: record.transactionId,
      walletVersion: record.walletVersion,
      direction: record.direction as LedgerDirection,
      money: money(record.amount, record.currency),
      balanceBefore: money(record.balanceBefore, record.currency),
      balanceAfter: money(record.balanceAfter, record.currency),
      createdAt: record.createdAt,
    });
  },

  toRecord(entry: WalletLedgerEntry): LedgerEntryRecord {
    return {
      id: entry.id,
      walletId: entry.walletId,
      transactionId: entry.transactionId,
      walletVersion: entry.walletVersion,
      direction: entry.direction,
      amount: entry.money.toJSON().amount,
      currency: entry.money.currency,
      balanceBefore: entry.balanceBefore.toJSON().amount,
      balanceAfter: entry.balanceAfter.toJSON().amount,
      createdAt: entry.createdAt,
    };
  },
};

export const OutboxMapper = {
  toDomain(record: OutboxRecord): OutboxMessage {
    return OutboxMessage.rehydrate({
      id: record.id,
      aggregateId: record.aggregateId,
      eventType: record.eventType,
      payload: record.payload as unknown as IntegrationEventEnvelope<unknown>,
      occurredAt: record.occurredAt,
      attempts: record.attempts,
      nextAttemptAt: record.nextAttemptAt,
      publishedAt: orUndefined(record.publishedAt),
      lastError: orUndefined(record.lastError),
    });
  },

  toRecord(message: OutboxMessage): OutboxRecord {
    return {
      id: message.id,
      aggregateId: message.aggregateId,
      eventType: message.eventType,
      payload: message.payload as unknown as Record<string, unknown>,
      occurredAt: message.occurredAt,
      attempts: message.attempts,
      nextAttemptAt: message.nextAttemptAt,
      publishedAt: orNull(message.publishedAt),
      lastError: orNull(message.lastError),
    };
  },
};

export const InboxMapper = {
  toDomain(record: InboxRecord): InboxMessage {
    return InboxMessage.rehydrate({
      consumerName: record.consumerName,
      messageId: record.messageId,
      payloadHash: record.payloadHash,
      receivedAt: record.receivedAt,
      processedAt: orUndefined(record.processedAt),
    });
  },

  toRecord(message: InboxMessage): InboxRecord {
    return {
      consumerName: message.consumerName,
      messageId: message.messageId,
      payloadHash: message.payloadHash,
      receivedAt: message.receivedAt,
      processedAt: orNull(message.processedAt),
    };
  },
};
