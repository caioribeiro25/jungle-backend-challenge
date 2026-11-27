import { DomainError } from '../shared/domain-error';
import type { WagerTransactionStatus } from './wager-transaction-status';

/** Dados de criação inválidos (campo vazio, kind sem referência obrigatória…). */
export class InvalidWagerTransactionError extends DomainError {
  readonly code = 'INVALID_WAGER_TRANSACTION';

  constructor(reason: string) {
    super(`Invalid wager transaction: ${reason}`);
  }
}

/**
 * Transição de estado inválida. É erro de PROGRAMAÇÃO (o código chamou a
 * transição errada), não resultado de negócio — por isso é exceção.
 */
export class InvalidTransactionStateError extends DomainError {
  readonly code = 'INVALID_TRANSACTION_STATE';

  constructor(transactionId: string, from: WagerTransactionStatus, action: string) {
    super(`Transaction ${transactionId} in status ${from} cannot ${action}`);
  }
}
