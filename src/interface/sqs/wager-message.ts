import { InvalidRequestError } from '../../application/shared/input-guards';
import { parseSubmitTransaction } from '../../application/wagering/parse-command';
import type { SubmitWagerTransactionCommand } from '../../application/wagering/wager-transaction-command';

export const WAGER_MESSAGE_TYPE = 'WagerTransactionRequested';

export interface ParsedWagerMessage {
  /** Id do produtor (estável entre reenvios) — chave do inbox. */
  messageId: string;
  occurredAt: string;
  command: SubmitWagerTransactionCommand;
}

/**
 * Valida o envelope da seção 10 e converte `data` no MESMO comando da API HTTP
 * (mesmo parser, mesmo caso de uso). A idempotency key vem de `data.idempotencyKey`.
 */
export function parseWagerMessage(body: string | undefined): ParsedWagerMessage {
  let envelope: unknown;
  try {
    envelope = JSON.parse(body ?? '');
  } catch {
    throw new InvalidRequestError('message body is not valid JSON');
  }
  if (envelope === null || typeof envelope !== 'object') throw new InvalidRequestError('message must be an object');

  const { messageId, type, occurredAt, data } = envelope as Record<string, unknown>;
  if (typeof messageId !== 'string' || messageId.trim() === '' || messageId.length > 128) {
    throw new InvalidRequestError('messageId must be a non-empty string up to 128 chars');
  }
  if (type !== WAGER_MESSAGE_TYPE) throw new InvalidRequestError(`type must be ${WAGER_MESSAGE_TYPE}`);
  if (typeof occurredAt !== 'string' || Number.isNaN(Date.parse(occurredAt))) {
    throw new InvalidRequestError('occurredAt must be an ISO-8601 date');
  }
  const idempotencyKey = (data as Record<string, unknown> | null)?.idempotencyKey;
  return { messageId, occurredAt, command: parseSubmitTransaction(data, idempotencyKey) };
}
