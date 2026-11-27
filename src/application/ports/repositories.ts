import type { InboxMessage } from '../../domain/messaging/inbox-message';
import type { OutboxMessage } from '../../domain/messaging/outbox-message';
import type { WagerTransaction } from '../../domain/wagering/wager-transaction';
import type { Wallet } from '../../domain/wallet/wallet';
import type { WalletLedgerEntry } from '../../domain/wallet/wallet-ledger-entry';

/**
 * Portas de persistência. Interfaces pequenas e focadas (ISP): cada caso de
 * uso depende só do que usa, e a implementação (MikroORM) fica na infraestrutura.
 *
 * Todas operam DENTRO de uma unidade de trabalho (ver unit-of-work.ts):
 * `add`/`save` só registram a intenção; a gravação acontece no commit.
 */
export interface WalletRepository {
  findById(id: string): Promise<Wallet | undefined>;
  /**
   * Carrega e TRAVA a linha da wallet (SELECT … FOR UPDATE) até o fim da
   * transação. É o ponto de serialização por wallet.
   */
  findByIdForUpdate(id: string): Promise<Wallet | undefined>;
  findByPlayerAndCurrency(playerId: string, currency: string): Promise<Wallet | undefined>;
  add(wallet: Wallet): void;
  save(wallet: Wallet): Promise<void>;
}

export interface WagerTransactionRepository {
  findById(id: string): Promise<WagerTransaction | undefined>;
  findByIdempotencyKey(providerId: string, idempotencyKey: string): Promise<WagerTransaction | undefined>;
  findByExternalId(providerId: string, externalTransactionId: string): Promise<WagerTransaction | undefined>;
  /** Já existe REFUND/ROLLBACK PROCESSED apontando para esta transação? */
  hasProcessedReversalOf(referenceTransactionId: string): Promise<boolean>;
  add(transaction: WagerTransaction): void;
  save(transaction: WagerTransaction): Promise<void>;
}

export interface LedgerRepository {
  add(entry: WalletLedgerEntry): void;
}

export interface OutboxRepository {
  /** Registra o evento na MESMA transação da mudança que o originou. */
  add(message: OutboxMessage): void;
}

export interface InboxRepository {
  find(consumerName: string, messageId: string): Promise<InboxMessage | undefined>;
  /** Registra a mensagem como tratada, na MESMA transação do efeito dela. */
  add(message: InboxMessage): void;
}
