import { ConcurrencyConflictError } from '../errors';

/**
 * Repete a operação quando outra transação concorrente gravou primeiro uma
 * linha única (ex.: mesma idempotency key em wallets diferentes, ou duas
 * criações da mesma wallet). Na nova tentativa, a operação enxerga o que a
 * outra gravou e responde corretamente (replay, conflito, "já existe").
 *
 * Limitado: se o conflito persistir, propaga — nunca entra em loop infinito.
 */
export async function retryOnConcurrencyConflict<T>(
  operation: () => Promise<T>,
  options: { maxAttempts?: number; onRetry?: (error: ConcurrencyConflictError) => void } = {},
): Promise<T> {
  const maxAttempts = options.maxAttempts ?? 3;
  for (let attempt = 1; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (!(error instanceof ConcurrencyConflictError) || attempt >= maxAttempts) throw error;
      options.onRetry?.(error);
    }
  }
}
