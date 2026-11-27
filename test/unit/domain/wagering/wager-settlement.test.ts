import { describe, expect, test } from 'bun:test';
import { LedgerDirection } from '../../../../src/domain/wallet/ledger-direction';
import type { Wallet } from '../../../../src/domain/wallet/wallet';
import { FailureCode } from '../../../../src/domain/wagering/failure-code';
import type { WagerTransaction } from '../../../../src/domain/wagering/wager-transaction';
import { WagerSettlement, type SettlementInput } from '../../../../src/domain/wagering/wager-settlement';
import { WagerTransactionKind as Kind } from '../../../../src/domain/wagering/wager-transaction-kind';
import { WagerTransactionStatus as Status } from '../../../../src/domain/wagering/wager-transaction-status';
import { InvalidTransactionStateError } from '../../../../src/domain/wagering/wagering-errors';
import {
  aReversalOf,
  aTransaction,
  aWallet,
  brl,
  nextId,
  referenceRetryPolicy,
  T0,
} from '../../../support/domain-builders';

const settlement = new WagerSettlement(referenceRetryPolicy);

function settle(
  transaction: WagerTransaction,
  wallet: Wallet,
  extra: Partial<Omit<SettlementInput, 'transaction' | 'wallet'>> = {},
) {
  return settlement.settle({
    transaction,
    wallet,
    reference: undefined,
    referenceAlreadyReversed: false,
    ledgerEntryId: nextId('entry'),
    at: T0,
    ...extra,
  });
}

/** Aplica uma transação e devolve-a PROCESSED, para servir de referência. */
function applied(transaction: WagerTransaction, wallet: Wallet, reference?: WagerTransaction) {
  const outcome = settle(transaction, wallet, { reference });
  expect(outcome.status).toBe(Status.Processed);
  return transaction;
}

describe('BET', () => {
  test('debita, gera 1 lançamento DEBIT e guarda o saldo observado', () => {
    const wallet = aWallet('100.00');
    const bet = aTransaction({ money: brl('25.00') });

    const outcome = settle(bet, wallet);

    expect(outcome.status).toBe(Status.Processed);
    if (outcome.status !== Status.Processed) return;
    expect(outcome.ledgerEntry!.direction).toBe(LedgerDirection.Debit);
    expect(wallet.balance.equals(brl('75.00'))).toBe(true);
    expect(bet.balanceAfter!.equals(brl('75.00'))).toBe(true);
  });

  test('saldo insuficiente → REJECTED INSUFFICIENT_FUNDS, saldo intacto', () => {
    const wallet = aWallet('10.00');
    const bet = aTransaction({ money: brl('10.01') });

    expect(settle(bet, wallet)).toEqual({ status: Status.Rejected, failureCode: FailureCode.InsufficientFunds });
    expect(wallet.balance.equals(brl('10.00'))).toBe(true);
    expect(wallet.version).toBe(1);
    expect(bet.balanceAfter!.equals(brl('10.00'))).toBe(true);
  });

  test('cenário da seção 8: 100 − 80 − 80 → uma PROCESSED, outra REJECTED, saldo 20', () => {
    const wallet = aWallet('100.00');
    const first = settle(aTransaction({ money: brl('80.00') }), wallet);
    const second = settle(aTransaction({ money: brl('80.00') }), wallet);

    expect(first.status).toBe(Status.Processed);
    expect(second).toEqual({ status: Status.Rejected, failureCode: FailureCode.InsufficientFunds });
    expect(wallet.balance.equals(brl('20.00'))).toBe(true);
  });
});

describe('WIN', () => {
  test('credita; sem referência é válido', () => {
    const wallet = aWallet('0.00');
    const outcome = settle(aTransaction({ kind: Kind.Win, money: brl('50.00') }), wallet);
    expect(outcome.status).toBe(Status.Processed);
    expect(wallet.balance.equals(brl('50.00'))).toBe(true);
  });

  test('com referência à BET da rodada, resolve o id interno', () => {
    const wallet = aWallet('100.00');
    const bet = applied(aTransaction(), wallet);
    const win = aTransaction({ kind: Kind.Win, money: brl('30.00'), referenceExternalTransactionId: bet.externalTransactionId });

    settle(win, wallet, { reference: bet });
    expect(win.referenceTransactionId).toBe(bet.id);
    expect(wallet.balance.equals(brl('120.00'))).toBe(true);
  });
});

describe('LOSS', () => {
  test('PROCESSED sem lançamento e sem mexer no saldo nem na version', () => {
    const wallet = aWallet('100.00');
    const outcome = settle(aTransaction({ kind: Kind.Loss }), wallet);
    expect(outcome).toEqual({ status: Status.Processed, ledgerEntry: undefined });
    expect(wallet.balance.equals(brl('100.00'))).toBe(true);
    expect(wallet.version).toBe(1);
  });
});

