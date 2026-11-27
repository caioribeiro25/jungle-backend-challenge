import { describe, expect, test } from 'bun:test';
import { Money } from '../../../../src/domain/shared/money';
import { LedgerDirection } from '../../../../src/domain/wallet/ledger-direction';
import { InvalidLedgerEntryError } from '../../../../src/domain/wallet/wallet-errors';
import {
  type CreateLedgerEntryProps,
  WalletLedgerEntry,
} from '../../../../src/domain/wallet/wallet-ledger-entry';

const brl = (amount: string) => Money.from({ amount, currency: 'BRL' });

const props = (overrides: Partial<CreateLedgerEntryProps> = {}): CreateLedgerEntryProps => ({
  id: 'entry-1',
  walletId: 'wallet-1',
  transactionId: 'tx-1',
  walletVersion: 2,
  direction: LedgerDirection.Debit,
  money: brl('25.00'),
  balanceBefore: brl('100.00'),
  balanceAfter: brl('75.00'),
  createdAt: new Date('2026-11-27T10:00:00.000Z'),
  ...overrides,
});

describe('WalletLedgerEntry.create', () => {
  test('débito balanceado', () => {
    expect(WalletLedgerEntry.create(props()).isBalanced()).toBe(true);
  });

  test('crédito balanceado', () => {
    const entry = WalletLedgerEntry.create(
      props({ direction: LedgerDirection.Credit, balanceAfter: brl('125.00') }),
    );
    expect(entry.isBalanced()).toBe(true);
  });

  test('aritmética errada é rejeitada', () => {
    expect(() => WalletLedgerEntry.create(props({ balanceAfter: brl('80.00') }))).toThrow(
      InvalidLedgerEntryError,
    );
  });

  test('direção trocada é rejeitada (100 − 25 não é crédito)', () => {
    expect(() => WalletLedgerEntry.create(props({ direction: LedgerDirection.Credit }))).toThrow(
      InvalidLedgerEntryError,
    );
  });

  test.each([
    ['zero', Money.zero('BRL')],
    ['negativo', brl('25.00').negate()],
  ])('valor %s é rejeitado', (_label, money) => {
    expect(() => WalletLedgerEntry.create(props({ money }))).toThrow(InvalidLedgerEntryError);
  });

  test('balanceAfter negativo é rejeitado mesmo se a conta fecha', () => {
    expect(() =>
      WalletLedgerEntry.create(
        props({ balanceBefore: brl('10.00'), balanceAfter: brl('15.00').negate() }),
      ),
    ).toThrow(InvalidLedgerEntryError);
  });

  test.each([0, -1, 1.5])('walletVersion inválida (%p) é rejeitada', (walletVersion) => {
    expect(() => WalletLedgerEntry.create(props({ walletVersion }))).toThrow(InvalidLedgerEntryError);
  });

  test('moedas misturadas são rejeitadas', () => {
    expect(() =>
      WalletLedgerEntry.create(props({ money: Money.from({ amount: '25.00', currency: 'USD' }) })),
    ).toThrow();
  });
});

describe('WalletLedgerEntry — imutabilidade', () => {
  test('instância congelada', () => {
    const entry = WalletLedgerEntry.create(props());
    expect(Object.isFrozen(entry)).toBe(true);
    expect(() => {
      (entry as unknown as { direction: string }).direction = 'CREDIT';
    }).toThrow();
  });

  test('mutar o Date original não altera o lançamento', () => {
    const createdAt = new Date('2026-11-27T10:00:00.000Z');
    const entry = WalletLedgerEntry.create(props({ createdAt }));
    createdAt.setFullYear(1999);
    expect(entry.createdAt.getUTCFullYear()).toBe(2026);
  });

  test('mutar o Date devolvido pelo getter não altera o lançamento', () => {
    const entry = WalletLedgerEntry.create(props());
    entry.createdAt.setFullYear(1999);
    expect(entry.createdAt.getUTCFullYear()).toBe(2026);
  });
});

describe('WalletLedgerEntry.rehydrate', () => {
  test('não revalida (reconstrói o que já foi persistido)', () => {
    const entry = WalletLedgerEntry.rehydrate(props({ balanceAfter: brl('1.00') }));
    expect(entry.isBalanced()).toBe(false);
  });
});
