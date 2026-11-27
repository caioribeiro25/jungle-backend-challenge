import type { ExponentialBackoff } from '../../domain/shared/exponential-backoff';
import type { EventPublisher } from '../ports/event-publisher';
import type { Logger, WageringMetrics } from '../ports/observability';
import type { Clock } from '../ports/system';
import type { TransactionManager } from '../ports/unit-of-work';

/**
 * Lê eventos pendentes da outbox e publica no broker.
 *
 * Funciona com VÁRIOS publicadores ao mesmo tempo (várias instâncias):
 * - `claimDue` reserva por agregado (advisory lock, no espírito do SKIP LOCKED):
 *   cada publicador pega agregados diferentes; ninguém espera nem publica o
 *   que o outro reservou;
 * - publica e marca como publicado DENTRO da mesma transação do lock.
 *   Se morrer depois de publicar e antes do COMMIT, o lock some, o evento
 *   continua pendente e outro publicador o envia de novo → duplicata, que é
 *   segura (mesmo eventId; dedup do FIFO e do consumidor). Nunca há perda;
 * - falha ao publicar: agenda nova tentativa com backoff (nunca descarta);
 * - ordem por agregado: um evento só sai depois dos mais antigos do mesmo
 *   agregado; dentro do lote, se um falha, os seguintes daquele agregado esperam.
 */
export class OutboxRelay {
  constructor(
    private readonly transactions: TransactionManager,
    private readonly publisher: EventPublisher,
    private readonly backoff: ExponentialBackoff,
    private readonly clock: Clock,
    private readonly logger: Logger,
    private readonly metrics: WageringMetrics,
    private readonly batchSize: number,
  ) {}

  /** Processa um lote. Devolve quantos eventos foram reservados (para o worker decidir se dorme). */
  async relayBatch(): Promise<number> {
    const claimed = await this.transactions.run(async (uow) => {
      const due = await uow.outbox.claimDue(this.clock.now(), this.batchSize);
      const blockedAggregates = new Set<string>();

      for (const message of due) {
        if (blockedAggregates.has(message.aggregateId)) continue; // preserva a ordem do agregado

        try {
          await this.publisher.publish(message);
          message.markPublished(this.clock.now());
          this.metrics.recordOutboxPublish('published');
        } catch (error) {
          blockedAggregates.add(message.aggregateId);
          message.scheduleRetry(this.clock.now(), this.backoff, String(error));
          this.metrics.recordOutboxPublish('failed');
          this.metrics.recordRetry('outbox_publish', 'publish_failed');
          this.logger.warn('outbox publish failed, will retry', {
            eventId: message.id,
            eventType: message.eventType,
            aggregateId: message.aggregateId,
            attempts: message.attempts,
            err: String(error),
          });
        }
        await uow.outbox.save(message);
      }
      return due.length;
    });

    await this.refreshBacklogMetric();
    return claimed;
  }

  private async refreshBacklogMetric(): Promise<void> {
    const backlog = await this.transactions.run((uow) => uow.outbox.backlog(this.clock.now()));
    this.metrics.setOutboxBacklog(backlog.pending, backlog.oldestAgeSeconds);
  }
}