describe('REFUND', () => {
  test('devolve o valor da BET (CREDIT)', () => {
    const wallet = aWallet('100.00');
    const bet = applied(aTransaction({ money: brl('40.00') }), wallet);
    const refund = aReversalOf(bet, Kind.Refund);

    const outcome = settle(refund, wallet, { reference: bet });
    expect(outcome.status).toBe(Status.Processed);
    expect(wallet.balance.equals(brl('100.00'))).toBe(true);
    expect(refund.referenceTransactionId).toBe(bet.id);
  });

  test('referência já revertida → REFERENCE_ALREADY_REVERSED, sem crédito', () => {
    const wallet = aWallet('100.00');
    const bet = applied(aTransaction(), wallet);

    const outcome = settle(aReversalOf(bet, Kind.Refund), wallet, { reference: bet, referenceAlreadyReversed: true });
    expect(outcome).toEqual({ status: Status.Rejected, failureCode: FailureCode.ReferenceAlreadyReversed });
    expect(wallet.balance.equals(brl('90.00'))).toBe(true);
  });

  test('referência com regra violada → rejeita com o código da análise', () => {
    const wallet = aWallet('100.00');
    const bet = applied(aTransaction({ money: brl('10.00') }), wallet);
    const outcome = settle(aReversalOf(bet, Kind.Refund, { money: brl('9.99') }), wallet, { reference: bet });
    expect(outcome).toEqual({ status: Status.Rejected, failureCode: FailureCode.ReversalAmountMismatch });
  });
});

describe('ROLLBACK', () => {
  test('de uma BET → crédito', () => {
    const wallet = aWallet('100.00');
    const bet = applied(aTransaction({ money: brl('30.00') }), wallet);
    settle(aReversalOf(bet, Kind.Rollback), wallet, { reference: bet });
    expect(wallet.balance.equals(brl('100.00'))).toBe(true);
  });

  test('de um WIN → débito', () => {
    const wallet = aWallet('10.00');
    const win = applied(aTransaction({ kind: Kind.Win, money: brl('50.00') }), wallet);
    const outcome = settle(aReversalOf(win, Kind.Rollback), wallet, { reference: win });
    expect(outcome.status).toBe(Status.Processed);
    expect(wallet.balance.equals(brl('10.00'))).toBe(true);
  });

  test('de um WIN já gasto → REVERSAL_WOULD_OVERDRAW (código ≠ de aposta sem saldo)', () => {
    const wallet = aWallet('0.00');
    const win = applied(aTransaction({ kind: Kind.Win, money: brl('50.00') }), wallet);
    applied(aTransaction({ money: brl('45.00') }), wallet); // jogador apostou o prêmio

    const rollback = aReversalOf(win, Kind.Rollback);
    const outcome = settle(rollback, wallet, { reference: win });

    expect(outcome).toEqual({ status: Status.Rejected, failureCode: FailureCode.ReversalWouldOverdraw });
    expect(wallet.balance.equals(brl('5.00'))).toBe(true);
    expect(rollback.balanceAfter!.equals(brl('5.00'))).toBe(true); // auditável: saldo no momento da decisão
  });
});

describe('referência fora de ordem', () => {
  test('referência ausente → PENDING_REFERENCE, saldo intacto', () => {
    const wallet = aWallet('100.00');
    const refund = aTransaction({ kind: Kind.Refund, referenceExternalTransactionId: 'bet-ainda-nao-chegou' });

    expect(settle(refund, wallet)).toEqual({ status: Status.PendingReference });
    expect(refund.status).toBe(Status.PendingReference);
    expect(wallet.version).toBe(1);
  });

  test('referência chega depois → o reprocessamento aplica', () => {
    const wallet = aWallet('100.00');
    const refund = aTransaction({ kind: Kind.Refund, money: brl('10.00'), referenceExternalTransactionId: 'bet-late' });
    settle(refund, wallet);

    const bet = applied(aTransaction({ externalTransactionId: 'bet-late', money: brl('10.00') }), wallet);
    const outcome = settle(refund, wallet, { reference: bet });

    expect(outcome.status).toBe(Status.Processed);
    expect(wallet.balance.equals(brl('100.00'))).toBe(true);
  });

  test('referência nunca chega → REFERENCE_NOT_FOUND ao esgotar as tentativas', () => {
    const wallet = aWallet('100.00');
    const refund = aTransaction({ kind: Kind.Refund, referenceExternalTransactionId: 'bet-sumiu' });

    settle(refund, wallet); // vira PENDING_REFERENCE
    expect(settle(refund, wallet).status).toBe(Status.PendingReference); // tentativa 1
    expect(settle(refund, wallet).status).toBe(Status.PendingReference); // tentativa 2
    expect(settle(refund, wallet)).toEqual({ status: Status.Rejected, failureCode: FailureCode.ReferenceNotFound }); // 3 = máx.
    expect(wallet.balance.equals(brl('100.00'))).toBe(true);
  });

  test('WIN cuja BET ainda não chegou também espera', () => {
    const wallet = aWallet('100.00');
    const win = aTransaction({ kind: Kind.Win, referenceExternalTransactionId: 'bet-late' });
    expect(settle(win, wallet)).toEqual({ status: Status.PendingReference });
  });
});

describe('guardas', () => {
  test('settle com wallet de outro player é erro de programação', () => {
    const wallet = aWallet('100.00');
    expect(() => settle(aTransaction({ playerId: 'outro' }), wallet)).toThrow(InvalidTransactionStateError);
  });
});
