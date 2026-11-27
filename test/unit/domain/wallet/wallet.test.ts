import { describe, expect, test } from 'bun:test';
import { CurrencyMismatchError } from '../../../../src/domain/shared/domain-error';
import { Money } from '../../../../src/domain/shared/money';
import { LedgerDirection } from '../../../../src/domain/wallet/ledger-direction';
import { Wallet } from '../../../../src/domain/wallet/wallet';
import {
  InsufficientFundsError,
  InvalidWalletOperationError,
} from '../../../../src/domain/wallet/wallet-errors';
import type { WalletLedgerEntry } from '../../../../src/domain/wallet/wallet-ledger-entry';

const brl = (amount: string) => Money.from({ amount, currency: 'BRL' });
const OPENED_AT = new Date('2026-11-27T10:00:00.000Z');
const LATER = new Date('2026-11-27T10:05:00.000Z');

let seq = 0;
const movement = (amount: string, currency = 'BRL') => ({
  entryId: `entry-${++seq}`,
  transactionId: `tx-${seq}`,
  money: Money.from({ amount, currency }),
  at: LATER,
});

function openWallet(initial: string) {
  return Wallet.open({
    id: 'wallet-1',
    playerId: 'player-1',
    initialBalance: brl(initial),
    openingTransactionId: 'tx-opening',
    openingEntryId: 'entry-opening',
    at: OPENED_AT,
  });
}

/** Reconstrói o saldo somando o ledger do zero — a invariante final do enunciado. */
function balanceFromLedger(entries: WalletLedgerEntry[]): Money {
  return entries.reduce(
    (acc, e) => (e.direction === LedgerDirection.Credit ? acc.add(e.money) : acc.subtract(e.money)),
    Money.zero('BRL'),
  );
}

describe('Wallet.open', () => {
  test('saldo inicial positivo gera crédito de abertura e version 1', () => {
    const { wallet, openingEntry } = openWallet('1000.00');

    expect(wallet.balance.equals(brl('1000.00'))).toBe(true);
    expect(wallet.currency).toBe('BRL');
    expect(wallet.version).toBe(1);
    expect(openingEntry).toBeDefined();
    expect(openingEntry!.direction).toBe(LedgerDirection.Credit);
    expect(openingEntry!.transactionId).toBe('tx-opening');
    expect(openingEntry!.balanceBefore.isZero()).toBe(true);
    expect(openingEntry!.balanceAfter.equals(brl('1000.00'))).toBe(true);
  });

  test('saldo inicial zero não gera lançamento', () => {
    const { wallet, openingEntry } = openWallet('0.00');
    expect(wallet.balance.isZero()).toBe(true);
    expect(wallet.version).toBe(1);
    expect(openingEntry).toBeUndefined();
  });

  test('saldo inicial negativo é rejeitado', () => {
    expect(() =>
      Wallet.open({
        id: 'w',
        playerId: 'p',
        initialBalance: brl('1.00').negate(),
        openingTransactionId: 't',
        openingEntryId: 'e',
        at: OPENED_AT,
      }),
    ).toThrow(InvalidWalletOperationError);
  });
});

describe('Wallet.debit', () => {
  test('reduz saldo, incrementa version e devolve lançamento DEBIT', () => {
    const { wallet } = openWallet('100.00');
    const entry = wallet.debit(movement('25.00'));

    expect(wallet.balance.equals(brl('75.00'))).toBe(true);
    expect(wallet.version).toBe(2);
    expect(wallet.updatedAt).toEqual(LATER);
    expect(entry.direction).toBe(LedgerDirection.Debit);
    expect(entry.walletId).toBe('wallet-1');
    expect(entry.balanceBefore.equals(brl('100.00'))).toBe(true);
    expect(entry.balanceAfter.equals(brl('75.00'))).toBe(true);
  });

  test('pode debitar exatamente o saldo inteiro', () => {
    const { wallet } = openWallet('80.00');
    wallet.debit(movement('80.00'));
    expect(wallet.balance.isZero()).toBe(true);
  });

  test('saldo insuficiente lança erro e NÃO altera saldo nem version', () => {
    const { wallet } = openWallet('100.00');
    expect(() => wallet.debit(movement('100.01'))).toThrow(InsufficientFundsError);
    expect(wallet.balance.equals(brl('100.00'))).toBe(true);
    expect(wallet.version).toBe(1);
  });

  test('cenário da seção 8 em memória: 100 − 80 − 80 → um débito, saldo 20', () => {
    const { wallet, openingEntry } = openWallet('100.00');
    const ledger = [openingEntry!];

    ledger.push(wallet.debit(movement('80.00')));
    expect(wallet.hasSufficientFunds(brl('80.00'))).toBe(false);
    expect(() => wallet.debit(movement('80.00'))).toThrow(InsufficientFundsError);

    expect(wallet.balance.equals(brl('20.00'))).toBe(true);
    expect(ledger.filter((e) => e.direction === LedgerDirection.Debit)).toHaveLength(1);
  });
});

