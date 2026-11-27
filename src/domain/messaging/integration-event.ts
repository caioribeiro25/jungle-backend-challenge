export interface IntegrationEventProps<T> {
  eventId: string;
  aggregateId: string;
  correlationId: string;
  causationId?: string;
  occurredAt: Date;
  data: T;
}

/** O que todo evento precisa saber sobre "quem causou" e "quando". */
export interface EventContext {
  eventId: string;
  correlationId: string;
  causationId?: string;
  occurredAt: Date;
}

/** Forma serializada gravada na outbox e publicada no broker. */
export interface IntegrationEventEnvelope<T> {
  eventId: string;
  eventType: string;
  aggregateId: string;
  correlationId: string;
  causationId?: string;
  /** ISO-8601 */
  occurredAt: string;
  version: number;
  data: T;
}

/**
 * Envelope de evento de integração.
 *
 * `eventType` e `version` são declarados NA SUBCLASSE (no tipo), nunca
 * passados como string solta por quem cria o evento: assim é impossível
 * publicar "WalletBalanceChange" (com erro de digitação) ou esquecer a versão.
 *
 * `data` contém só JSON estável (MoneyProps com string decimal, datas ISO),
 * nunca instâncias de domínio — o payload precisa ser versionável.
 */
export abstract class IntegrationEvent<T> {
  abstract readonly eventType: string;
  abstract readonly version: number;

  readonly eventId: string;
  readonly aggregateId: string;
  readonly correlationId: string;
  readonly causationId?: string;
  readonly data: Readonly<T>;
  private readonly _occurredAt: Date;

  protected constructor(props: IntegrationEventProps<T>) {
    this.eventId = props.eventId;
    this.aggregateId = props.aggregateId;
    this.correlationId = props.correlationId;
    if (props.causationId !== undefined) this.causationId = props.causationId;
    this._occurredAt = new Date(props.occurredAt.getTime());
    this.data = deepFreeze(props.data);
  }

  get occurredAt(): Date {
    return new Date(this._occurredAt.getTime());
  }

  toJSON(): IntegrationEventEnvelope<T> {
    return {
      eventId: this.eventId,
      eventType: this.eventType,
      aggregateId: this.aggregateId,
      correlationId: this.correlationId,
      ...(this.causationId !== undefined ? { causationId: this.causationId } : {}),
      occurredAt: this._occurredAt.toISOString(),
      version: this.version,
      data: this.data as T,
    };
  }
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested);
  }
  return value;
}
