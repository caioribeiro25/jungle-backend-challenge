import { ExponentialBackoff } from '../../src/domain/shared/exponential-backoff';
import { Money } from '../../src/domain/shared/money';
import { WagerTransaction, type CreateWagerTransactionProps } from '../../src/domain/wagering/wager-transaction';
import { WagerTransactionKind } from '../../src/domain/wagering/wager-transaction-kind';
import { Wallet } from '../../src/domain/wallet/wallet';

/** Builders de teste: defaults válidos, e cada teste sobrescreve só o que importa. */

export const T0 = new Date('2026-11-27T10:00:00.000Z');
export const HASH = 'a'.repeat(64);
export const WALLET_ID = 'wallet-1';
export const PLAYER_ID = 'player-1';

export const brl = (amount: string) => Money.from({ amount, currency: 'BRL' });

let seq = 0;
export const nextId = (prefix: string) => `${prefix}-${++seq}`;

export function aWallet(balance: string): Wallet {
  return Wallet.open({
    id: WALLET_ID,
    playerId: PLAYER_ID,
    initialBalance: brl(balance),
    openingTransactionId: nextId('tx'),
    openingEntryId: nextId('entry'),
    at: T0,
  }).wallet;
}

export function aTransaction(overrides: Partial<CreateWagerTransactionProps> = {}): WagerTransaction {
  const externalTransactionId = overrides.externalTransactionId ?? nextId('ext');
  return WagerTransaction.create({
    id: nextId('tx'),
    providerId: 'provider-a',
    externalTransactionId,
    idempotencyKey: `provider-a:${externalTransactionId}`,
    payloadHash: HASH,
    walletId: WALLET_ID,
    playerId: PLAYER_ID,
    roundId: 'round-1',
    gameId: 'fortune-chimp',
    kind: WagerTransactionKind.Bet,
    money: brl('10.00'),
    createdAt: T0,
    ...overrides,
  });
}

/** Cria uma transação que referencia `reference` (mesmo contexto). */
export function aReversalOf(
  reference: WagerTransaction,
  kind: WagerTransactionKind,
  overrides: Partial<CreateWagerTransactionProps> = {},
): WagerTransaction {
  return aTransaction({
    kind,
    money: reference.money,
    roundId: reference.roundId!,
    referenceExternalTransactionId: reference.externalTransactionId,
    ...overrides,
  });
}

export const referenceRetryPolicy = ExponentialBackoff.of({
  baseDelayMs: 1_000,
  maxDelayMs: 60_000,
  maxAttempts: 3,
});
