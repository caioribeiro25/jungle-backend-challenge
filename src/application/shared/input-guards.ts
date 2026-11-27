import { ApplicationError } from '../errors';

/** Requisição malformada (antes de qualquer regra de negócio). Nada é gravado. */
export class InvalidRequestError extends ApplicationError {
  readonly code = 'INVALID_REQUEST';

  constructor(reason: string) {
    super(`Invalid request: ${reason}`);
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * As entradas chegam por HTTP **e** por SQS. A validação de formato fica no
 * caso de uso para valer nos dois canais (a fila não passa pelos DTOs do Nest).
 */
export function assertUuid(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || !UUID.test(value)) {
    throw new InvalidRequestError(`${field} must be a UUID`);
  }
}