describe('Wallet.credit', () => {
  test('aumenta saldo, incrementa version e devolve lançamento CREDIT', () => {
    const { wallet } = openWallet('10.00');
    const entry = wallet.credit(movement('5.50'));

    expect(wallet.balance.equals(brl('15.50'))).toBe(true);
    expect(wallet.version).toBe(2);
    expect(entry.direction).toBe(LedgerDirection.Credit);
  });
});

describe('Wallet — validação de movimento', () => {
  test.each([
    ['debit', (w: Wallet) => w.debit(movement('1.00', 'USD'))],
    ['credit', (w: Wallet) => w.credit(movement('1.00', 'USD'))],
    ['hasSufficientFunds', (w: Wallet) => w.hasSufficientFunds(Money.from({ amount: '1.00', currency: 'USD' }))],
  ])('%s com moeda diferente lança CurrencyMismatchError sem alterar estado', (_name, op) => {
    const { wallet } = openWallet('10.00');
    expect(() => op(wallet)).toThrow(CurrencyMismatchError);
    expect(wallet.balance.equals(brl('10.00'))).toBe(true);
    expect(wallet.version).toBe(1);
  });

  test.each(['debit', 'credit'] as const)('%s de valor zero é rejeitado', (op) => {
    const { wallet } = openWallet('10.00');
    expect(() => wallet[op](movement('0.00'))).toThrow(InvalidWalletOperationError);
    expect(wallet.version).toBe(1);
  });
});

describe('Wallet — invariantes', () => {
  test('saldo materializado == saldo reconstruído pelo ledger após várias operações', () => {
    const { wallet, openingEntry } = openWallet('500.00');
    const ledger = [openingEntry!];

    ledger.push(wallet.debit(movement('120.35')));
    ledger.push(wallet.credit(movement('300.00')));
    ledger.push(wallet.debit(movement('0.65')));
    ledger.push(wallet.credit(movement('19.99')));

    expect(balanceFromLedger(ledger).equals(wallet.balance)).toBe(true);
    expect(wallet.version).toBe(1 + 4);
  });

  test('version só muda quando o saldo muda', () => {
    const { wallet } = openWallet('10.00');
    wallet.hasSufficientFunds(brl('5.00'));
    expect(() => wallet.debit(movement('50.00'))).toThrow();
    expect(wallet.version).toBe(1);

    wallet.debit(movement('5.00'));
    expect(wallet.version).toBe(2);
  });

  test('cada lançamento encadeia: balanceAfter de um é balanceBefore do próximo', () => {
    const { wallet, openingEntry } = openWallet('50.00');
    const a = wallet.debit(movement('10.00'));
    const b = wallet.credit(movement('3.00'));

    expect(a.balanceBefore.equals(openingEntry!.balanceAfter)).toBe(true);
    expect(b.balanceBefore.equals(a.balanceAfter)).toBe(true);
  });

  test('walletVersion do lançamento é a version que a wallet passou a ter (1, 2, 3…)', () => {
    const { wallet, openingEntry } = openWallet('50.00');
    const a = wallet.debit(movement('10.00'));
    const b = wallet.credit(movement('3.00'));

    expect([openingEntry!.walletVersion, a.walletVersion, b.walletVersion]).toEqual([1, 2, 3]);
    expect(b.walletVersion).toBe(wallet.version);
  });

  test('mutar o Date recebido não altera a wallet', () => {
    const at = new Date('2026-11-27T12:00:00.000Z');
    const { wallet } = openWallet('10.00');
    wallet.credit({ entryId: 'e', transactionId: 't', money: brl('1.00'), at });
    at.setFullYear(1999);
    expect(wallet.updatedAt.getUTCFullYear()).toBe(2026);
  });

  test('mutar o Date devolvido pelos getters não altera a wallet', () => {
    const { wallet } = openWallet('10.00');
    wallet.createdAt.setFullYear(1999);
    wallet.updatedAt.setFullYear(1999);
    expect(wallet.createdAt.getUTCFullYear()).toBe(2026);
    expect(wallet.updatedAt.getUTCFullYear()).toBe(2026);
  });
});

describe('Wallet.rehydrate', () => {
  test('reconstrói o estado persistido sem revalidar', () => {
    const wallet = Wallet.rehydrate({
      id: 'w-9',
      playerId: 'p-9',
      currency: 'BRL',
      balance: brl('42.00'),
      version: 7,
      createdAt: OPENED_AT,
      updatedAt: LATER,
    });

    expect(wallet.version).toBe(7);
    expect(wallet.balance.equals(brl('42.00'))).toBe(true);
    wallet.debit(movement('2.00'));
    expect(wallet.version).toBe(8);
  });
});
