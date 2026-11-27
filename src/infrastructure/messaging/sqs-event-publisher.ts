import { SendMessageCommand, type SQSClient } from '@aws-sdk/client-sqs';
import type { EventPublisher } from '../../application/ports/event-publisher';
import type { OutboxMessage } from '../../domain/messaging/outbox-message';

/**
 * Publica eventos numa fila SQS FIFO:
 * - MessageGroupId = aggregateId → ordem por agregado (ex.: saldos de uma wallet);
 * - MessageDeduplicationId = eventId → republicações em até 5 min são
 *   descartadas pelo próprio SQS (otimização; o consumidor ainda deve deduplicar).
 */
export class SqsEventPublisher implements EventPublisher {
  constructor(
    private readonly sqs: SQSClient,
    private readonly queueUrl: string,
    private readonly timeoutMs = 5_000,
  ) {}

  async publish(message: OutboxMessage): Promise<void> {
    await this.sqs.send(
      new SendMessageCommand({
        QueueUrl: this.queueUrl,
        MessageBody: JSON.stringify(message.payload),
        MessageGroupId: message.aggregateId,
        MessageDeduplicationId: message.id,
        MessageAttributes: {
          eventType: { DataType: 'String', StringValue: message.eventType },
          eventId: { DataType: 'String', StringValue: message.id },
        },
      }),
      // Publicação acontece com linhas travadas: não pode pendurar indefinidamente.
      { abortSignal: AbortSignal.timeout(this.timeoutMs) },
    );
  }
}
