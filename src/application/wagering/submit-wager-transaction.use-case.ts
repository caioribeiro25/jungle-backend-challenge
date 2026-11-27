import { Money } from '../../domain/shared/money';
import { WagerSettlement } from '../../domain/wagering/wager-settlement';
import { WagerTransaction } from '../../domain/wagering/wager-transaction';
import { WagerTransactionStatus } from '../../domain/wagering/wager-transaction-status';
import type { Wallet } from '../../domain/wallet/wallet';
import type { RequestContext, WageringEventRecorder } from '../events/wagering-event-recorder';
import { InboxMessage } from '../../domain/messaging/inbox-message';
import {
  IdempotencyConflictError,
  InboxPayloadMismatchError,
  WalletMismatchError,
  WalletNotFoundError,
} from '../errors';
import { noopMetrics, type WageringMetrics } from '../ports/observability';
import type { Clock, IdGenerator } from '../ports/system';
import type { TransactionManager, UnitOfWork } from '../ports/unit-of-work';
import { assertUuid } from '../shared/input-guards';
import { retryOnConcurrencyConflict } from '../shared/retry-on-conflict';
import {
  wagerPayloadHash,
  type SubmitWagerTransactionCommand,
  type WagerTransactionResult,
} from './wager-transaction-command';

/** Presente quando a entrada veio de uma fila: dedup por (consumerName, messageId). */
export interface InboxContext {
  consumerName: string;
  messageId: string;
}

export interface SubmitOptions {
  inbox?: InboxContext;
}

/**
 * Caso de uso único de entrada de transações — usado pela API HTTP e pelo
 * consumidor SQS (o enunciado exige o MESMO caso de uso nos dois canais).
 *
 * Tudo acontece numa transação SQL:
 *   1. trava a wallet (SELECT … FOR UPDATE)  ← serializa operações da mesma wallet
 *   2. idempotência: já existe? replay idêntico ou conflito
 *   3. cria a transação e busca a referência
 *   4. aplica as regras (WagerSettlement, puro)
 *   5. registra transação + lançamento + wallet + EVENTOS (outbox) → COMMIT
 *
 * Os eventos entram na mesma transação: se o COMMIT falhar, nem a mudança
 * nem o evento existem; se confirmar, os dois existem. Nunca um sem o outro.
 */
export class SubmitWagerTransactionUseCase {
  constructor(
    private readonly transactions: TransactionManager,
    private readonly settlement: WagerSettlement,
    private readonly events: WageringEventRecorder,
    private readonly ids: IdGenerator,
    private readonly clock: Clock,
    private readonly metrics: WageringMetrics = noopMetrics,
  ) {}

  async execute(
    command: SubmitWagerTransactionCommand,
    request: RequestContext = { correlationId: this.ids.next() },
    options: SubmitOptions = {},
  ): Promise<WagerTransactionResult> {
    // Validação barata ANTES de abrir transação e travar a wallet.
    assertUuid(command.walletId, 'walletId');
    assertUuid(command.playerId, 'playerId');
    const money = Money.from(command.money);
    const payloadHash = wagerPayloadHash(command);

    return retryOnConcurrencyConflict(
      () => this.transactions.run((uow) => this.process(uow, command, money, payloadHash, request, options.inbox)),
      { onRetry: () => this.metrics.recordRetry('submit_transaction', 'concurrency_conflict') },
    );
  }

