import pino from 'pino';
import type { LogFields, Logger } from '../../application/ports/observability';

/**
 * Logger JSON estruturado (pino). Uma linha JSON por evento, com os campos
 * de correlação (correlationId, messageId, transactionId, walletId, providerId).
 *
 * `redact` é uma segunda barreira: mesmo que alguém logue um objeto com
 * dinheiro por engano, esses caminhos saem como "[REDACTED]".
 */
export function createPinoLogger(
  level: string,
  base: LogFields = {},
  destination: pino.DestinationStream = pino.destination(1),
): Logger {
  const instance = pino({
    level,
    base: { service: 'wagering-processor', pid: process.pid, ...base },
    timestamp: pino.stdTimeFunctions.isoTime,
    messageKey: 'message',
    formatters: { level: (label) => ({ level: label }) },
    redact: {
      paths: [
        'money', '*.money', 'amount', '*.amount', 'balance', '*.balance',
        'balanceBefore', 'balanceAfter', 'payload', '*.payload', 'body', 'authorization', '*.authorization',
      ],
      censor: '[REDACTED]',
    },
  }, destination);
  return wrap(instance);
}

function wrap(instance: pino.Logger): Logger {
  return {
    debug: (message, fields) => instance.debug(fields ?? {}, message),
    info: (message, fields) => instance.info(fields ?? {}, message),
    warn: (message, fields) => instance.warn(fields ?? {}, message),
    error: (message, fields) => instance.error(fields ?? {}, message),
    child: (fields) => wrap(instance.child(fields)),
  };
}
