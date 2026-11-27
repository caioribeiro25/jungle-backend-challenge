import { describe, expect, test } from 'bun:test';
import { Writable } from 'node:stream';
import { createPinoLogger } from '../../../src/infrastructure/observability/pino-logger';

function capture() {
  const lines: Record<string, unknown>[] = [];
  const stream = new Writable({
    write(chunk, _encoding, done) {
      for (const line of String(chunk).split('\n').filter(Boolean)) lines.push(JSON.parse(line));
      done();
    },
  });
  return { lines, stream };
}

describe('logger estruturado', () => {
  test('uma linha JSON por evento, com nível, mensagem e campos de correlação', () => {
    const { lines, stream } = capture();
    const logger = createPinoLogger('info', {}, stream).child({ correlationId: 'corr-1', walletId: 'w-1' });

    logger.info('message processed', { messageId: 'msg-1', transactionId: 'tx-1', providerId: 'provider-a' });

    expect(lines[0]).toMatchObject({
      level: 'info',
      message: 'message processed',
      service: 'wagering-processor',
      correlationId: 'corr-1',
      walletId: 'w-1',
      messageId: 'msg-1',
      transactionId: 'tx-1',
      providerId: 'provider-a',
    });
    expect(typeof lines[0]!.time).toBe('string');
  });

  test('valores financeiros e payloads nunca saem no log, mesmo se logados por engano', () => {
    const { lines, stream } = capture();
    const logger = createPinoLogger('info', {}, stream);

    logger.info('oops', {
      money: { amount: '25.00', currency: 'BRL' },
      balance: { amount: '975.00', currency: 'BRL' },
      payload: { data: { money: { amount: '25.00' } } },
      body: { anything: 'secret' },
      nested: { amount: '1.00' },
    });

    const serialized = JSON.stringify(lines[0]);
    expect(serialized).not.toContain('25.00');
    expect(serialized).not.toContain('975.00');
    expect(serialized).not.toContain('secret');
    expect(serialized).not.toContain('"1.00"');
    expect(lines[0]).toMatchObject({ money: '[REDACTED]', balance: '[REDACTED]', payload: '[REDACTED]', body: '[REDACTED]' });
  });

  test('respeita o nível configurado', () => {
    const { lines, stream } = capture();
    createPinoLogger('warn', {}, stream).info('não deve aparecer');
    expect(lines).toHaveLength(0);
  });
});
