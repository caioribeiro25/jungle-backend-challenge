import { randomUUID } from 'node:crypto';
import {
  CreateQueueCommand,
  DeleteMessageBatchCommand,
  DeleteQueueCommand,
  GetQueueAttributesCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  type SQSClient,
} from '@aws-sdk/client-sqs';

/** Cria um par fila + DLQ exclusivo para um arquivo de teste. */
export async function createTestQueues(sqs: SQSClient, prefix = 'test') {
  const id = randomUUID().slice(0, 8);
  const dlq = await sqs.send(
    new CreateQueueCommand({ QueueName: `${prefix}-${id}-dlq.fifo`, Attributes: { FifoQueue: 'true' } }),
  );
  const main = await sqs.send(
    new CreateQueueCommand({
      QueueName: `${prefix}-${id}.fifo`,
      Attributes: { FifoQueue: 'true', VisibilityTimeout: '30' },
    }),
  );
  const events = await sqs.send(
    new CreateQueueCommand({ QueueName: `${prefix}-${id}-events.fifo`, Attributes: { FifoQueue: 'true' } }),
  );
  return {
    queueUrl: main.QueueUrl!,
    dlqUrl: dlq.QueueUrl!,
    eventsUrl: events.QueueUrl!,
    async destroy() {
      for (const url of [main.QueueUrl, dlq.QueueUrl, events.QueueUrl]) {
        await sqs.send(new DeleteQueueCommand({ QueueUrl: url })).catch(() => undefined);
      }
    },
  };
}

export function wagerMessage(data: Record<string, unknown>, messageId = `msg-${randomUUID()}`) {
  return {
    messageId,
    type: 'WagerTransactionRequested',
    occurredAt: new Date().toISOString(),
    data,
  };
}

export async function sendMessage(
  sqs: SQSClient,
  queueUrl: string,
  body: unknown,
  options: { groupId: string; deduplicationId?: string },
) {
  await sqs.send(
    new SendMessageCommand({
      QueueUrl: queueUrl,
      MessageBody: typeof body === 'string' ? body : JSON.stringify(body),
      MessageGroupId: options.groupId,
      MessageDeduplicationId: options.deduplicationId ?? randomUUID(),
    }),
  );
}

/** Mensagens visíveis + em processamento (invisíveis). */
export async function queueDepth(sqs: SQSClient, queueUrl: string): Promise<number> {
  const { Attributes } = await sqs.send(
    new GetQueueAttributesCommand({
      QueueUrl: queueUrl,
      AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible'],
    }),
  );
  return Number(Attributes?.ApproximateNumberOfMessages ?? 0) + Number(Attributes?.ApproximateNumberOfMessagesNotVisible ?? 0);
}

/** Consome (recebe e apaga) tudo o que estiver na fila. */
export async function drainMessages(sqs: SQSClient, queueUrl: string, waitSeconds = 1) {
  const all = [];
  for (;;) {
    const { Messages } = await sqs.send(
      new ReceiveMessageCommand({
        QueueUrl: queueUrl,
        MaxNumberOfMessages: 10,
        WaitTimeSeconds: waitSeconds,
        MessageAttributeNames: ['All'],
        VisibilityTimeout: 60,
      }),
    );
    if (!Messages?.length) return all;
    all.push(...Messages);
    // Apaga o que recebeu: numa fila FIFO, a próxima mensagem de um grupo só
    // é entregue depois que a anterior sai da fila.
    await sqs.send(
      new DeleteMessageBatchCommand({
        QueueUrl: queueUrl,
        Entries: Messages.map((m, i) => ({ Id: String(i), ReceiptHandle: m.ReceiptHandle })),
      }),
    );
  }
}

export async function waitFor(
  condition: () => Promise<boolean>,
  { timeoutMs = 20_000, intervalMs = 200, description = 'condition' } = {},
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out waiting for ${description}`);
}
