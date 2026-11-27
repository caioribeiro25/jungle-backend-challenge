import { describe, expect, test } from 'bun:test';
import { LedgerDirection } from '../../../../src/domain/wallet/ledger-direction';
import { Money } from '../../../../src/domain/shared/money';
import { FailureCode } from '../../../../src/domain/wagering/failure-code';
import { INTERNAL_PROVIDER_ID, WagerTransaction } from '../../../../src/domain/wagering/wager-transaction';
import { WagerTransactionKind as Kind } from '../../../../src/domain/wagering/wager-transaction-kind';
import { WagerTransactionStatus as Status } from '../../../../src/domain/wagering/wager-transaction-status';
import {
  InvalidTransactionStateError,
  InvalidWagerTransactionError,
} from '../../../../src/domain/wagering/wagering-errors';
import {
  aReversalOf,
  aTransaction,
  aWallet,
  brl,
  HASH,
  PLAYER_ID,
  referenceRetryPolicy,
  T0,
  WALLET_ID,
} from '../../../support/domain-builders';

const T1 = new Date('2026-11-27T10:01:00.000Z');

/** Uma BET já aplicada, para servir de referência. */
function processedBet(amount = '10.00') {
  const bet = aTransaction({ money: brl(amount) });
  bet.markProcessed({ referenceTransactionId: undefined, balanceAfter: brl('90.00'), at: T0 });
  return bet;
}

describe('WagerTransaction.create', () => {
  test('nasce PENDING, sem falha e sem tentativas', () => {
    const tx = aTransaction();
    expect(tx.status).toBe(Status.Pending);
    expect(tx.failureCode).toBeUndefined();
    expect(tx.attempts).toBe(0);
    expect(tx.isTerminal()).toBe(false);
  });

  test('OPENING não pode ser submetido', () => {
    expect(() => aTransaction({ kind: Kind.Opening })).toThrow(InvalidWagerTransactionError);
  });

  test('provider reservado "internal" é recusado', () => {
    expect(() => aTransaction({ providerId: INTERNAL_PROVIDER_ID })).toThrow(InvalidWagerTransactionError);
  });

  test.each([Kind.Refund, Kind.Rollback])('%s exige referência', (kind) => {
    expect(() => aTransaction({ kind })).toThrow(InvalidWagerTransactionError);
  });

  test('BET não aceita referência', () => {
    expect(() => aTransaction({ kind: Kind.Bet, referenceExternalTransactionId: 'x' })).toThrow(
      InvalidWagerTransactionError,
    );
  });

  test.each([Kind.Win, Kind.Loss])('%s aceita referência opcional', (kind) => {
    expect(aTransaction({ kind }).hasReference()).toBe(false);
    expect(aTransaction({ kind, referenceExternalTransactionId: 'bet-1' }).hasReference()).toBe(true);
  });

  test('transação não pode referenciar a si mesma', () => {
    expect(() =>
      aTransaction({ kind: Kind.Refund, externalTransactionId: 'a', referenceExternalTransactionId: 'a' }),
    ).toThrow(InvalidWagerTransactionError);
  });

  test.each([Kind.Bet, Kind.Win, Kind.Refund])('%s com valor zero é recusado', (kind) => {
    const referenceExternalTransactionId = kind === Kind.Refund ? 'bet-1' : undefined;
    expect(() => aTransaction({ kind, money: Money.zero('BRL'), referenceExternalTransactionId })).toThrow(
      InvalidWagerTransactionError,
    );
  });

  test('LOSS com valor zero é aceito (não move saldo)', () => {
    expect(aTransaction({ kind: Kind.Loss, money: Money.zero('BRL') }).affectsBalance()).toBe(false);
  });

  test.each([
    ['providerId', { providerId: '' }],
    ['roundId', { roundId: '   ' }],
    ['gameId', { gameId: 'g'.repeat(129) }],
    ['payloadHash', { payloadHash: 'ABC' }],
  ])('campo inválido é recusado: %s', (_field, overrides) => {
    expect(() => aTransaction(overrides)).toThrow(InvalidWagerTransactionError);
  });
});

