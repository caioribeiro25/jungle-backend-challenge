import type { MoneyProps } from '../../domain/shared/money';
import type { FailureCode } from '../../domain/wagering/failure-code';
import type { WagerTransactionKind } from '../../domain/wagering/wager-transaction-kind';
import type { WagerTransactionStatus } from '../../domain/wagering/wager-transaction-status';
import { canonicalHash } from '../idempotency/canonical-hash';

/**
 * Entrada do caso de uso — idêntica para HTTP e SQS.
 * Os campos de negócio (tudo exceto `idempotencyKey`) formam o payloadHash.
 */
export interface SubmitWagerTransactionCommand {
  idempotencyKey: string;
  providerId: string;
  externalTransactionId: string;
  playerId: string;
  walletId: string;
  roundId: string;
  gameId: string;
  kind: WagerTransactionKind;
  money: MoneyProps;
  referenceExternalTransactionId?: string;
}

export interface WagerTransactionResult {
  transactionId: string;
  status: WagerTransactionStatus;
  /** Saldo observado quando a transação foi decidida (ou o atual, se ainda pendente). */
  balance: MoneyProps;
  failureCode?: FailureCode;
  /** true quando a resposta é a repetição de uma requisição já processada. */
  idempotentReplay: boolean;
}

/**
 * payloadHash = SHA-256 do JSON canônico do subconjunto de NEGÓCIO.
 * Ficam de fora: a idempotency key (é o header, não o conteúdo) e qualquer
 * metadado de transporte (messageId, occurredAt, headers HTTP).
 */
export function wagerPayloadHash(command: SubmitWagerTransactionCommand): string {
  return canonicalHash({
    providerId: command.providerId,
    externalTransactionId: command.externalTransactionId,
    playerId: command.playerId,
    walletId: command.walletId,
    roundId: command.roundId,
    gameId: command.gameId,
    kind: command.kind,
    money: { amount: command.money.amount, currency: command.money.currency },
    referenceExternalTransactionId: command.referenceExternalTransactionId,
  });
}
