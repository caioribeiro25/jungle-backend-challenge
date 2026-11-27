/**
 * Base de todos os erros de domínio.
 *
 * Cada erro carrega um `code` estável e legível por máquina. É esse código —
 * e não a mensagem — que as camadas externas (HTTP, SQS) usam para decidir
 * status, retry ou DLQ. A mensagem é só para humanos e pode mudar.
 */
export abstract class DomainError extends Error {
  abstract readonly code: string;

  protected constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export class InvalidMoneyError extends DomainError {
  readonly code = 'INVALID_MONEY';

  constructor(reason: string) {
    // O valor recebido NÃO entra na mensagem: mensagens de erro acabam em log,
    // e valores financeiros não devem ir para log (seção 12).
    super(`Invalid money: ${reason}`);
  }
}

export class CurrencyMismatchError extends DomainError {
  readonly code = 'CURRENCY_MISMATCH';

  constructor(expected: string, received: string) {
    super(`Currency mismatch: expected ${expected}, received ${received}`);
  }
}