describe('WagerTransaction.opening', () => {
  test('nasce PROCESSED, interno, com saldo observado igual ao valor', () => {
    const tx = WagerTransaction.opening({
      id: 'tx-open', walletId: WALLET_ID, playerId: PLAYER_ID, money: brl('100.00'), payloadHash: HASH, at: T0,
    });
    expect(tx.kind).toBe(Kind.Opening);
    expect(tx.providerId).toBe(INTERNAL_PROVIDER_ID);
    expect(tx.status).toBe(Status.Processed);
    expect(tx.balanceAfter!.equals(brl('100.00'))).toBe(true);
    expect(tx.ledgerDirectionFor()).toBe(LedgerDirection.Credit);
  });
});

describe('WagerTransaction — transições', () => {
  test('PENDING → PROCESSED registra saldo e horário', () => {
    const tx = aTransaction();
    tx.markProcessed({ referenceTransactionId: undefined, balanceAfter: brl('90.00'), at: T1 });
    expect(tx.status).toBe(Status.Processed);
    expect(tx.balanceAfter!.equals(brl('90.00'))).toBe(true);
    expect(tx.processedAt).toEqual(T1);
  });

  test('PENDING → REJECTED guarda o código e o saldo observado', () => {
    const tx = aTransaction();
    tx.reject(FailureCode.InsufficientFunds, brl('5.00'));
    expect(tx.status).toBe(Status.Rejected);
    expect(tx.failureCode).toBe(FailureCode.InsufficientFunds);
    expect(tx.balanceAfter!.equals(brl('5.00'))).toBe(true);
  });

  test('PENDING → FAILED guarda o código e o saldo observado (replay consistente)', () => {
    const tx = aTransaction();
    tx.fail(FailureCode.PermanentInfrastructureFailure, brl('42.00'));
    expect(tx.status).toBe(Status.Failed);
    expect(tx.failureCode).toBe(FailureCode.PermanentInfrastructureFailure);
    expect(tx.balanceAfter!.equals(brl('42.00'))).toBe(true);
    expect(tx.isTerminal()).toBe(true);
  });

  test('PENDING → PENDING_REFERENCE → retentativas com backoff', () => {
    const tx = aTransaction({ kind: Kind.Refund, referenceExternalTransactionId: 'bet-1' });
    tx.markPendingReference(T0, referenceRetryPolicy);
    expect(tx.status).toBe(Status.PendingReference);
    expect(tx.nextAttemptAt!.toISOString()).toBe('2026-11-27T10:00:01.000Z');

    tx.recordReferenceAttempt(T0, referenceRetryPolicy);
    expect(tx.attempts).toBe(1);
    expect(tx.nextAttemptAt!.toISOString()).toBe('2026-11-27T10:00:02.000Z');
  });

  test('BET não pode ficar esperando referência', () => {
    expect(() => aTransaction().markPendingReference(T0, referenceRetryPolicy)).toThrow(InvalidTransactionStateError);
  });

  test('REFUND não pode ser PROCESSED sem a referência resolvida', () => {
    const tx = aTransaction({ kind: Kind.Refund, referenceExternalTransactionId: 'bet-1' });
    expect(() => tx.markProcessed({ referenceTransactionId: undefined, balanceAfter: brl('1.00'), at: T0 })).toThrow(
      InvalidTransactionStateError,
    );
  });

  const terminalize = {
    PROCESSED: (tx: WagerTransaction) =>
      tx.markProcessed({ referenceTransactionId: undefined, balanceAfter: brl('1.00'), at: T0 }),
    REJECTED: (tx: WagerTransaction) => tx.reject(FailureCode.InsufficientFunds),
    FAILED: (tx: WagerTransaction) => tx.fail(FailureCode.PermanentInfrastructureFailure),
  };

  test.each(Object.keys(terminalize) as (keyof typeof terminalize)[])(
    'estado terminal %s não aceita nenhuma transição',
    (state) => {
      const tx = aTransaction();
      terminalize[state](tx);
      expect(tx.isTerminal()).toBe(true);
      for (const attempt of Object.values(terminalize)) {
        expect(() => attempt(tx)).toThrow(InvalidTransactionStateError);
      }
      expect(tx.status).toBe(state as Status);
    },
  );
});

