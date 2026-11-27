import { describe, expect, test } from 'bun:test';
import { canonicalHash, canonicalJson } from '../../../src/application/idempotency/canonical-hash';
import { wagerPayloadHash, type SubmitWagerTransactionCommand } from '../../../src/application/wagering/wager-transaction-command';
import { WagerTransactionKind } from '../../../src/domain/wagering/wager-transaction-kind';

const command: SubmitWagerTransactionCommand = {
  idempotencyKey: 'provider-a:transaction-123',
  providerId: 'provider-a',
  externalTransactionId: 'transaction-123',
  playerId: '0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1',
  walletId: '0192f291-27dd-7d3f-8071-5f8685deef37',
  roundId: 'round-987',
  gameId: 'fortune-chimp',
  kind: WagerTransactionKind.Bet,
  money: { amount: '25.00', currency: 'BRL' },
};

describe('canonicalJson', () => {
  test('ordena chaves recursivamente e remove espaços', () => {
    expect(canonicalJson({ b: 1 === 1, a: { d: 'x', c: null } })).toBe('{"a":{"c":null,"d":"x"},"b":true}');
  });

  test('a ordem das chaves na entrada não muda o resultado', () => {
    expect(canonicalHash({ a: 'x', b: 'y' })).toBe(canonicalHash({ b: 'y', a: 'x' }));
  });

  test('campo undefined é igual a campo ausente', () => {
    expect(canonicalJson({ a: 'x', b: undefined })).toBe(canonicalJson({ a: 'x' }));
  });

  test('arrays mantêm a ordem', () => {
    expect(canonicalJson(['b', 'a'])).toBe('["b","a"]');
  });

  test('recusa number (dinheiro chega como string)', () => {
    expect(() => canonicalJson({ amount: 25 })).toThrow(TypeError);
  });
});

describe('wagerPayloadHash', () => {
  test('é SHA-256 hex de 64 caracteres e determinístico', () => {
    expect(wagerPayloadHash(command)).toMatch(/^[0-9a-f]{64}$/);
    expect(wagerPayloadHash(command)).toBe(wagerPayloadHash({ ...command }));
  });

  test('a idempotency key NÃO entra no hash (é o header, não o conteúdo)', () => {
    expect(wagerPayloadHash({ ...command, idempotencyKey: 'outra' })).toBe(wagerPayloadHash(command));
  });

  test.each([
    ['valor', { money: { amount: '25.01', currency: 'BRL' } }],
    ['moeda', { money: { amount: '25.00', currency: 'USD' } }],
    ['kind', { kind: WagerTransactionKind.Win }],
    ['rodada', { roundId: 'round-988' }],
    ['referência', { referenceExternalTransactionId: 'bet-1' }],
  ])('payload divergente (%s) → hash diferente → conflito, não replay', (_label, change) => {
    expect(wagerPayloadHash({ ...command, ...change })).not.toBe(wagerPayloadHash(command));
  });
});
