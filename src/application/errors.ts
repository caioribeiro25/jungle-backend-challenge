import type { FailureCode } from '../domain/wagering/failure-code';

/**
 * Erros da camada de aplicação: a requisição não pôde ser atendida e NADA
 * foi gravado. Cada um tem um `code` estável, que a borda (HTTP/SQS)
 * traduz em status e em decisão de retry.
 */
export abstract class ApplicationError extends Error {
  abstract readonly code: string;

  protected constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** Mesma idempotency key (ou mesmo id externo) com payload diferente. Não é replay. */
export class IdempotencyConflictError extends ApplicationError {
  readonly code = 'IDEMPOTENCY_CONFLICT';

  constructor() {
    super('Idempotency key already used with a different payload');
  }
}

export class WalletNotFoundError extends ApplicationError {
  readonly code = 'WALLET_NOT_FOUND';

  constructor() {
    super('Wallet not found');
  }
}

export class WalletAlreadyExistsError extends ApplicationError {
  readonly code = 'WALLET_ALREADY_EXISTS';

  constructor() {
    super('A wallet already exists for this player and currency');
  }
}

/**
 * Payload incompatível com a wallet (player ou moeda). Não é persistido:
 * o schema não aceita transação apontando para wallet de outro player/moeda.
 */
export class WalletMismatchError extends ApplicationError {
  readonly code: string;

  constructor(public readonly failureCode: FailureCode) {
    super(`Transaction does not match the wallet: ${failureCode}`);
    this.code = failureCode;
  }
}

/**
 * Duas transações concorrentes tentaram gravar a mesma linha única
 * (ex.: mesma idempotency key). O caso de uso repete a operação, que então
 * encontra o que a outra gravou.
 */
export class ConcurrencyConflictError extends ApplicationError {
  readonly code = 'CONCURRENCY_CONFLICT';

  constructor(public readonly constraint: string | undefined) {
    super(`Concurrent write conflict${constraint ? ` on ${constraint}` : ''}`);
  }
}

/** Banco indisponível, lock timeout, deadlock… Nada foi gravado; tentar de novo é seguro. */
export class TransientInfrastructureError extends ApplicationError {
  readonly code = 'TRANSIENT_INFRASTRUCTURE_ERROR';

  constructor(reason: string, options?: { cause?: unknown }) {
    super(`Transient infrastructure error: ${reason}`);
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}

/** Mesmo messageId já visto com conteúdo DIFERENTE: anomalia do produtor. Vai para a DLQ. */
export class InboxPayloadMismatchError extends ApplicationError {
  readonly code = 'INBOX_PAYLOAD_MISMATCH';

  constructor() {
    super('Message id already processed with a different payload');
  }
}
