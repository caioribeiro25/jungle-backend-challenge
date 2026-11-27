/**
 * Portas de observabilidade. A aplicação registra fatos ("houve um replay",
 * "uma mensagem foi para a DLQ") sem saber se o destino é Prometheus, pino ou nada.
 */

/**
 * Campos estruturados de log. Só identificadores e códigos — nunca valores
 * financeiros nem payloads completos (seção 12).
 */
export type LogFields = Record<string, unknown>;

export interface Logger {
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
  child(fields: LogFields): Logger;
}

export type Channel = 'http' | 'sqs' | 'worker';

export interface WageringMetrics {
  /** Transação decidida (PROCESSED, REJECTED, PENDING_REFERENCE) e quanto levou. */
  recordTransaction(channel: Channel, kind: string, status: string, durationSeconds: number): void;
  recordIdempotentReplay(channel: Channel): void;
  recordIdempotencyConflict(channel: Channel): void;
  /** Mensagem do SQS repetida e descartada pelo inbox. */
  recordDuplicateMessage(): void;
  recordRetry(operation: string, reason: string): void;
  /** Disputa de lock: timeout esperando a wallet ou conflito de escrita concorrente. */
  recordLockConflict(kind: 'lock_timeout' | 'write_conflict' | 'deadlock'): void;
  recordDeadLetter(reason: string): void;
  recordReconciliation(consistent: boolean): void;
  recordOutboxPublish(result: 'published' | 'failed'): void;
  /** Tamanho e idade da fila de eventos pendentes (outbox lag). */
  setOutboxBacklog(pending: number, oldestAgeSeconds: number): void;
}

export const LOGGER = Symbol('Logger');
export const METRICS = Symbol('WageringMetrics');

/** Implementações vazias, para testes e para componentes que não precisam observar. */
export const noopLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => noopLogger,
};

export const noopMetrics: WageringMetrics = {
  recordTransaction: () => undefined,
  recordIdempotentReplay: () => undefined,
  recordIdempotencyConflict: () => undefined,
  recordDuplicateMessage: () => undefined,
  recordRetry: () => undefined,
  recordLockConflict: () => undefined,
  recordDeadLetter: () => undefined,
  recordReconciliation: () => undefined,
  recordOutboxPublish: () => undefined,
  setOutboxBacklog: () => undefined,
};
