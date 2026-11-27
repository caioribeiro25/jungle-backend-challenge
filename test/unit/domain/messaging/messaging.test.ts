import { describe, expect, test } from 'bun:test';
import { InboxMessage, InboxMessageAlreadyProcessedError } from '../../../../src/domain/messaging/inbox-message';
import { OutboxMessage, OutboxMessageAlreadyPublishedError } from '../../../../src/domain/messaging/outbox-message';
import {
  WagerTransactionPendingReference,
  WagerTransactionProcessed,
  WagerTransactionRejected,
  WalletBalanceChanged,
} from '../../../../src/domain/messaging/wagering-events';
import { ExponentialBackoff } from '../../../../src/domain/shared/exponential-backoff';
import { FailureCode } from '../../../../src/domain/wagering/failure-code';
import { WagerTransactionKind as Kind } from '../../../../src/domain/wagering/wager-transaction-kind';
import { LedgerDirection } from '../../../../src/domain/wallet/ledger-direction';
import { aTransaction, aWallet, brl, HASH, referenceRetryPolicy, T0 } from '../../../support/domain-builders';

const ctx = (eventId = 'evt-1') => ({ eventId, correlationId: 'corr-1', causationId: 'msg-1', occurredAt: T0 });

function processedBet() {
  const wallet = aWallet('100.00');
  const bet = aTransaction({ money: brl('25.00') });
  const entry = wallet.debit({ entryId: 'e-1', transactionId: bet.id, money: bet.money, at: T0 });
  bet.markProcessed({ referenceTransactionId: undefined, balanceAfter: wallet.balance, at: T0 });
  return { wallet, bet, entry };
}

describe('IntegrationEvent — envelope', () => {
  test('WalletBalanceChanged: eventType e version vêm do tipo; dinheiro como MoneyProps', () => {
    const { wallet, entry } = processedBet();
    const json = WalletBalanceChanged.from(wallet, entry, ctx()).toJSON();

    expect(json).toEqual({
      eventId: 'evt-1',
      eventType: 'WalletBalanceChanged',
      aggregateId: wallet.id,
      correlationId: 'corr-1',
      causationId: 'msg-1',
      occurredAt: '2026-11-27T10:00:00.000Z',
      version: 1,
      data: {
        walletId: wallet.id,
        transactionId: entry.transactionId,
        direction: LedgerDirection.Debit,
        money: { amount: '25.00', currency: 'BRL' },
        balanceBefore: { amount: '100.00', currency: 'BRL' },
        balanceAfter: { amount: '75.00', currency: 'BRL' },
        walletVersion: 2,
      },
    });
  });

  test('o envelope sobrevive a JSON.stringify/parse sem perder nada (payload estável)', () => {
    const { bet } = processedBet();
    const event = WagerTransactionProcessed.from(bet, ctx());
    expect(JSON.parse(JSON.stringify(event))).toEqual(event.toJSON());
  });

  test('data é imutável', () => {
    const { bet } = processedBet();
    const event = WagerTransactionProcessed.from(bet, ctx());
    expect(() => {
      (event.data.money as { amount: string }).amount = '999.00';
    }).toThrow();
  });

  test('WagerTransactionProcessed carrega o saldo observado', () => {
    const { bet } = processedBet();
    const data = WagerTransactionProcessed.from(bet, ctx()).toJSON().data;
    expect(data.balanceAfter).toEqual({ amount: '75.00', currency: 'BRL' });
    expect(data.kind).toBe(Kind.Bet);
  });

  test('WagerTransactionRejected carrega o failureCode', () => {
    const bet = aTransaction();
    bet.reject(FailureCode.InsufficientFunds, brl('5.00'));
    const data = WagerTransactionRejected.from(bet, ctx()).toJSON().data;
    expect(data.failureCode).toBe(FailureCode.InsufficientFunds);
    expect(data.observedBalance).toEqual({ amount: '5.00', currency: 'BRL' });
  });

  test('WagerTransactionPendingReference carrega a referência esperada', () => {
    const refund = aTransaction({ kind: Kind.Refund, referenceExternalTransactionId: 'bet-1' });
    refund.markPendingReference(T0, referenceRetryPolicy);
    const data = WagerTransactionPendingReference.from(refund, ctx()).toJSON().data;
    expect(data.referenceExternalTransactionId).toBe('bet-1');
    expect(data.nextAttemptAt).toBe('2026-11-27T10:00:01.000Z');
  });

  test('evento de transação no estado errado é recusado (não publica dado inventado)', () => {
    expect(() => WagerTransactionProcessed.from(aTransaction(), ctx())).toThrow();
  });
});

describe('OutboxMessage', () => {
  const backoff = ExponentialBackoff.of({ baseDelayMs: 1_000, maxDelayMs: 60_000, maxAttempts: 1_000 });
  const message = () => {
    const { wallet, entry } = processedBet();
    return OutboxMessage.enqueue(WalletBalanceChanged.from(wallet, entry, ctx('evt-42')));
  };

  test('enqueue: id = eventId, pendente e devida imediatamente', () => {
    const m = message();
    expect(m.id).toBe('evt-42');
    expect(m.eventType).toBe('WalletBalanceChanged');
    expect(m.isPending()).toBe(true);
    expect(m.isDue(T0)).toBe(true);
    expect(m.attempts).toBe(0);
  });

  test('scheduleRetry: conta a tentativa, adia com backoff e guarda o erro', () => {
    const m = message();
    m.scheduleRetry(T0, backoff, 'SQS unavailable');
    expect(m.attempts).toBe(1);
    expect(m.isDue(T0)).toBe(false);
    expect(m.isDue(new Date(T0.getTime() + 1_000))).toBe(true);
    expect(m.lastError).toBe('SQS unavailable');
  });

  test('markPublished: deixa de estar pendente; publicar de novo é erro', () => {
    const m = message();
    m.markPublished(T0);
    expect(m.isPending()).toBe(false);
    expect(m.isDue(T0)).toBe(false);
    expect(() => m.markPublished(T0)).toThrow(OutboxMessageAlreadyPublishedError);
    expect(() => m.scheduleRetry(T0, backoff)).toThrow(OutboxMessageAlreadyPublishedError);
  });
});

describe('InboxMessage', () => {
  const receive = () => InboxMessage.receive({ messageId: 'msg-1', consumerName: 'wager', payloadHash: HASH, receivedAt: T0 });

  test('receive → não processada; markProcessed → processada', () => {
    const m = receive();
    expect(m.isProcessed()).toBe(false);
    m.markProcessed(T0);
    expect(m.isProcessed()).toBe(true);
  });

  test('processar duas vezes é erro', () => {
    const m = receive();
    m.markProcessed(T0);
    expect(() => m.markProcessed(T0)).toThrow(InboxMessageAlreadyProcessedError);
  });

  test('matchesPayload detecta mesmo messageId com conteúdo diferente', () => {
    expect(receive().matchesPayload(HASH)).toBe(true);
    expect(receive().matchesPayload('b'.repeat(64))).toBe(false);
  });
});
