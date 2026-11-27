import type { WagerSettlement } from '../../domain/wagering/wager-settlement';
import { WagerTransactionStatus } from '../../domain/wagering/wager-transaction-status';
import type { WageringEventRecorder } from '../events/wagering-event-recorder';
import type { Logger, WageringMetrics } from '../ports/observability';
import type { Clock, IdGenerator } from '../ports/system';
import type { TransactionManager, UnitOfWork } from '../ports/unit-of-work';
import { retryOnConcurrencyConflict } from '../shared/retry-on-conflict';

/**
 * Worker agendado de PENDING_REFERENCE (seção 7.1).
 *
 * Para cada transação vencida, numa transação SQL própria:
 *   lock da wallet → relê a transação → busca a referência → WagerSettlement → grava.
 *
 * Mesma ordem de lock do caso de uso de entrada (wallet primeiro): sem deadlock.
 * Vários workers podem pegar a mesma transação; o segundo, depois do lock,
 * vê que ela já não está pendente (ou não está vencida) e ignora.
 *
 * O backoff e o limite de tentativas são do WagerSettlement (domínio):
 * esgotado o limite, REJECTED com REFERENCE_NOT_FOUND + evento.
 */
export class ReprocessPendingReferencesUseCase {
  constructor(
    private readonly transactions: TransactionManager,
    private readonly settlement: WagerSettlement,
    private readonly events: WageringEventRecorder,
    private readonly ids: IdGenerator,
    private readonly clock: Clock,
    private readonly logger: Logger,
    private readonly metrics: WageringMetrics,
    private readonly batchSize: number,
  ) {}

  /** Devolve quantas transações estavam vencidas. */
  async runBatch(): Promise<number> {
    const due = await this.transactions.run((uow) =>
      uow.transactions.findDueForReferenceRetry(this.clock.now(), this.batchSize),
    );

    for (const { id, walletId } of due) {
      try {
        await retryOnConcurrencyConflict(
          () => this.transactions.run((uow) => this.reprocess(uow, id, walletId)),
          { onRetry: () => this.metrics.recordRetry('reprocess_pending_reference', 'concurrency_conflict') },
        );
      } catch (error) {
        // Uma transação problemática não para o lote; ela continua pendente e volta na próxima rodada.
        this.logger.error('pending reference reprocess failed', { transactionId: id, walletId, err: String(error) });
      }
    }
    return due.length;
  }

  private async reprocess(uow: UnitOfWork, transactionId: string, walletId: string): Promise<void> {
    const wallet = await uow.wallets.findByIdForUpdate(walletId);
    const transaction = await uow.transactions.findById(transactionId);
    const now = this.clock.now();

    // Outro worker (ou a chegada da referência) pode ter resolvido entre a busca e o lock.
    if (!wallet || !transaction || transaction.status !== WagerTransactionStatus.PendingReference) return;
    if (transaction.nextAttemptAt && transaction.nextAttemptAt.getTime() > now.getTime()) return;

    const reference = await uow.transactions.findByExternalId(
      transaction.providerId,
      transaction.referenceExternalTransactionId!,
    );
    const referenceAlreadyReversed =
      transaction.isReversal() && reference !== undefined
        ? await uow.transactions.hasProcessedReversalOf(reference.id)
        : false;

    const outcome = this.settlement.settle({
      transaction,
      wallet,
      reference,
      referenceAlreadyReversed,
      ledgerEntryId: this.ids.next(),
      at: now,
    });

    await uow.transactions.save(transaction);
    if (outcome.status === WagerTransactionStatus.Processed && outcome.ledgerEntry) {
      uow.ledger.add(outcome.ledgerEntry);
      await uow.wallets.save(wallet);
    }
    this.events.recordSettlement(uow.outbox, outcome, transaction, wallet, { correlationId: transaction.id });

    if (transaction.isTerminal()) {
      this.metrics.recordTransaction('worker', transaction.kind, transaction.status, 0);
      this.logger.info('pending reference resolved', {
        transactionId: transaction.id,
        walletId,
        providerId: transaction.providerId,
        status: transaction.status,
        failureCode: transaction.failureCode,
        attempts: transaction.attempts,
      });
      await uow.transactions.wakeTransactionsWaitingFor(transaction.providerId, transaction.externalTransactionId, now);
    }
  }
}
