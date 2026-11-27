import type { Container } from '../../composition';

/**
 * Inicia os componentes de segundo plano conforme `ROLES` e devolve as
 * funções de parada (chamadas no SIGTERM, na ordem inversa).
 * Consumidor SQS e workers entram nos Blocos 7 e 8.
 */
export function startBackgroundComponents(_container: Container): Array<() => Promise<void>> {
  return [];
}
