import {
  ConcurrencyConflictError,
  IdempotencyConflictError,
  InboxPayloadMismatchError,
  TransientInfrastructureError,
  WalletMismatchError,
  WalletNotFoundError,
} from '../../application/errors';
import { InvalidRequestError } from '../../application/shared/input-guards';
import { DomainError } from '../../domain/shared/domain-error';

export type FailureClass =
  /** Vai funcionar se tentar de novo: NÃO dá ack, devolve à fila com backoff. */
  | { kind: 'transient'; reason: string }
  /** Nunca vai funcionar: vai para a DLQ (com o motivo) para análise humana. */
  | { kind: 'permanent'; reason: string };

/**
 * Rejeições de NEGÓCIO não aparecem aqui: elas não são erro — viram uma
 * transação REJECTED gravada e a mensagem recebe ack normalmente.
 *
 * Erro desconhecido (bug, falha inesperada) é tratado como transitório COM
 * limite: tenta de novo algumas vezes e, se persistir, vai para a DLQ com
 * `retries_exhausted`. Assim um soluço não descarta a mensagem e um bug não
 * a faz circular para sempre.
 */
export function classifyFailure(error: unknown): FailureClass {
  if (error instanceof TransientInfrastructureError) return { kind: 'transient', reason: 'infrastructure' };
  if (error instanceof ConcurrencyConflictError) return { kind: 'transient', reason: 'concurrency_conflict' };

  if (
    error instanceof InvalidRequestError ||
    error instanceof WalletNotFoundError ||
    error instanceof WalletMismatchError ||
    error instanceof IdempotencyConflictError ||
    error instanceof InboxPayloadMismatchError ||
    error instanceof DomainError
  ) {
    return { kind: 'permanent', reason: error.code };
  }

  return { kind: 'transient', reason: 'unexpected_error' };
}