describe('WagerTransaction — consultas', () => {
  test('matchesPayload compara o hash', () => {
    const tx = aTransaction();
    expect(tx.matchesPayload(HASH)).toBe(true);
    expect(tx.matchesPayload('b'.repeat(64))).toBe(false);
  });

  test.each([
    [Kind.Bet, LedgerDirection.Debit],
    [Kind.Win, LedgerDirection.Credit],
  ])('%s produz %s', (kind, direction) => {
    expect(aTransaction({ kind }).ledgerDirectionFor()).toBe(direction);
  });

  test('REFUND produz CREDIT', () => {
    expect(aReversalOf(processedBet(), Kind.Refund).ledgerDirectionFor()).toBe(LedgerDirection.Credit);
  });

  test('ROLLBACK produz o inverso da referência', () => {
    const bet = processedBet();
    const win = aTransaction({ kind: Kind.Win });
    expect(aReversalOf(bet, Kind.Rollback).ledgerDirectionFor(bet)).toBe(LedgerDirection.Credit);
    expect(aReversalOf(win, Kind.Rollback).ledgerDirectionFor(win)).toBe(LedgerDirection.Debit);
  });

  test('LOSS não produz lançamento', () => {
    expect(() => aTransaction({ kind: Kind.Loss }).ledgerDirectionFor()).toThrow(InvalidTransactionStateError);
  });

  test('assessWallet aponta player e moeda divergentes', () => {
    const wallet = aWallet('10.00');
    expect(aTransaction().assessWallet(wallet)).toBeUndefined();
    expect(aTransaction({ playerId: 'outro' }).assessWallet(wallet)).toBe(FailureCode.WalletPlayerMismatch);
    expect(aTransaction({ money: Money.from({ amount: '1.00', currency: 'USD' }) }).assessWallet(wallet)).toBe(
      FailureCode.CurrencyMismatch,
    );
  });
});

describe('WagerTransaction.assessReference', () => {
  test('referência válida', () => {
    const bet = processedBet();
    expect(aReversalOf(bet, Kind.Refund).assessReference(bet)).toEqual({ kind: 'VALID' });
  });

  test.each([
    ['outro provider', { providerId: 'provider-b' }],
    ['outra rodada', { roundId: 'round-2' }],
    ['outro player', { playerId: 'player-2' }],
    ['outra wallet', { walletId: 'wallet-2' }],
  ])('referência de %s → REFERENCE_MISMATCH', (_label, overrides) => {
    const bet = processedBet();
    expect(aReversalOf(bet, Kind.Refund, overrides).assessReference(bet)).toEqual({
      kind: 'INVALID',
      failureCode: FailureCode.ReferenceMismatch,
    });
  });

  test('REFUND de um WIN → REFERENCE_KIND_NOT_ALLOWED', () => {
    const win = aTransaction({ kind: Kind.Win });
    win.markProcessed({ referenceTransactionId: undefined, balanceAfter: brl('1.00'), at: T0 });
    expect(aReversalOf(win, Kind.Refund).assessReference(win)).toEqual({
      kind: 'INVALID',
      failureCode: FailureCode.ReferenceKindNotAllowed,
    });
  });

  test('referência ainda pendente → NOT_READY (esperar, não rejeitar)', () => {
    const pendingWin = aTransaction({ kind: Kind.Win, referenceExternalTransactionId: 'bet-x' });
    pendingWin.markPendingReference(T0, referenceRetryPolicy);
    expect(aReversalOf(pendingWin, Kind.Rollback).assessReference(pendingWin)).toEqual({ kind: 'NOT_READY' });
  });

  test('referência REJECTED → REFERENCE_NOT_PROCESSED', () => {
    const bet = aTransaction();
    bet.reject(FailureCode.InsufficientFunds);
    expect(aReversalOf(bet, Kind.Refund).assessReference(bet)).toEqual({
      kind: 'INVALID',
      failureCode: FailureCode.ReferenceNotProcessed,
    });
  });

  test('reversão com valor diferente → REVERSAL_AMOUNT_MISMATCH', () => {
    const bet = processedBet('10.00');
    expect(aReversalOf(bet, Kind.Refund, { money: brl('5.00') }).assessReference(bet)).toEqual({
      kind: 'INVALID',
      failureCode: FailureCode.ReversalAmountMismatch,
    });
  });

  test('WIN pode ter valor diferente da BET referenciada', () => {
    const bet = processedBet('10.00');
    const win = aTransaction({ kind: Kind.Win, money: brl('35.00'), referenceExternalTransactionId: bet.externalTransactionId });
    expect(win.assessReference(bet)).toEqual({ kind: 'VALID' });
  });
});
