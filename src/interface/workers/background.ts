import type { Container } from '../../composition';
import { WagerTransactionConsumer } from '../sqs/wager-transaction-consumer';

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
  });
}
