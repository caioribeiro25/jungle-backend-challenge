import type { SQSClient } from '@aws-sdk/client-sqs';
import { MikroORM } from '@mikro-orm/postgresql';
import { WageringEventRecorder } from './application/events/wagering-event-recorder';
import type { Logger } from './application/ports/observability';
import type { TransactionManager } from './application/ports/unit-of-work';
import { WageringQueries } from './application/queries/wagering-queries';
import { RecordPermanentFailureUseCase } from './application/wagering/record-permanent-failure.use-case';
import { SubmitWagerTransactionUseCase } from './application/wagering/submit-wager-transaction.use-case';
import { CreateWalletUseCase } from './application/wallets/create-wallet.use-case';
import type { AppConfig } from './config';
import { ExponentialBackoff } from './domain/shared/exponential-backoff';
import { WagerSettlement } from './domain/wagering/wager-settlement';
import { DatabaseHealthIndicator, SqsHealthIndicator } from './infrastructure/health';
import { createSqsClient } from './infrastructure/messaging/sqs-client';
import { createPinoLogger } from './infrastructure/observability/pino-logger';
import { PrometheusMetrics } from './infrastructure/observability/prometheus-metrics';
import { createOrmConfig } from './infrastructure/persistence/mikro-orm.config';
import { MikroOrmWageringReadModel } from './infrastructure/persistence/mikro-orm-read-model';
import { MikroOrmTransactionManager } from './infrastructure/persistence/mikro-orm-transaction-manager';
import { SystemClock, UuidV7Generator } from './infrastructure/system';
import type { HealthIndicator } from './interface/http/operational.controllers';

/**
 * Raiz de composição: o ÚNICO lugar que conhece as implementações concretas
 * e as liga às portas. O resto do código depende só de interfaces (DIP).
 * Trocar Postgres/SQS por outra coisa = mudar este arquivo, não as regras.
 */
export interface Container {
  config: AppConfig;
  logger: Logger;
  metrics: PrometheusMetrics;
  orm: MikroORM;
  sqs: SQSClient;
  transactions: TransactionManager;
  ids: UuidV7Generator;
  clock: SystemClock;
  settlement: WagerSettlement;
  events: WageringEventRecorder;
  createWallet: CreateWalletUseCase;
  submitTransaction: SubmitWagerTransactionUseCase;
  recordPermanentFailure: RecordPermanentFailureUseCase;
  queries: WageringQueries;
  healthIndicators: HealthIndicator[];
  close(): Promise<void>;
}

export interface ContainerOverrides {
  logger?: Logger;
}

export async function createContainer(config: AppConfig, overrides: ContainerOverrides = {}): Promise<Container> {
  const logger = overrides.logger ?? createPinoLogger(config.logLevel);
  const metrics = new PrometheusMetrics();
  const orm = await MikroORM.init(
    createOrmConfig({ databaseUrl: config.database.url, poolSize: config.database.poolSize, silentMigrations: true }),
  );
  const sqs = createSqsClient(config.sqs);

  const transactions = new MikroOrmTransactionManager(orm, {
    lockTimeoutMs: config.database.lockTimeoutMs,
    metrics,
  });
  const ids = new UuidV7Generator();
  const clock = new SystemClock();
  const settlement = new WagerSettlement(ExponentialBackoff.of(config.pendingReference.retryBackoff));
  const events = new WageringEventRecorder(ids, clock);

  return {
    config,
    logger,
    metrics,
    orm,
    sqs,
    transactions,
    ids,
    clock,
    settlement,
    events,
    createWallet: new CreateWalletUseCase(transactions, events, ids, clock, metrics),
    submitTransaction: new SubmitWagerTransactionUseCase(transactions, settlement, events, ids, clock, metrics),
    recordPermanentFailure: new RecordPermanentFailureUseCase(transactions, events, ids, clock, metrics),
    queries: new WageringQueries(new MikroOrmWageringReadModel(orm), logger, metrics),
    healthIndicators: [new DatabaseHealthIndicator(orm), new SqsHealthIndicator(sqs, config.sqs.wagerQueueUrl)],
    async close() {
      sqs.destroy();
      await orm.close(true);
    },
  };
}
