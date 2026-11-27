import type {
  InboxRepository,
  LedgerRepository,
  OutboxRepository,
  WagerTransactionRepository,
  WalletRepository,
} from './repositories';

/**
 * Unit of Work: um conjunto de repositórios que compartilham UMA transação SQL.
 * Tudo o que for registrado neles é confirmado junto no commit — ou nada é.
 */
export interface UnitOfWork {
  readonly wallets: WalletRepository;
  readonly transactions: WagerTransactionRepository;
  readonly ledger: LedgerRepository;
  readonly outbox: OutboxRepository;
  readonly inbox: InboxRepository;
}

/**
 * Abre uma transação, entrega a unidade de trabalho e faz commit ao final
 * (ou rollback se `work` lançar).
 *
 * Traduz falhas do banco para erros da aplicação:
 * - violação de unicidade concorrente → ConcurrencyConflictError (o caso de uso tenta de novo);
 * - lock timeout, deadlock, conexão → TransientInfrastructureError (o cliente tenta de novo).
 */
export interface TransactionManager {
  run<T>(work: (uow: UnitOfWork) => Promise<T>): Promise<T>;
}

export const TRANSACTION_MANAGER = Symbol('TransactionManager');
