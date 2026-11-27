import { LockMode } from '@mikro-orm/core';
import type { EntityManager } from '@mikro-orm/postgresql';
import type {
  InboxRepository,
  LedgerRepository,
  OutboxRepository,
  WagerTransactionRepository,
  WalletRepository,
} from '../../application/ports/repositories';
import type { UnitOfWork } from '../../application/ports/unit-of-work';
import type { InboxMessage } from '../../domain/messaging/inbox-message';
import type { OutboxMessage } from '../../domain/messaging/outbox-message';
import type { WagerTransaction } from '../../domain/wagering/wager-transaction';
import { WagerTransactionKind } from '../../domain/wagering/wager-transaction-kind';
import { WagerTransactionStatus } from '../../domain/wagering/wager-transaction-status';
import type { Wallet } from '../../domain/wallet/wallet';
import type { WalletLedgerEntry } from '../../domain/wallet/wallet-ledger-entry';
import { InboxMapper, LedgerEntryMapper, OutboxMapper, WagerTransactionMapper, WalletMapper } from './mappers';
import { InboxRecord, LedgerEntryRecord, OutboxRecord, WagerTransactionRecord, WalletRecord } from './records';

/**
 * Repositórios sobre o EntityManager do MikroORM.
 *
 * O `em` recebido é o da transação corrente (fork criado em `transactional`):
 * - Identity Map: dentro da transação, cada linha vira UM objeto record;
 *   ler de novo pelo id devolve o mesmo objeto, sem nova query.
 * - Unit of Work: `persist` e alterações em records apenas registram mudanças;
 *   o SQL é emitido no flush, que acontece no commit.
 */

class MikroOrmWalletRepository implements WalletRepository {
  constructor(private readonly em: EntityManager) {}

  async findById(id: string): Promise<Wallet | undefined> {
    const record = await this.em.findOne(WalletRecord, { id });
    return record ? WalletMapper.toDomain(record) : undefined;
  }

  async findByIdForUpdate(id: string): Promise<Wallet | undefined> {
    // SELECT … FOR UPDATE: trava só ESTA linha até o COMMIT/ROLLBACK.
    // `refresh` garante leitura do banco (o valor após o lock), não do Identity Map.
    const record = await this.em.findOne(
      WalletRecord,
      { id },
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
    );
    return record ? WalletMapper.toDomain(record) : undefined;
  }

  async findByPlayerAndCurrency(playerId: string, currency: string): Promise<Wallet | undefined> {
    const record = await this.em.findOne(WalletRecord, { playerId, currency });
    return record ? WalletMapper.toDomain(record) : undefined;
  }

  add(wallet: Wallet): void {
    this.em.persist(this.em.create(WalletRecord, WalletMapper.toRecord(wallet)));
  }

  async save(wallet: Wallet): Promise<void> {
    // Vem do Identity Map (já carregado pelo findByIdForUpdate): sem query extra.
    // O UoW detecta o que mudou e emite só UPDATE balance, version, updated_at.
    const record = await this.em.findOneOrFail(WalletRecord, { id: wallet.id });
    const { balance, version, updatedAt } = WalletMapper.toRecord(wallet);
    this.em.assign(record, { balance, version, updatedAt });
  }
}

class MikroOrmWagerTransactionRepository implements WagerTransactionRepository {
  constructor(private readonly em: EntityManager) {}

  async findById(id: string): Promise<WagerTransaction | undefined> {
    const record = await this.em.findOne(WagerTransactionRecord, { id });
    return record ? WagerTransactionMapper.toDomain(record) : undefined;
  }

  async findByIdempotencyKey(providerId: string, idempotencyKey: string): Promise<WagerTransaction | undefined> {
    const record = await this.em.findOne(WagerTransactionRecord, { providerId, idempotencyKey });
    return record ? WagerTransactionMapper.toDomain(record) : undefined;
  }

  async findByExternalId(providerId: string, externalTransactionId: string): Promise<WagerTransaction | undefined> {
    const record = await this.em.findOne(WagerTransactionRecord, { providerId, externalTransactionId });
    return record ? WagerTransactionMapper.toDomain(record) : undefined;
  }

  async hasProcessedReversalOf(referenceTransactionId: string): Promise<boolean> {
    const count = await this.em.count(WagerTransactionRecord, {
      referenceTransactionId,
      kind: { $in: [WagerTransactionKind.Refund, WagerTransactionKind.Rollback] },
      status: WagerTransactionStatus.Processed,
    });
    return count > 0;
  }

  add(transaction: WagerTransaction): void {
    this.em.persist(this.em.create(WagerTransactionRecord, WagerTransactionMapper.toRecord(transaction)));
  }

  async save(transaction: WagerTransaction): Promise<void> {
    const record = await this.em.findOneOrFail(WagerTransactionRecord, { id: transaction.id });
    this.em.assign(record, WagerTransactionMapper.toLifecycleFields(transaction));
  }
}

class MikroOrmLedgerRepository implements LedgerRepository {
  constructor(private readonly em: EntityManager) {}

  add(entry: WalletLedgerEntry): void {
    this.em.persist(this.em.create(LedgerEntryRecord, LedgerEntryMapper.toRecord(entry)));
  }
}

class MikroOrmOutboxRepository implements OutboxRepository {
  constructor(private readonly em: EntityManager) {}

  add(message: OutboxMessage): void {
    this.em.persist(this.em.create(OutboxRecord, OutboxMapper.toRecord(message)));
  }
}

class MikroOrmInboxRepository implements InboxRepository {
  constructor(private readonly em: EntityManager) {}

  async find(consumerName: string, messageId: string): Promise<InboxMessage | undefined> {
    const record = await this.em.findOne(InboxRecord, { consumerName, messageId });
    return record ? InboxMapper.toDomain(record) : undefined;
  }

  add(message: InboxMessage): void {
    this.em.persist(this.em.create(InboxRecord, InboxMapper.toRecord(message)));
  }
}

export class MikroOrmUnitOfWork implements UnitOfWork {
  readonly wallets: WalletRepository;
  readonly transactions: WagerTransactionRepository;
  readonly ledger: LedgerRepository;
  readonly outbox: OutboxRepository;
  readonly inbox: InboxRepository;

  constructor(em: EntityManager) {
    this.wallets = new MikroOrmWalletRepository(em);
    this.transactions = new MikroOrmWagerTransactionRepository(em);
    this.ledger = new MikroOrmLedgerRepository(em);
    this.outbox = new MikroOrmOutboxRepository(em);
    this.inbox = new MikroOrmInboxRepository(em);
  }
}