  private async process(
    uow: UnitOfWork,
    command: SubmitWagerTransactionCommand,
    money: Money,
    payloadHash: string,
    request: RequestContext,
    inbox: InboxContext | undefined,
  ): Promise<WagerTransactionResult> {
    // 1. Lock primeiro. Duas entregas da mesma operação ficam em fila aqui;
    //    a segunda só segue depois do COMMIT da primeira — e então a encontra.
    const wallet = await uow.wallets.findByIdForUpdate(command.walletId);

    // 1b. Inbox (entrada pela fila): a mesma mensagem não produz efeito duas vezes.
    if (inbox) await this.registerInbox(uow, inbox, payloadHash);

    // 2. Idempotência persistente.
    const replay = await this.findReplay(uow, command, payloadHash, wallet);
    if (replay) return replay;
    if (!wallet) throw new WalletNotFoundError();

    // 3. Nova transação.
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
      money,
      referenceExternalTransactionId: command.referenceExternalTransactionId,
      createdAt: this.clock.now(),
    });

    const mismatch = transaction.assessWallet(wallet);
    if (mismatch) throw new WalletMismatchError(mismatch);

    const reference = transaction.hasReference()
      ? await uow.transactions.findByExternalId(command.providerId, transaction.referenceExternalTransactionId!)
      : undefined;
    const referenceAlreadyReversed =
      transaction.isReversal() && reference !== undefined
        ? await uow.transactions.hasProcessedReversalOf(reference.id)
        : false;

    // 4. Regras de negócio (puras).
    const outcome = this.settlement.settle({
      transaction,
      wallet,
      reference,
      referenceAlreadyReversed,
      ledgerEntryId: this.ids.next(),
      at: this.clock.now(),
    });

    // 5. Registrar. Só há lançamento (e mudança de wallet) quando o saldo mudou.
    uow.transactions.add(transaction);
    if (outcome.status === WagerTransactionStatus.Processed && outcome.ledgerEntry) {
      uow.ledger.add(outcome.ledgerEntry);
      await uow.wallets.save(wallet);
    }
    this.events.recordSettlement(uow.outbox, outcome, transaction, wallet, request);

    // Quem chegou antes e estava esperando por esta transação pode ser
    // resolvido agora, sem aguardar o próximo intervalo de backoff.
    if (transaction.isTerminal()) {
      await uow.transactions.wakeTransactionsWaitingFor(
        transaction.providerId,
        transaction.externalTransactionId,
        this.clock.now(),
      );
    }

    return toTransactionResult(transaction, wallet, false);
  }

  /**
   * Primeira vez: registra a mensagem (na mesma transação do efeito).
   * Já vista: é redelivery — o efeito já existe e o fluxo segue para o replay.
   * Já vista com outro conteúdo: anomalia do produtor → erro permanente.
   */
  private async registerInbox(uow: UnitOfWork, inbox: InboxContext, payloadHash: string): Promise<void> {
    const seen = await uow.inbox.find(inbox.consumerName, inbox.messageId);
    if (seen) {
      if (!seen.matchesPayload(payloadHash)) throw new InboxPayloadMismatchError();
      this.metrics.recordDuplicateMessage();
      return;
    }
    const message = InboxMessage.receive({ ...inbox, payloadHash, receivedAt: this.clock.now() });
    message.markProcessed(this.clock.now());
    uow.inbox.add(message);
  }

  /**
   * A mesma operação já foi recebida?
   * - mesma key e mesmo payload → replay: devolve o resultado ORIGINAL;
   * - mesma key com payload diferente → conflito;
   * - mesmo id externo com outra key → conflito (é outra requisição para a mesma operação).
   */
  private async findReplay(
    uow: UnitOfWork,
    command: SubmitWagerTransactionCommand,
    payloadHash: string,
    wallet: Wallet | undefined,
  ): Promise<WagerTransactionResult | undefined> {
    const existing =
      (await uow.transactions.findByIdempotencyKey(command.providerId, command.idempotencyKey)) ??
      (await uow.transactions.findByExternalId(command.providerId, command.externalTransactionId));
    if (!existing) return undefined;

    if (existing.idempotencyKey !== command.idempotencyKey || !existing.matchesPayload(payloadHash)) {
      throw new IdempotencyConflictError();
    }
    return toTransactionResult(existing, wallet, true);
  }
}

/** Monta a resposta a partir da transação (usada também pelo registro de FAILED). */
export function toTransactionResult(
  transaction: WagerTransaction,
  wallet: Wallet | undefined,
  idempotentReplay: boolean,
): WagerTransactionResult {
  // Finalizada → saldo observado na decisão. Pendente → saldo atual.
  const balance = transaction.balanceAfter ?? wallet?.balance;
  if (!balance) {
    throw new Error(`Transaction ${transaction.id} has no observable balance`);
  }
  return {
    transactionId: transaction.id,
    status: transaction.status,
    balance: balance.toJSON(),
    ...(transaction.failureCode ? { failureCode: transaction.failureCode } : {}),
    idempotentReplay,
  };
}
