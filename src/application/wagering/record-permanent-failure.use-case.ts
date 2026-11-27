import { Money } from '../../domain/shared/money';
import { FailureCode } from '../../domain/wagering/failure-code';
import { WagerTransaction } from '../../domain/wagering/wager-transaction';
import type { RequestContext, WageringEventRecorder } from '../events/wagering-event-recorder';
import { noopMetrics, type WageringMetrics } from '../ports/observability';
import type { Clock, IdGenerator } from '../ports/system';
import type { TransactionManager } from '../ports/unit-of-work';
import { retryOnConcurrencyConflict } from '../shared/retry-on-conflict';
import { toTransactionResult } from './submit-wager-transaction.use-case';
import {
  wagerPayloadHash,
  type SubmitWagerTransactionCommand,
  type WagerTransactionResult,
} from './wager-transaction-command';

/**
 * Registra uma transação como FAILED (erro permanente de infraestrutura).
 *
 * Usado quando uma operação VÁLIDA esgotou as tentativas por falha de
 * infraestrutura (ex.: lock timeout repetido, erro inesperado persistente).
 * Antes de a mensagem ir para a DLQ, a transação fica gravada como FAILED:
 * - auditável (aparece nas consultas, com failureCode);
 * - definitiva para aquela idempotency key: um reenvio devolve FAILED (replay),
 *   em vez de tentar de novo para sempre. Para tentar outra vez, o provedor
 *   envia uma NOVA transação (novo id externo);
 * - publica WagerTransactionFailed (mesma transação SQL, via outbox).
 *
 * Melhor esforço: se o próprio banco estiver fora do ar, não há como gravar —
 * quem chama segue para a DLQ mesmo assim (a DLQ é a rede de segurança).
 *
 * Não grava nada quando:
 * - a wallet não existe ou não é do player/moeda (o schema não aceita; isso é
 *   erro de payload e vai para a DLQ com o próprio código);
 * - a operação já tem registro (já foi decidida antes): devolve o existente.
 */
export class RecordPermanentFailureUseCase {
  constructor(
    private readonly transactions: TransactionManager,
    private readonly events: WageringEventRecorder,
    private readonly ids: IdGenerator,
    private readonly clock: Clock,
    private readonly metrics: WageringMetrics = noopMetrics,
  ) {}

  async execute(
    command: SubmitWagerTransactionCommand,
    request: RequestContext,
  ): Promise<WagerTransactionResult | undefined> {
    const payloadHash = wagerPayloadHash(command);

    return retryOnConcurrencyConflict(
      () =>
        this.transactions.run(async (uow) => {
          const wallet = await uow.wallets.findByIdForUpdate(command.walletId);
          if (!wallet) return undefined;

          const existing =
            (await uow.transactions.findByIdempotencyKey(command.providerId, command.idempotencyKey)) ??
            (await uow.transactions.findByExternalId(command.providerId, command.externalTransactionId));
          if (existing) return toTransactionResult(existing, wallet, true);

          const transaction = WagerTransaction.create({
            id: this.ids.next(),
            providerId: command.providerId,
            externalTransactionId: command.externalTransactionId,
            idempotencyKey: command.idempotencyKey,
            payloadHash,
            walletId: command.walletId,
            playerId: command.playerId,
            roundId: command.roundId,
            gameId: command.gameId,
            kind: command.kind,
            money: Money.from(command.money),
            referenceExternalTransactionId: command.referenceExternalTransactionId,
            createdAt: this.clock.now(),
          });
          if (transaction.assessWallet(wallet) !== undefined) return undefined;

          transaction.fail(FailureCode.PermanentInfrastructureFailure, wallet.balance);
          uow.transactions.add(transaction);
          this.events.recordFailed(uow.outbox, transaction, request);
          this.metrics.recordTransaction('sqs', transaction.kind, transaction.status, 0);

          return toTransactionResult(transaction, wallet, false);
        }),
      { onRetry: () => this.metrics.recordRetry('record_permanent_failure', 'concurrency_conflict') },
    );
  }
}
