import { DomainError } from '../shared/domain-error';

/**
 * Débito maior que o saldo. É uma regra de negócio esperada (o caso de uso
 * consulta `hasSufficientFunds` antes); se chegar a ser lançado, alguém pulou
 * essa verificação.
 */
export class InsufficientFundsError extends DomainError {
  readonly code = 'INSUFFICIENT_FUNDS';

  constructor() {
    super('Insufficient funds for this debit');
  }
}

/** Operação estruturalmente inválida sobre a wallet (ex.: movimento de valor zero). */
export class InvalidWalletOperationError extends DomainError {
  readonly code = 'INVALID_WALLET_OPERATION';

  constructor(reason: string) {
    super(`Invalid wallet operation: ${reason}`);
  }
}

/** Lançamento de ledger que viola a própria aritmética. Indica bug, nunca entrada do usuário. */
export class InvalidLedgerEntryError extends DomainError {
  readonly code = 'INVALID_LEDGER_ENTRY';

  constructor(reason: string) {
    super(`Invalid ledger entry: ${reason}`);
  }
}
