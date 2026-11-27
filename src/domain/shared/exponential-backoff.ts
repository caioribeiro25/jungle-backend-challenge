export interface ExponentialBackoffProps {
  /** Espera antes da 1ª nova tentativa. */
  baseDelayMs: number;
  /** Teto da espera, para o crescimento exponencial não explodir. */
  maxDelayMs: number;
  /** Quantidade máxima de tentativas antes de desistir. */
  maxAttempts: number;
}

/**
 * Política de backoff exponencial: base, 2×base, 4×base… limitado a maxDelayMs.
 * Value Object compartilhado pelo reprocessamento de PENDING_REFERENCE e pela outbox.
 *
 * Determinístico de propósito (sem jitter aleatório): testável e previsível.
 * Com publishers concorrentes usando SKIP LOCKED não há "manada" disputando
 * a mesma linha, então jitter traria pouco ganho aqui.
 */
export class ExponentialBackoff {
  private constructor(
    public readonly baseDelayMs: number,
    public readonly maxDelayMs: number,
    public readonly maxAttempts: number,
  ) {
    Object.freeze(this);
  }

  static of(props: ExponentialBackoffProps): ExponentialBackoff {
    const { baseDelayMs, maxDelayMs, maxAttempts } = props;
    if (!Number.isInteger(baseDelayMs) || baseDelayMs <= 0) {
      throw new RangeError('baseDelayMs must be a positive integer');
    }
    if (!Number.isInteger(maxDelayMs) || maxDelayMs < baseDelayMs) {
      throw new RangeError('maxDelayMs must be an integer >= baseDelayMs');
    }
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
      throw new RangeError('maxAttempts must be a positive integer');
    }
    return new ExponentialBackoff(baseDelayMs, maxDelayMs, maxAttempts);
  }

  /** Espera antes da tentativa `attempt` (1 = primeira nova tentativa). */
  delayFor(attempt: number): number {
    const exponent = Math.max(0, attempt - 1);
    // Limita o expoente antes de calcular para não gerar Infinity.
    const uncapped = this.baseDelayMs * 2 ** Math.min(exponent, 30);
    return Math.min(uncapped, this.maxDelayMs);
  }

  nextAttemptAt(now: Date, attempt: number): Date {
    return new Date(now.getTime() + this.delayFor(attempt));
  }

  /** Já fez `attemptsMade` tentativas: pode tentar de novo? */
  isExhausted(attemptsMade: number): boolean {
    return attemptsMade >= this.maxAttempts;
  }
}
