/**
 * Transições válidas:
 *
 *   PENDING ──────────────┬──► PROCESSED   (terminal)
 *      │                  ├──► REJECTED    (terminal)
 *      ▼                  └──► FAILED      (terminal)
 *   PENDING_REFERENCE ────┘
 *      ▲  │
 *      └──┘ (nova tentativa: attempts + 1)
 *
 * Estados terminais nunca mudam. Tentar transicionar um deles é erro de
 * programação (InvalidTransactionStateError), não caminho de negócio.
 */
export enum WagerTransactionStatus {
  /** Aceita, ainda não aplicada. */
  Pending = 'PENDING',
  /** Aguardando a transação referenciada chegar. */
  PendingReference = 'PENDING_REFERENCE',
  /** Aplicada. */
  Processed = 'PROCESSED',
  /** Violou regra de negócio. */
  Rejected = 'REJECTED',
  /** Erro permanente de infraestrutura; mantido para auditoria. */
  Failed = 'FAILED',
}

export const TERMINAL_STATUSES: ReadonlySet<WagerTransactionStatus> = new Set([
  WagerTransactionStatus.Processed,
  WagerTransactionStatus.Rejected,
  WagerTransactionStatus.Failed,
]);
