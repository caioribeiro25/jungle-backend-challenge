import type { Clock, IdGenerator } from '../application/ports/system';

export class SystemClock implements Clock {
  now(): Date {
    return new Date();
  }
}

/**
 * UUID v7: começa com o timestamp, então ids novos são "crescentes".
 * Índices B-tree em chave primária ficam compactos (inserção no fim),
 * ao contrário do UUID v4 aleatório, que espalha inserções pelo índice.
 */
export class UuidV7Generator implements IdGenerator {
  next(): string {
    return Bun.randomUUIDv7();
  }
}
