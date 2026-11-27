import type { MoneyProps } from '../../domain/shared/money';
import { SUBMITTABLE_KINDS, type WagerTransactionKind } from '../../domain/wagering/wager-transaction-kind';
import { InvalidRequestError } from '../shared/input-guards';
import type { CreateWalletCommand } from '../wallets/create-wallet.use-case';
import type { SubmitWagerTransactionCommand } from './wager-transaction-command';

/**
 * Validação de FORMATO das entradas externas (JSON desconhecido → comando
 * tipado). Compartilhada pela API HTTP e pelo consumidor SQS — os dois canais
 * aceitam exatamente o mesmo contrato e produzem o mesmo comando.
 *
 * Regras de negócio (saldo, referência…) NÃO ficam aqui: ficam no domínio.
 */

type Json = Record<string, unknown>;

function asObject(value: unknown, field: string): Json {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new InvalidRequestError(`${field} must be an object`);
  }
  return value as Json;
}

function requiredString(obj: Json, field: string, maxLength = 255): string {
  const value = obj[field];
  if (typeof value !== 'string' || value.trim() === '' || value.length > maxLength) {
    throw new InvalidRequestError(`${field} must be a non-empty string up to ${maxLength} chars`);
  }
  return value;
}

function optionalString(obj: Json, field: string, maxLength = 255): string | undefined {
  return obj[field] === undefined || obj[field] === null ? undefined : requiredString(obj, field, maxLength);
}

function money(obj: Json, field: string): MoneyProps {
  const raw = asObject(obj[field], field);
  // Formato exato (casas decimais, sinal…) é validado por Money.from no caso de uso.
  if (typeof raw.amount !== 'string') throw new InvalidRequestError(`${field}.amount must be a decimal string`);
  if (typeof raw.currency !== 'string') throw new InvalidRequestError(`${field}.currency must be a string`);
  return { amount: raw.amount, currency: raw.currency };
}

export function parseIdempotencyKey(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > 255) {
    throw new InvalidRequestError('Idempotency-Key is required (non-empty, up to 255 chars)');
  }
  return value;
}

export function parseSubmitTransaction(body: unknown, idempotencyKey: unknown): SubmitWagerTransactionCommand {
  const key = parseIdempotencyKey(idempotencyKey);
  const obj = asObject(body, 'body');

  const kind = obj.kind;
  if (typeof kind !== 'string' || !SUBMITTABLE_KINDS.includes(kind as WagerTransactionKind)) {
    throw new InvalidRequestError(`kind must be one of ${SUBMITTABLE_KINDS.join(', ')}`);
  }

  const reference = optionalString(obj, 'referenceExternalTransactionId', 128);
  return {
    idempotencyKey: key,
    providerId: requiredString(obj, 'providerId', 64),
    externalTransactionId: requiredString(obj, 'externalTransactionId', 128),
    playerId: requiredString(obj, 'playerId', 36),
    walletId: requiredString(obj, 'walletId', 36),
    roundId: requiredString(obj, 'roundId', 128),
    gameId: requiredString(obj, 'gameId', 128),
    kind: kind as WagerTransactionKind,
    money: money(obj, 'money'),
    ...(reference !== undefined ? { referenceExternalTransactionId: reference } : {}),
  };
}

export function parseCreateWallet(body: unknown): CreateWalletCommand {
  const obj = asObject(body, 'body');
  return {
    playerId: requiredString(obj, 'playerId', 36),
    initialBalance: money(obj, 'initialBalance'),
  };
}
