import { describe, expect, test } from 'bun:test';
import { ExponentialBackoff } from '../../../../src/domain/shared/exponential-backoff';

const policy = ExponentialBackoff.of({ baseDelayMs: 1_000, maxDelayMs: 10_000, maxAttempts: 5 });

describe('ExponentialBackoff', () => {
  test('dobra a espera a cada tentativa: 1s, 2s, 4s, 8s', () => {
    expect([1, 2, 3, 4].map((n) => policy.delayFor(n))).toEqual([1_000, 2_000, 4_000, 8_000]);
  });

  test('respeita o teto', () => {
    expect(policy.delayFor(5)).toBe(10_000);
    expect(policy.delayFor(1_000)).toBe(10_000); // sem Infinity nem overflow
  });

  test('nextAttemptAt soma a espera ao instante atual', () => {
    const now = new Date('2026-11-27T10:00:00.000Z');
    expect(policy.nextAttemptAt(now, 3).toISOString()).toBe('2026-11-27T10:00:04.000Z');
  });

  test('isExhausted depois de maxAttempts tentativas', () => {
    expect(policy.isExhausted(4)).toBe(false);
    expect(policy.isExhausted(5)).toBe(true);
  });

  test.each([
    { baseDelayMs: 0, maxDelayMs: 10, maxAttempts: 1 },
    { baseDelayMs: 10, maxDelayMs: 5, maxAttempts: 1 },
    { baseDelayMs: 10, maxDelayMs: 10, maxAttempts: 0 },
    { baseDelayMs: 1.5, maxDelayMs: 10, maxAttempts: 1 },
  ])('configuração inválida é rejeitada: %p', (props) => {
    expect(() => ExponentialBackoff.of(props)).toThrow(RangeError);
  });
});
