import type { ExponentialBackoff } from '../shared/exponential-backoff';
import { LedgerDirection } from '../wallet/ledger-direction';
import type { BalanceMovement, Wallet } from '../wallet/wallet';
import type { WalletLedgerEntry } from '../wallet/wallet-ledger-entry';
import { FailureCode } from './failure-code';
import type { WagerTransaction } from './wager-transaction';
import { WagerTransactionKind } from './wager-transaction-kind';
import { WagerTransactionStatus } from './wager-transaction-status';
import { InvalidTransactionStateError } from './wagering-errors';

export interface SettlementInput {
  transaction: WagerTransaction;
  /** Wallet já carregada (e travada) pelo caso de uso. */
  wallet: Wallet;
  /** A referência, se o caso de uso a encontrou. `undefined` = não existe (ainda). */
  reference: WagerTransaction | undefined;
  /** O caso de uso já encontrou uma reversão PROCESSED para esta referência? */
  referenceAlreadyReversed: boolean;
  /** Id para o lançamento de ledger, caso a transação mova saldo. */
  ledgerEntryId: string;
  at: Date;
}

export type SettlementOutcome =
  | { readonly status: WagerTransactionStatus.Processed; readonly ledgerEntry: WalletLedgerEntry | undefined }
  | { readonly status: WagerTransactionStatus.Rejected; readonly failureCode: FailureCode }
  | { readonly status: WagerTransactionStatus.PendingReference };

/**
 * Serviço de domínio que aplica as regras da seção 7 (BET, WIN, LOSS, REFUND,
 * ROLLBACK) a uma transação e à sua wallet.
 *
 * Puro: não acessa banco, fila nem relógio. Quem chama carrega os dados,
 * chama `settle` e persiste o resultado. Por isso cada regra é testável
 * isoladamente, e a mesma lógica serve à API HTTP, à fila e ao worker de
 * reprocessamento.
 *
 * Por que um serviço e não um método da Wallet ou da transação? A regra
 * envolve três objetos (transação, wallet e referência) e não pertence a
 * nenhum deles sozinho.
 */
export class WagerSettlement {
  constructor(private readonly referenceRetryPolicy: ExponentialBackoff) {}

  settle(input: SettlementInput): SettlementOutcome {
    const { transaction, wallet } = input;

    // O caso de uso valida a wallet ANTES (e responde sem persistir).
    // Chegar aqui com wallet incompatível é bug, não regra de negócio.
    if (transaction.assessWallet(wallet) !== undefined) {
      throw new InvalidTransactionStateError(transaction.id, transaction.status, 'settle against another wallet');
    }

    if (transaction.hasReference()) {
      const blocked = this.checkReference(input);
      if (blocked) return blocked;
    }

    return this.applyToWallet(input);
  }

  /** Devolve um desfecho se a referência impede a aplicação; `undefined` se pode seguir. */
  private checkReference(input: SettlementInput): SettlementOutcome | undefined {
    const { transaction, reference, wallet, at } = input;
    const assessment = reference ? transaction.assessReference(reference) : { kind: 'NOT_READY' as const };

    switch (assessment.kind) {
      case 'NOT_READY':
        return this.waitForReference(transaction, wallet, at);
      case 'INVALID':
        return this.reject(transaction, wallet, assessment.failureCode);
      case 'VALID':
        if (transaction.isReversal() && input.referenceAlreadyReversed) {
          return this.reject(transaction, wallet, FailureCode.ReferenceAlreadyReversed);
        }
        return undefined;
    }
  }

  private waitForReference(transaction: WagerTransaction, wallet: Wallet, at: Date): SettlementOutcome {
    if (transaction.status === WagerTransactionStatus.Pending) {
      transaction.markPendingReference(at, this.referenceRetryPolicy);
      return { status: WagerTransactionStatus.PendingReference };
    }

    transaction.recordReferenceAttempt(at, this.referenceRetryPolicy);
    if (transaction.hasExhaustedReferenceRetries(this.referenceRetryPolicy)) {
      return this.reject(transaction, wallet, FailureCode.ReferenceNotFound);
    }
    return { status: WagerTransactionStatus.PendingReference };
  }

  private applyToWallet(input: SettlementInput): SettlementOutcome {
    const { transaction, wallet, at } = input;
    const reference = transaction.hasReference() ? input.reference : undefined;

    if (!transaction.affectsBalance()) {
      transaction.markProcessed({ referenceTransactionId: reference?.id, balanceAfter: wallet.balance, at });
      return { status: WagerTransactionStatus.Processed, ledgerEntry: undefined };
    }

    const direction = transaction.ledgerDirectionFor(reference);
    if (direction === LedgerDirection.Debit && !wallet.hasSufficientFunds(transaction.money)) {
      // Códigos distintos (regra 9): aposta sem saldo é rotina; reversão que
      // deixaria saldo negativo exige atenção operacional.
      const code =
        transaction.kind === WagerTransactionKind.Bet
          ? FailureCode.InsufficientFunds
          : FailureCode.ReversalWouldOverdraw;
      return this.reject(transaction, wallet, code);
    }

    const movement: BalanceMovement = {
      entryId: input.ledgerEntryId,
      transactionId: transaction.id,
      money: transaction.money,
      at,
    };
    const ledgerEntry =
      direction === LedgerDirection.Debit ? wallet.debit(movement) : wallet.credit(movement);

    transaction.markProcessed({ referenceTransactionId: reference?.id, balanceAfter: wallet.balance, at });
    return { status: WagerTransactionStatus.Processed, ledgerEntry };
  }

  private reject(transaction: WagerTransaction, wallet: Wallet, code: FailureCode): SettlementOutcome {
    transaction.reject(code, wallet.balance);
    return { status: WagerTransactionStatus.Rejected, failureCode: code };
  }
}
