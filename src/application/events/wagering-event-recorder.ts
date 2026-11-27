import type { EventContext } from '../../domain/messaging/integration-event';
import { OutboxMessage } from '../../domain/messaging/outbox-message';
import {
  WagerTransactionFailed,
  WagerTransactionPendingReference,
  WagerTransactionProcessed,
  WagerTransactionRejected,
  WalletBalanceChanged,
} from '../../domain/messaging/wagering-events';
import type { SettlementOutcome } from '../../domain/wagering/wager-settlement';
import type { WagerTransaction } from '../../domain/wagering/wager-transaction';
import { WagerTransactionStatus } from '../../domain/wagering/wager-transaction-status';
import type { Wallet } from '../../domain/wallet/wallet';
import type { WalletLedgerEntry } from '../../domain/wallet/wallet-ledger-entry';
import type { OutboxRepository } from '../ports/repositories';
import type { Clock, IdGenerator } from '../ports/system';

/** Rastreabilidade: de qual requisição/mensagem este efeito veio. */
export interface RequestContext {
  /** Liga todos os eventos de um mesmo fluxo (ex.: header x-correlation-id). */
  correlationId: string;
  /** O que causou diretamente (ex.: messageId do SQS). */
  causationId?: string;
}

/**
 * Decide QUAIS eventos cada desfecho gera e os grava na outbox — que está na
 * mesma unidade de trabalho (mesma transação SQL) da mudança financeira.
 *
 * | Desfecho                            | Eventos                                              |
 * |-------------------------------------|------------------------------------------------------|
 * | PROCESSED com lançamento            | WagerTransactionProcessed + WalletBalanceChanged     |
 * | PROCESSED sem lançamento (LOSS)     | WagerTransactionProcessed                            |
 * | REJECTED                            | WagerTransactionRejected                             |
 * | PENDING_REFERENCE (1ª vez)          | WagerTransactionPendingReference                     |
 * | PENDING_REFERENCE (nova tentativa)  | nenhum (nada mudou para quem consome)                |
 * | replay idempotente                  | nenhum (nada mudou)                                  |
 * | FAILED (erro permanente de infra)   | WagerTransactionFailed                               |
 */
export class WageringEventRecorder {
  constructor(
    private readonly ids: IdGenerator,
    private readonly clock: Clock,
  ) {}

  recordSettlement(
    outbox: OutboxRepository,
    outcome: SettlementOutcome,
    transaction: WagerTransaction,
    wallet: Wallet,
    request: RequestContext,
  ): void {
    switch (outcome.status) {
      case WagerTransactionStatus.Processed:
        this.recordProcessed(outbox, transaction, wallet, outcome.ledgerEntry, request);
        return;
      case WagerTransactionStatus.Rejected:
        outbox.add(OutboxMessage.enqueue(WagerTransactionRejected.from(transaction, this.context(request))));
        return;
      case WagerTransactionStatus.PendingReference:
        if (transaction.attempts === 0) {
          outbox.add(
            OutboxMessage.enqueue(WagerTransactionPendingReference.from(transaction, this.context(request))),
          );
        }
        return;
    }
  }

  recordProcessed(
    outbox: OutboxRepository,
    transaction: WagerTransaction,
    wallet: Wallet,
    ledgerEntry: WalletLedgerEntry | undefined,
    request: RequestContext,
  ): void {
    outbox.add(OutboxMessage.enqueue(WagerTransactionProcessed.from(transaction, this.context(request))));
    if (ledgerEntry) {
      outbox.add(OutboxMessage.enqueue(WalletBalanceChanged.from(wallet, ledgerEntry, this.context(request))));
    }
  }

  recordFailed(outbox: OutboxRepository, transaction: WagerTransaction, request: RequestContext): void {
    outbox.add(OutboxMessage.enqueue(WagerTransactionFailed.from(transaction, this.context(request))));
  }

  private context(request: RequestContext): EventContext {
    return {
      eventId: this.ids.next(),
      correlationId: request.correlationId,
      ...(request.causationId !== undefined ? { causationId: request.causationId } : {}),
      occurredAt: this.clock.now(),
    };
  }
}
