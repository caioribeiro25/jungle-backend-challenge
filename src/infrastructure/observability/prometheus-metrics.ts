import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';
import type { Channel, WageringMetrics } from '../../application/ports/observability';

/**
 * Métricas no formato Prometheus, expostas em GET /metrics.
 * Cobre o mínimo do enunciado: transações por status, duplicatas, retries,
 * DLQ, conflitos de lock, outbox lag e latência de processamento.
 */
export class PrometheusMetrics implements WageringMetrics {
  readonly registry = new Registry();

  private readonly transactions = new Counter({
    name: 'wagering_transactions_total',
    help: 'Transações decididas, por canal, kind e status',
    labelNames: ['channel', 'kind', 'status'] as const,
    registers: [this.registry],
  });

  private readonly duration = new Histogram({
    name: 'wagering_processing_duration_seconds',
    help: 'Latência do processamento de uma transação (inclui espera pelo lock)',
    labelNames: ['channel', 'status'] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [this.registry],
  });

  private readonly replays = new Counter({
    name: 'wagering_idempotent_replays_total',
    help: 'Requisições repetidas respondidas com o resultado original',
    labelNames: ['channel'] as const,
    registers: [this.registry],
  });

  private readonly conflicts = new Counter({
    name: 'wagering_idempotency_conflicts_total',
    help: 'Mesma idempotency key com payload diferente',
    labelNames: ['channel'] as const,
    registers: [this.registry],
  });

  private readonly duplicates = new Counter({
    name: 'wagering_duplicate_messages_total',
    help: 'Mensagens SQS repetidas descartadas pelo inbox',
    registers: [this.registry],
  });

  private readonly retries = new Counter({
    name: 'wagering_retries_total',
    help: 'Novas tentativas, por operação e motivo',
    labelNames: ['operation', 'reason'] as const,
    registers: [this.registry],
  });

  private readonly lockConflicts = new Counter({
    name: 'wagering_lock_conflicts_total',
    help: 'Timeouts de lock, conflitos de escrita concorrente e deadlocks',
    labelNames: ['kind'] as const,
    registers: [this.registry],
  });

  private readonly deadLetters = new Counter({
    name: 'wagering_dlq_messages_total',
    help: 'Mensagens enviadas para a DLQ, por motivo',
    labelNames: ['reason'] as const,
    registers: [this.registry],
  });

  private readonly reconciliations = new Counter({
    name: 'wagering_reconciliations_total',
    help: 'Reconciliações executadas, por resultado',
    labelNames: ['result'] as const,
    registers: [this.registry],
  });

  private readonly outboxPublishes = new Counter({
    name: 'wagering_outbox_publish_total',
    help: 'Tentativas de publicação da outbox, por resultado',
    labelNames: ['result'] as const,
    registers: [this.registry],
  });

  private readonly outboxPending = new Gauge({
    name: 'wagering_outbox_pending_messages',
    help: 'Eventos ainda não publicados',
    registers: [this.registry],
  });

  private readonly outboxLag = new Gauge({
    name: 'wagering_outbox_lag_seconds',
    help: 'Idade do evento pendente mais antigo (outbox lag)',
    registers: [this.registry],
  });

  constructor() {
    collectDefaultMetrics({ register: this.registry });
  }

  recordTransaction(channel: Channel, kind: string, status: string, durationSeconds: number): void {
    this.transactions.inc({ channel, kind, status });
    this.duration.observe({ channel, status }, durationSeconds);
  }

  recordIdempotentReplay(channel: Channel): void {
    this.replays.inc({ channel });
  }

  recordIdempotencyConflict(channel: Channel): void {
    this.conflicts.inc({ channel });
  }

  recordDuplicateMessage(): void {
    this.duplicates.inc();
  }

  recordRetry(operation: string, reason: string): void {
    this.retries.inc({ operation, reason });
  }

  recordLockConflict(kind: 'lock_timeout' | 'write_conflict' | 'deadlock'): void {
    this.lockConflicts.inc({ kind });
  }

  recordDeadLetter(reason: string): void {
    this.deadLetters.inc({ reason });
  }

  recordReconciliation(consistent: boolean): void {
    this.reconciliations.inc({ result: consistent ? 'consistent' : 'divergent' });
  }

  recordOutboxPublish(result: 'published' | 'failed'): void {
    this.outboxPublishes.inc({ result });
  }

  setOutboxBacklog(pending: number, oldestAgeSeconds: number): void {
    this.outboxPending.set(pending);
    this.outboxLag.set(oldestAgeSeconds);
  }
}
