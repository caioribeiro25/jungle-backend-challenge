import { createHash } from 'node:crypto';

/**
 * JSON canônico: mesmas informações → mesmo texto, sempre.
 *
 * Regras:
 * - chaves de objeto ordenadas (ordem Unicode), recursivamente;
 * - campos `undefined` são omitidos (ausente e undefined são a mesma coisa);
 * - sem espaços;
 * - arrays mantêm a ordem (a ordem é significativa);
 * - só aceita string, boolean, null, objetos e arrays — `number` é recusado
 *   porque a mesma quantidade pode ser escrita de vários jeitos (1, 1.0, 1e0)
 *   e, aqui, valores numéricos (dinheiro) chegam sempre como string.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`);
    return `{${entries.join(',')}}`;
  }
  throw new TypeError(`canonicalJson does not accept values of type ${typeof value}`);
}

/** SHA-256 (hex minúsculo) do JSON canônico. */
export function canonicalHash(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}
