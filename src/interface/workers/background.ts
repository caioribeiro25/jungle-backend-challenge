import { OutboxRelay } from '../../application/messaging/outbox-relay';
import { ReprocessPendingReferencesUseCase } from '../../application/wagering/reprocess-pending-references.use-case';
import type { Container } from '../../composition';
import { ExponentialBackoff } from '../../domain/shared/exponential-backoff';
import { SqsEventPublisher } from '../../infrastructure/messaging/sqs-event-publisher';
import { WagerTransactionConsumer } from '../sqs/wager-transaction-consumer';
import { PollingWorker } from './polling-worker';

/**
 * Inicia os componentes de segundo plano conforme `ROLES` e devolve as
 * funções de parada (chamadas no SIGTERM, na ordem inversa).
 */
export function startBackgroundComponents(container: Container): Array<() => Promise<void>> {
  const { config } = container;
  const stops: Array<() => Promise<void>> = [];

  if (config.roles.has('consumer')) {
    const consumer = createConsumer(container);
    consumer.start();
    stops.push(() => consumer.stop());
  }

  if (config.roles.has('outbox')) {
    const relay = createOutboxRelay(container);
    const worker = new PollingWorker(() => relay.relayBatch(), container.logger, {
      name: 'outbox-relay',
      intervalMs: config.outbox.pollIntervalMs,
      batchSize: config.outbox.batchSize,
    });
    worker.start();
    stops.push(() => worker.stop());
  }

  if (config.roles.has('pending-reference')) {
    const reprocess = createPendingReferenceReprocessor(container);
    const worker = new PollingWorker(() => reprocess.runBatch(), container.logger, {
      name: 'pending-reference',
      intervalMs: config.pendingReference.pollIntervalMs,
      batchSize: config.pendingReference.batchSize,
    });
    worker.start();
    stops.push(() => worker.stop());
  }

  return stops;
}

export function createConsumer(container: Container): WagerTransactionConsumer {
  const { config } = container;
  return new WagerTransactionConsumer(container.sqs, container.submitTransaction, container.logger, container.metrics, {
    queueUrl: config.sqs.wagerQueueUrl,
    dlqUrl: config.sqs.wagerDlqUrl,
    consumerName: config.consumer.name,
    waitTimeSeconds: config.consumer.waitTimeSeconds,
    maxMessages: config.consumer.maxMessages,
    maxReceiveCount: config.consumer.maxReceiveCount,
    retryBackoff: config.consumer.retryBackoff,
    shutdownTimeoutMs: config.consumer.shutdownTimeoutMs,
    ...(config.consumer.visibilityTimeoutSeconds !== undefined
      ? { visibilityTimeoutSeconds: config.consumer.visibilityTimeoutSeconds }
      : {}),
  }, container.recordPermanentFailure);
}

export function createOutboxRelay(container: Container, publisher = new SqsEventPublisher(container.sqs, container.config.sqs.eventsQueueUrl)): OutboxRelay {
  return new OutboxRelay(
    container.transactions,
    publisher,
    ExponentialBackoff.of(container.config.outbox.retryBackoff),
    container.clock,
    container.logger,
    container.metrics,
    container.config.outbox.batchSize,
  );
}

export function createPendingReferenceReprocessor(container: Container): ReprocessPendingReferencesUseCase {
  return new ReprocessPendingReferencesUseCase(
    container.transactions,
    container.settlement,
    container.events,
    container.ids,
    container.clock,
    container.logger,
    container.metrics,
    container.config.pendingReference.batchSize,
  );
}
