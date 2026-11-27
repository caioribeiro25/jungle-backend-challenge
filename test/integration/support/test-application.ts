import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import { WageringEventRecorder } from '../../../src/application/events/wagering-event-recorder';
import { SubmitWagerTransactionUseCase } from '../../../src/application/wagering/submit-wager-transaction.use-case';
import type { SubmitWagerTransactionCommand } from '../../../src/application/wagering/wager-transaction-command';
import { CreateWalletUseCase } from '../../../src/application/wallets/create-wallet.use-case';
import { ExponentialBackoff } from '../../../src/domain/shared/exponential-backoff';
import { WagerSettlement } from '../../../src/domain/wagering/wager-settlement';
import { WagerTransactionKind } from '../../../src/domain/wagering/wager-transaction-kind';
import { createOrmConfig } from '../../../src/infrastructure/persistence/mikro-orm.config';
import { MikroOrmTransactionManager } from '../../../src/infrastructure/persistence/mikro-orm-transaction-manager';
import { SystemClock, UuidV7Generator } from '../../../src/infrastructure/system';
import { TEST_DATABASE_URL } from './database';

/** Monta os casos de uso com a infraestrutura REAL (Postgres de teste). */
export async function createTestApplication(options: { poolSize?: number } = {}) {
  const orm = await MikroORM.init(
    createOrmConfig({ databaseUrl: TEST_DATABASE_URL, silentMigrations: true, poolSize: options.poolSize ?? 20 }),
  );
  const transactions = new MikroOrmTransactionManager(orm, { lockTimeoutMs: 10_000 });
  const ids = new UuidV7Generator();
  const clock = new SystemClock();
  const settlement = new WagerSettlement(
    ExponentialBackoff.of({ baseDelayMs: 1_000, maxDelayMs: 300_000, maxAttempts: 10 }),
  );

  const events = new WageringEventRecorder(ids, clock);

  return {
    orm,
    transactions,
    settlement,
    events,
    ids,
    clock,
    createWallet: new CreateWalletUseCase(transactions, events, ids, clock),
    submitTransaction: new SubmitWagerTransactionUseCase(transactions, settlement, events, ids, clock),
    close: () => orm.close(true),
  };
}

export type TestApplication = Awaited<ReturnType<typeof createTestApplication>>;

/** Comando de BET válido; cada teste sobrescreve o que importa. */
export function betCommand(
  walletId: string,
  playerId: string,
  overrides: Partial<SubmitWagerTransactionCommand> = {},
): SubmitWagerTransactionCommand {
  const externalTransactionId = overrides.externalTransactionId ?? `tx-${randomUUID()}`;
  const providerId = overrides.providerId ?? 'provider-a';
  return {
    idempotencyKey: `${providerId}:${externalTransactionId}`,
    providerId,
    externalTransactionId,
    playerId,
    walletId,
    roundId: 'round-987',
    gameId: 'fortune-chimp',
    kind: WagerTransactionKind.Bet,
    money: { amount: '25.00', currency: 'BRL' },
    ...overrides,
  };
}
