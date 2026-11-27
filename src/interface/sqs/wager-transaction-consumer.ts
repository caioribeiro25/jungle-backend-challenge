import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  type Message,
  ReceiveMessageCommand,
  SendMessageCommand,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import type { Logger, WageringMetrics } from '../../application/ports/observability';
import type { RecordPermanentFailureUseCase } from '../../application/wagering/record-permanent-failure.use-case';
import type { SubmitWagerTransactionUseCase } from '../../application/wagering/submit-wager-transaction.use-case';
import { ExponentialBackoff, type ExponentialBackoffProps } from '../../domain/shared/exponential-backoff';
import { classifyFailure } from './failure-classification';
import { type ParsedWagerMessage, parseWagerMessage } from './wager-message';

export interface ConsumerOptions {
  queueUrl: string;
  dlqUrl: string;
  consumerName: string;
  waitTimeSeconds: number;
  maxMessages: number;
  /** Entregas antes de desistir de um erro transitório e mandar para a DLQ. */
  maxReceiveCount: number;
  retryBackoff: ExponentialBackoffProps;
  /** Sobrescreve o VisibilityTimeout da fila (útil em teste). */
  visibilityTimeoutSeconds?: number;
  shutdownTimeoutMs: number;
}

const MAX_VISIBILITY_SECONDS = 12 * 60 * 60;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Consumidor da fila wager-transactions.fifo.
 *
 * Garantias:
 * - usa o MESMO caso de uso da API HTTP, com inbox persistente por (consumerName, messageId);
 * - ack (DeleteMessage) só DEPOIS do commit; se morrer entre o commit e o ack,
 *   a mensagem volta e o inbox impede o efeito duplicado;
 * - negócio → ack; transitório → sem ack, volta com backoff; permanente → DLQ;
 * - limite de entregas antes da DLQ; esgotado por erro de infraestrutura, a
 *   transação é gravada como FAILED (auditável) antes de ir para a DLQ;
 * - SIGTERM: para de buscar, termina o que está em andamento e devolve (visibilidade 0)
 *   o que foi recebido mas não começou.
 *
 * Paralelismo: mensagens de MessageGroupIds diferentes (wallets diferentes)
 * em paralelo; do mesmo grupo, em sequência — preserva a ordem do FIFO.
 * A ordem é otimização: a correção continua garantida pelo banco.
 */
export class WagerTransactionConsumer {
  private running = false;
  private loopDone: Promise<void> | undefined;
  private poll: AbortController | undefined;
  private readonly backoff: ExponentialBackoff;

  constructor(
    private readonly sqs: SQSClient,
    private readonly submit: SubmitWagerTransactionUseCase,
    private readonly logger: Logger,
    private readonly metrics: WageringMetrics,
    private readonly options: ConsumerOptions,
    /** Grava FAILED quando as tentativas se esgotam (opcional: sem ele, só DLQ). */
    private readonly failures?: RecordPermanentFailureUseCase,
  ) {
    this.backoff = ExponentialBackoff.of(options.retryBackoff);
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.loopDone = this.loop();
    this.logger.info('sqs consumer started', { queueUrl: this.options.queueUrl, consumer: this.options.consumerName });
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.poll?.abort();
    const timeout = sleep(this.options.shutdownTimeoutMs).then(() => 'timeout' as const);
    const outcome = await Promise.race([this.loopDone?.then(() => 'done' as const), timeout]);
    this.logger.info('sqs consumer stopped', { outcome });
  }

  private async loop(): Promise<void> {
    let pollFailures = 0;
    while (this.running) {
      try {
        this.poll = new AbortController();
        const response = await this.sqs.send(
          new ReceiveMessageCommand({
            QueueUrl: this.options.queueUrl,
            MaxNumberOfMessages: this.options.maxMessages,
            WaitTimeSeconds: this.options.waitTimeSeconds,
            MessageSystemAttributeNames: ['ApproximateReceiveCount', 'MessageGroupId'],
            ...(this.options.visibilityTimeoutSeconds !== undefined
              ? { VisibilityTimeout: this.options.visibilityTimeoutSeconds }
              : {}),
          }),
          { abortSignal: this.poll.signal },
        );
        pollFailures = 0;
        if (response.Messages?.length) await this.processBatch(response.Messages);
      } catch (error) {
        if (!this.running) break; // abort do shutdown
        pollFailures += 1;
        this.logger.warn('sqs receive failed', { err: String(error), pollFailures });
        await sleep(this.backoff.delayFor(pollFailures));
      }
    }
  }

  private async processBatch(messages: Message[]): Promise<void> {
    const groups = new Map<string, Message[]>();
    for (const message of messages) {
      const group = message.Attributes?.MessageGroupId ?? message.MessageId ?? '';
      groups.set(group, [...(groups.get(group) ?? []), message]);
    }

    await Promise.all(
      [...groups.values()].map(async (group) => {
        for (const message of group) {
          if (this.running) await this.handle(message);
          else await this.release(message); // shutdown: devolve o que não começou
        }
      }),
    );
  }

