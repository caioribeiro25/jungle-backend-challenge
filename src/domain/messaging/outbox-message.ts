import type { ExponentialBackoff } from '../shared/exponential-backoff';
import { DomainError } from '../shared/domain-error';
import type { IntegrationEvent, IntegrationEventEnvelope } from './integration-event';

export interface OutboxMessageState {
  id: string;
  aggregateId: string;
  eventType: string;
  payload: Readonly<IntegrationEventEnvelope<unknown>>;
  occurredAt: Date;
  attempts: number;
  nextAttemptAt: Date;
  publishedAt: Date | undefined;
  lastError: string | undefined;
}

export class OutboxMessageAlreadyPublishedError extends DomainError {
  readonly code = 'OUTBOX_MESSAGE_ALREADY_PUBLISHED';

  constructor(id: string) {
    super(`Outbox message ${id} was already published`);
  }
}

const MAX_ERROR_LENGTH = 500;
const copy = (date: Date) => new Date(date.getTime());

/**
 * Evento aguardando publicação. Gravado NA MESMA transação da mudança
 * financeira — se a transação não confirmar, o evento também não existe.
 *
 * Nunca desiste: um evento confirmado não pode ser perdido. As tentativas
 * seguem com backoff limitado por um teto, e a idade do evento mais antigo
 * pendente (outbox lag) vira métrica e alerta.
 */
export class OutboxMessage {
  readonly id: string;
  readonly aggregateId: string;
  readonly eventType: string;
  readonly payload: Readonly<IntegrationEventEnvelope<unknown>>;
  private readonly _occurredAt: Date;
  private _attempts: number;
  private _nextAttemptAt: Date;
  private _publishedAt: Date | undefined;
  private _lastError: string | undefined;

  private constructor(state: OutboxMessageState) {
    this.id = state.id;
    this.aggregateId = state.aggregateId;
    this.eventType = state.eventType;
    this.payload = state.payload;
    this._occurredAt = copy(state.occurredAt);
    this._attempts = state.attempts;
    this._nextAttemptAt = copy(state.nextAttemptAt);
    this._publishedAt = state.publishedAt && copy(state.publishedAt);
    this._lastError = state.lastError;
  }

  /** O id da mensagem é o eventId: publicar duas vezes gera o MESMO id, e o consumidor deduplica. */
  static enqueue(event: IntegrationEvent<unknown>): OutboxMessage {
    return new OutboxMessage({
      id: event.eventId,
      aggregateId: event.aggregateId,
      eventType: event.eventType,
      payload: event.toJSON(),
      occurredAt: event.occurredAt,
      attempts: 0,
      nextAttemptAt: event.occurredAt,
      publishedAt: undefined,
      lastError: undefined,
    });
  }

  static rehydrate(state: OutboxMessageState): OutboxMessage {
    return new OutboxMessage(state);
  }

  get occurredAt(): Date {
    return copy(this._occurredAt);
  }

  get attempts(): number {
    return this._attempts;
  }

  get nextAttemptAt(): Date {
    return copy(this._nextAttemptAt);
  }

  get publishedAt(): Date | undefined {
    return this._publishedAt && copy(this._publishedAt);
  }

  get lastError(): string | undefined {
    return this._lastError;
  }

  isPending(): boolean {
    return this._publishedAt === undefined;
  }

  isDue(now: Date): boolean {
    return this.isPending() && this._nextAttemptAt.getTime() <= now.getTime();
  }

  markPublished(at: Date): void {
    if (!this.isPending()) throw new OutboxMessageAlreadyPublishedError(this.id);
    this._publishedAt = copy(at);
    this._lastError = undefined;
  }

  /** Falhou ao publicar: conta a tentativa e agenda a próxima com backoff. */
  scheduleRetry(now: Date, backoff: ExponentialBackoff, error?: string): void {
    if (!this.isPending()) throw new OutboxMessageAlreadyPublishedError(this.id);
    this._attempts += 1;
    this._nextAttemptAt = backoff.nextAttemptAt(now, this._attempts);
    this._lastError = error?.slice(0, MAX_ERROR_LENGTH);
  }
}
