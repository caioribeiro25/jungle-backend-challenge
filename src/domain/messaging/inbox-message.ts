import { DomainError } from '../shared/domain-error';

export interface ReceiveInboxProps {
  messageId: string;
  consumerName: string;
  payloadHash: string;
  receivedAt: Date;
}

export interface InboxMessageState extends ReceiveInboxProps {
  processedAt: Date | undefined;
}

export class InboxMessageAlreadyProcessedError extends DomainError {
  readonly code = 'INBOX_MESSAGE_ALREADY_PROCESSED';

  constructor(consumerName: string, messageId: string) {
    super(`Message ${messageId} was already processed by ${consumerName}`);
  }
}

const copy = (date: Date) => new Date(date.getTime());

/**
 * Registro de "esta mensagem já foi tratada por este consumidor".
 *
 * Gravado NA MESMA transação do efeito da mensagem. Chave (consumerName, messageId):
 * se a mesma mensagem for entregue de novo (at-least-once), o registro já existe
 * e o efeito não é repetido. Persistente — nunca cache em memória.
 */
export class InboxMessage {
  readonly messageId: string;
  readonly consumerName: string;
  readonly payloadHash: string;
  private readonly _receivedAt: Date;
  private _processedAt: Date | undefined;

  private constructor(state: InboxMessageState) {
    this.messageId = state.messageId;
    this.consumerName = state.consumerName;
    this.payloadHash = state.payloadHash;
    this._receivedAt = copy(state.receivedAt);
    this._processedAt = state.processedAt && copy(state.processedAt);
  }

  static receive(props: ReceiveInboxProps): InboxMessage {
    return new InboxMessage({ ...props, processedAt: undefined });
  }

  static rehydrate(state: InboxMessageState): InboxMessage {
    return new InboxMessage(state);
  }

  get receivedAt(): Date {
    return copy(this._receivedAt);
  }

  get processedAt(): Date | undefined {
    return this._processedAt && copy(this._processedAt);
  }

  isProcessed(): boolean {
    return this._processedAt !== undefined;
  }

  markProcessed(at: Date): void {
    if (this.isProcessed()) throw new InboxMessageAlreadyProcessedError(this.consumerName, this.messageId);
    this._processedAt = copy(at);
  }

  /** Mesmo messageId com conteúdo diferente: anomalia do produtor (logada, não reprocessada). */
  matchesPayload(payloadHash: string): boolean {
    return this.payloadHash === payloadHash;
  }
}
