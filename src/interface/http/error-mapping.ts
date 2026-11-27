import { HttpException } from '@nestjs/common';
import {
  ConcurrencyConflictError,
  IdempotencyConflictError,
  TransientInfrastructureError,
  WalletAlreadyExistsError,
  WalletMismatchError,
  WalletNotFoundError,
} from '../../application/errors';
import { TransactionNotFoundError } from '../../application/queries/wagering-queries';
import { InvalidRequestError } from '../../application/shared/input-guards';
import { CurrencyMismatchError, InvalidMoneyError } from '../../domain/shared/domain-error';
import { InvalidWagerTransactionError } from '../../domain/wagering/wagering-errors';

export interface HttpError {
  status: number;
  code: string;
  message: string;
  /** Pode repetir a mesma requisição? (sinalizado também por Retry-After) */
  retryable: boolean;
}

/**
 * Tabela única erro → status HTTP, usada por TODOS os endpoints.
 *
 * | Situação                                   | Status | Repetir?             |
 * |--------------------------------------------|--------|----------------------|
 * | payload inválido                           | 400    | não (corrigir)       |
 * | wallet / transação inexistente             | 404    | não                  |
 * | conflito de idempotência / wallet já existe| 409    | não                  |
 * | payload incompatível com a wallet          | 422    | não (corrigir)       |
 * | falha transitória (banco, lock, conexão)   | 503    | sim, mesma key       |
 * | bug                                        | 500    | não garantido        |
 *
 * Resultados de transação (PROCESSED 200, PENDING_REFERENCE 202,
 * REJECTED 422) não passam por aqui: são respostas normais do controller.
 */
export function toHttpError(error: unknown): HttpError {
  if (
    error instanceof InvalidRequestError ||
    error instanceof InvalidMoneyError ||
    error instanceof InvalidWagerTransactionError ||
    error instanceof CurrencyMismatchError
  ) {
    return { status: 400, code: error.code, message: error.message, retryable: false };
  }
  if (error instanceof WalletNotFoundError || error instanceof TransactionNotFoundError) {
    return { status: 404, code: error.code, message: error.message, retryable: false };
  }
  if (error instanceof IdempotencyConflictError || error instanceof WalletAlreadyExistsError) {
    return { status: 409, code: error.code, message: error.message, retryable: false };
  }
  if (error instanceof WalletMismatchError) {
    return { status: 422, code: error.failureCode, message: error.message, retryable: false };
  }
  if (error instanceof TransientInfrastructureError || error instanceof ConcurrencyConflictError) {
    return {
      status: 503,
      // Conflito que sobreviveu às tentativas também é transitório para o cliente.
      code: 'TRANSIENT_INFRASTRUCTURE_ERROR',
      message: 'Temporarily unavailable, retry with the same Idempotency-Key',
      retryable: true,
    };
  }
  if (error instanceof HttpException) {
    // Ex.: JSON malformado (body-parser) ou rota inexistente.
    const status = error.getStatus();
    return {
      status,
      code: status === 400 ? 'INVALID_REQUEST' : status === 404 ? 'NOT_FOUND' : 'HTTP_ERROR',
      message: error.message,
      retryable: false,
    };
  }
  // Qualquer outro erro (inclusive de domínio que não deveria chegar aqui) é
  // tratado como bug: 500 sem vazar detalhes internos na resposta.
  return { status: 500, code: 'INTERNAL_ERROR', message: 'Internal error', retryable: false };
}
