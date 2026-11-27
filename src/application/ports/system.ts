/**
 * Portas de "sistema": relógio e geração de ids.
 *
 * Ficam atrás de interfaces para que o domínio e os casos de uso sejam
 * determinísticos nos testes (relógio fixo, ids previsíveis).
 */
export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export const CLOCK = Symbol('Clock');
export const ID_GENERATOR = Symbol('IdGenerator');
