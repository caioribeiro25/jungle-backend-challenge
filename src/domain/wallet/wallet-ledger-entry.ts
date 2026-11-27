import type { Money } from '../shared/money';
import { LedgerDirection } from './ledger-direction';
import { InvalidLedgerEntryError } from './wallet-errors';

export interface LedgerEntryState {
  id: string;
  walletId: string;
  transactionId: string;
  /**
   * Version que a wallet passou a ter com este lançamento (1 = abertura).
   * Sequência por wallet, sem buracos e sem repetição: o banco garante
   * UNIQUE (wallet_id, wallet_version), o que torna um lost update impossível de gravar.
   */
  walletVersion: number;
  direction: LedgerDirection;
  money: Money;
  balanceBefore: Money;
  balanceAfter: Money;
  createdAt: Date;
}

export type CreateLedgerEntryProps = LedgerEntryState;

/**
 * Lançamento do livro-razão (ledger). Imutável por estrutura:
 * todos os campos são `readonly`, a instância é congelada e não existe
 * nenhum método que altere estado. Um lançamento errado nunca é editado —
 * é compensado por um novo lançamento (ex.: ROLLBACK).
 */
export class WalletLedgerEntry {
  private readonly _createdAt: Date;

  private constructor(
    public readonly id: string,
    public readonly walletId: string,
    public readonly transactionId: string,
    public readonly walletVersion: number,
    public readonly direction: LedgerDirection,
    public readonly money: Money,
    public readonly balanceBefore: Money,
    public readonly balanceAfter: Money,
    createdAt: Date,
  ) {
    // Object.freeze não congela objetos internos, e Date é mutável (setTime).
    // Guardamos uma cópia e o getter devolve outra cópia.
    this._createdAt = new Date(createdAt.getTime());
    Object.freeze(this);
  }

  get createdAt(): Date {
    return new Date(this._createdAt.getTime());
  }

  /** Cria um lançamento novo, validando a aritmética. */
  static create(props: CreateLedgerEntryProps): WalletLedgerEntry {
    if (!props.money.isPositive()) {
      throw new InvalidLedgerEntryError('money must be positive');
    }
    if (!Number.isInteger(props.walletVersion) || props.walletVersion < 1) {
      throw new InvalidLedgerEntryError('walletVersion must be an integer >= 1');
    }
    if (props.balanceAfter.isNegative()) {
      throw new InvalidLedgerEntryError('balanceAfter cannot be negative');
    }

    const entry = WalletLedgerEntry.rehydrate(props);
    if (!entry.isBalanced()) {
      throw new InvalidLedgerEntryError('balanceBefore ± money must equal balanceAfter');
    }
    return entry;
  }

  /** Reconstrói a partir da persistência, sem revalidar. */
  static rehydrate(state: LedgerEntryState): WalletLedgerEntry {
    return new WalletLedgerEntry(
      state.id,
      state.walletId,
      state.transactionId,
      state.walletVersion,
      state.direction,
      state.money,
      state.balanceBefore,
      state.balanceAfter,
      state.createdAt,
    );
  }

  /** balanceBefore ± money === balanceAfter */
  isBalanced(): boolean {
    const expectedAfter =
      this.direction === LedgerDirection.Credit
        ? this.balanceBefore.add(this.money)
        : this.balanceBefore.subtract(this.money);
    return expectedAfter.equals(this.balanceAfter);
  }
}
