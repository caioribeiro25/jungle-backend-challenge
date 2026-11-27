import { CurrencyMismatchError } from '../shared/domain-error';
import { Money } from '../shared/money';
import { LedgerDirection } from './ledger-direction';
import { InsufficientFundsError, InvalidWalletOperationError } from './wallet-errors';
import { WalletLedgerEntry } from './wallet-ledger-entry';

export interface WalletState {
  id: string;
  playerId: string;
  currency: string;
  balance: Money;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface OpenWalletProps {
  id: string;
  playerId: string;
  initialBalance: Money;
  /** Id da transação interna OPENING. Só é usado quando o saldo inicial é > 0. */
  openingTransactionId: string;
  /** Id do lançamento de abertura. Só é usado quando o saldo inicial é > 0. */
  openingEntryId: string;
  at: Date;
}

export interface OpenedWallet {
  wallet: Wallet;
  /** Crédito de abertura; ausente quando o saldo inicial é zero. */
  openingEntry: WalletLedgerEntry | undefined;
}

/** Dados de uma movimentação de saldo. Ids e horário vêm de fora para o domínio ser determinístico. */
export interface BalanceMovement {
  entryId: string;
  transactionId: string;
  money: Money;
  at: Date;
}

/**
 * Aggregate Root da carteira.
 *
 * Única porta de entrada para alterar saldo: `debit` e `credit`. Cada uma
 * devolve o `WalletLedgerEntry` correspondente — não existe caminho que mude
 * o saldo sem produzir um lançamento. É assim que "saldo e ledger
 * consistentes" vira consequência do desenho, e não disciplina de quem chama.
 */
export class Wallet {
  static readonly INITIAL_VERSION = 1;

  private readonly _createdAt: Date;
  private _updatedAt: Date;

  private constructor(
    public readonly id: string,
    public readonly playerId: string,
    public readonly currency: string,
    private _balance: Money,
    private _version: number,
    createdAt: Date,
    updatedAt: Date,
  ) {
    // Date é mutável: guardamos cópias e os getters devolvem cópias.
    this._createdAt = new Date(createdAt.getTime());
    this._updatedAt = new Date(updatedAt.getTime());
  }

  /**
   * Abre a wallet. A moeda vem do saldo inicial. `version` nasce em 1 —
   * já contando o crédito de abertura, como no contrato da API.
   */
  static open(props: OpenWalletProps): OpenedWallet {
    const { initialBalance } = props;
    if (initialBalance.isNegative()) {
      throw new InvalidWalletOperationError('initial balance cannot be negative');
    }

    const wallet = new Wallet(
      props.id,
      props.playerId,
      initialBalance.currency,
      initialBalance,
      Wallet.INITIAL_VERSION,
      props.at,
      props.at,
    );

    const openingEntry = initialBalance.isPositive()
      ? WalletLedgerEntry.create({
          id: props.openingEntryId,
          walletId: props.id,
          transactionId: props.openingTransactionId,
          walletVersion: Wallet.INITIAL_VERSION,
          direction: LedgerDirection.Credit,
          money: initialBalance,
          balanceBefore: Money.zero(initialBalance.currency),
          balanceAfter: initialBalance,
          createdAt: props.at,
        })
      : undefined;

    return { wallet, openingEntry };
  }

  /** Reconstrução a partir da persistência — não revalida transições. */
  static rehydrate(state: WalletState): Wallet {
    return new Wallet(
      state.id,
      state.playerId,
      state.currency,
      state.balance,
      state.version,
      state.createdAt,
      state.updatedAt,
    );
  }

  get balance(): Money {
    return this._balance;
  }

  get version(): number {
    return this._version;
  }

  get createdAt(): Date {
    return new Date(this._createdAt.getTime());
  }

  get updatedAt(): Date {
    return new Date(this._updatedAt.getTime());
  }

  /**
   * Consulta de negócio: o saldo cobre este débito?
   * O caso de uso pergunta antes de debitar para escolher o failureCode certo
   * (aposta sem saldo ≠ reversão que deixaria saldo negativo).
   */
  hasSufficientFunds(money: Money): boolean {
    this.assertSameCurrency(money);
    return !this._balance.isLessThan(money);
  }

  debit(movement: BalanceMovement): WalletLedgerEntry {
    this.assertValidMovement(movement.money);
    if (!this.hasSufficientFunds(movement.money)) {
      throw new InsufficientFundsError();
    }
    return this.apply(LedgerDirection.Debit, movement, this._balance.subtract(movement.money));
  }

  credit(movement: BalanceMovement): WalletLedgerEntry {
    this.assertValidMovement(movement.money);
    return this.apply(LedgerDirection.Credit, movement, this._balance.add(movement.money));
  }

  /**
   * Cria o lançamento ANTES de mudar o estado. Se a criação falhar,
   * a wallet continua exatamente como estava — nunca fica meio alterada.
   */
  private apply(
    direction: LedgerDirection,
    movement: BalanceMovement,
    balanceAfter: Money,
  ): WalletLedgerEntry {
    const nextVersion = this._version + 1;
    const entry = WalletLedgerEntry.create({
      id: movement.entryId,
      walletId: this.id,
      transactionId: movement.transactionId,
      walletVersion: nextVersion,
      direction,
      money: movement.money,
      balanceBefore: this._balance,
      balanceAfter,
      createdAt: movement.at,
    });

    this._balance = balanceAfter;
    this._version = nextVersion;
    this._updatedAt = new Date(movement.at.getTime());
    return entry;
  }

  private assertValidMovement(money: Money): void {
    this.assertSameCurrency(money);
    if (!money.isPositive()) {
      throw new InvalidWalletOperationError('movement amount must be positive');
    }
  }

  private assertSameCurrency(money: Money): void {
    if (money.currency !== this.currency) {
      throw new CurrencyMismatchError(this.currency, money.currency);
    }
  }
}
