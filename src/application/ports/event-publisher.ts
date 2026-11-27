import type { OutboxMessage } from '../../domain/messaging/outbox-message';

/**
 * Publica um evento no broker. Deve ser idempotente do ponto de vista do
 * consumidor: a mesma mensagem sai sempre com o mesmo id (eventId).
 */
export interface EventPublisher {
  publish(message: OutboxMessage): Promise<void>;
}