  private async handle(message: Message): Promise<void> {
    const receiveCount = Number(message.Attributes?.ApproximateReceiveCount ?? '1');
    let parsed: ParsedWagerMessage;
    try {
      parsed = parseWagerMessage(message.Body);
    } catch (error) {
      await this.deadLetter(message, 'INVALID_MESSAGE', this.logger, error);
      return;
    }

    const { command } = parsed;
    const log = this.logger.child({
      messageId: parsed.messageId,
      sqsMessageId: message.MessageId,
      correlationId: parsed.messageId,
      walletId: command.walletId,
      providerId: command.providerId,
      externalTransactionId: command.externalTransactionId,
    });

    const startedAt = performance.now();
    try {
      const result = await this.submit.execute(
        command,
        { correlationId: parsed.messageId, causationId: parsed.messageId },
        { inbox: { consumerName: this.options.consumerName, messageId: parsed.messageId } },
      );
      if (result.idempotentReplay) this.metrics.recordIdempotentReplay('sqs');
      else this.metrics.recordTransaction('sqs', command.kind, result.status, (performance.now() - startedAt) / 1000);
      log.info('message processed', {
        transactionId: result.transactionId,
        status: result.status,
        failureCode: result.failureCode,
        idempotentReplay: result.idempotentReplay,
      });
    } catch (error) {
      await this.handleFailure(message, error, receiveCount, log, parsed);
      return;
    }

    // Só chega aqui DEPOIS do COMMIT.
    await this.ack(message, log);
  }

  private async handleFailure(
    message: Message,
    error: unknown,
    receiveCount: number,
    log: Logger,
    parsed: ParsedWagerMessage,
  ): Promise<void> {
    const failure = classifyFailure(error);

    if (failure.kind === 'permanent') {
      await this.deadLetter(message, failure.reason, log, error);
      return;
    }
    if (receiveCount >= this.options.maxReceiveCount) {
      await this.recordPermanentFailure(parsed, log);
      await this.deadLetter(message, 'RETRIES_EXHAUSTED', log, error);
      return;
    }

    // Transitório: não faz ack; a mensagem volta depois de `delay` (backoff por entrega).
    const delaySeconds = Math.min(Math.ceil(this.backoff.delayFor(receiveCount) / 1000), MAX_VISIBILITY_SECONDS);
    this.metrics.recordRetry('sqs_message', failure.reason);
    log.warn('message processing failed, will retry', { reason: failure.reason, receiveCount, delaySeconds, err: String(error) });
    await this.changeVisibility(message, delaySeconds, log);
  }

  /**
   * Melhor esforço: grava a transação como FAILED (auditável e definitiva para
   * a idempotency key). Se não der (ex.: banco fora do ar), a DLQ segue sendo
   * o registro — o erro só é logado.
   */
  private async recordPermanentFailure(parsed: ParsedWagerMessage, log: Logger): Promise<void> {
    if (!this.failures) return;
    try {
      const result = await this.failures.execute(parsed.command, {
        correlationId: parsed.messageId,
        causationId: parsed.messageId,
      });
      if (result) log.warn('transaction recorded as FAILED', { transactionId: result.transactionId, status: result.status });
    } catch (error) {
      log.error('could not record FAILED transaction; DLQ is the record', { err: String(error) });
    }
  }

  private async ack(message: Message, log: Logger): Promise<void> {
    try {
      await this.sqs.send(new DeleteMessageCommand({ QueueUrl: this.options.queueUrl, ReceiptHandle: message.ReceiptHandle }));
    } catch (error) {
      // O efeito JÁ está confirmado. A mensagem vai voltar e o inbox vai reconhecê-la.
      log.warn('ack failed after commit; redelivery will be deduplicated by the inbox', { err: String(error) });
    }
  }

  /**
   * Envia para a DLQ e só então remove da fila principal. Se morrer entre os
   * dois passos, a mensagem aparece duplicada na DLQ — preferível a perdê-la.
   */
  private async deadLetter(message: Message, reason: string, log: Logger, error: unknown): Promise<void> {
    try {
      await this.sqs.send(
        new SendMessageCommand({
          QueueUrl: this.options.dlqUrl,
          MessageBody: message.Body ?? '',
          MessageGroupId: message.Attributes?.MessageGroupId ?? 'dead-letter',
          MessageDeduplicationId: message.MessageId,
          MessageAttributes: {
            'failure-reason': { DataType: 'String', StringValue: reason },
            'original-message-id': { DataType: 'String', StringValue: message.MessageId ?? 'unknown' },
          },
        }),
      );
      await this.sqs.send(new DeleteMessageCommand({ QueueUrl: this.options.queueUrl, ReceiptHandle: message.ReceiptHandle }));
      this.metrics.recordDeadLetter(reason);
      log.warn('message sent to DLQ', { reason, err: String(error) });
    } catch (dlqError) {
      // Não conseguiu nem mandar para a DLQ: deixa voltar para a fila; o redrive nativo do SQS é a última rede.
      log.error('failed to dead-letter message', { reason, err: String(dlqError) });
    }
  }

  private async release(message: Message): Promise<void> {
    await this.changeVisibility(message, 0, this.logger);
  }

  private async changeVisibility(message: Message, seconds: number, log: Logger): Promise<void> {
    try {
      await this.sqs.send(
        new ChangeMessageVisibilityCommand({
          QueueUrl: this.options.queueUrl,
          ReceiptHandle: message.ReceiptHandle,
          VisibilityTimeout: seconds,
        }),
      );
    } catch (error) {
      // Se falhar, a mensagem volta sozinha quando o visibility timeout atual expirar.
      log.warn('change visibility failed', { err: String(error) });
    }
  }
}
