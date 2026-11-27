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

  async findDueForReferenceRetry(now: Date, limit: number): Promise<Array<{ id: string; walletId: string }>> {
    const records = await this.em.find(
      WagerTransactionRecord,
      { status: WagerTransactionStatus.PendingReference, nextAttemptAt: { $lte: now } },
      { orderBy: { nextAttemptAt: 'asc' }, limit, fields: ['id', 'walletId'] },
    );
    return records.map((r) => ({ id: r.id, walletId: r.walletId }));
  }

  async wakeTransactionsWaitingFor(providerId: string, externalTransactionId: string, now: Date): Promise<void> {
    await this.em.nativeUpdate(
      WagerTransactionRecord,
      {
        status: WagerTransactionStatus.PendingReference,
        providerId,
        referenceExternalTransactionId: externalTransactionId,
      },
      { nextAttemptAt: now },
    );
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

interface OutboxRow {
  id: string;
  aggregate_id: string;
  event_type: string;
  payload: Record<string, unknown>;
  occurred_at: Date;
  attempts: number;
  next_attempt_at: Date;
  published_at: Date | null;
  last_error: string | null;
}

class MikroOrmOutboxRepository implements OutboxRepository {
  constructor(private readonly em: EntityManager) {}

  add(message: OutboxMessage): void {
    this.em.persist(this.em.create(OutboxRecord, OutboxMapper.toRecord(message)));
  }

  /**
   * Reserva por AGREGADO com `pg_try_advisory_xact_lock`:
   * - o publicador que consegue o lock do agregado publica todos os eventos
   *   devidos dele, em ordem, no mesmo lote;
   * - quem não consegue (outro publicador está com ele) pula o agregado inteiro
   *   — o mesmo "pule o que está ocupado" do SKIP LOCKED, só que por agregado,
   *   o que impede dois publicadores de enviarem eventos da mesma wallet fora de ordem;
   * - o lock é liberado sozinho no COMMIT/ROLLBACK (ou se o processo morrer).
   *
   * Um evento mais antigo em backoff (ainda não devido) segura os mais novos
   * do mesmo agregado. A subconsulta com LIMIT é avaliada antes da tentativa
   * de lock, então só os candidatos do lote tentam o lock.
   */
  async claimDue(now: Date, limit: number): Promise<OutboxMessage[]> {
    const rows = await this.em.execute<OutboxRow[]>(
      `SELECT o.*
       FROM outbox_messages o
       WHERE o.id IN (
         SELECT c.id FROM (
           SELECT candidate.id, candidate.aggregate_id
           FROM outbox_messages candidate
           WHERE candidate.published_at IS NULL
             AND candidate.next_attempt_at <= ?
             AND NOT EXISTS (
               SELECT 1 FROM outbox_messages older
               WHERE older.aggregate_id = candidate.aggregate_id
                 AND older.published_at IS NULL
                 AND older.next_attempt_at > ?
                 AND (older.occurred_at, older.id) < (candidate.occurred_at, candidate.id)
             )
           ORDER BY candidate.occurred_at, candidate.id
           LIMIT ?
         ) c
         WHERE pg_try_advisory_xact_lock(hashtext('outbox:' || c.aggregate_id))
       )
       -- Repetido de propósito: a subconsulta usa o snapshot do INÍCIO da instrução.
       -- Se outro publicador confirmou entre o snapshot e o lock, o FOR UPDATE relê
       -- a linha nova e o Postgres só reavalia ESTA condição (não a subconsulta).
       AND o.published_at IS NULL
       ORDER BY o.occurred_at, o.id
       FOR UPDATE`,
      [now, now, limit],
    );
    return rows.map((row) =>
      OutboxMapper.toDomain({
        id: row.id,
        aggregateId: row.aggregate_id,
        eventType: row.event_type,
        payload: row.payload,
        occurredAt: new Date(row.occurred_at),
        attempts: row.attempts,
        nextAttemptAt: new Date(row.next_attempt_at),
        publishedAt: row.published_at === null ? null : new Date(row.published_at),
        lastError: row.last_error,
      }),
    );
  }

  async save(message: OutboxMessage): Promise<void> {
    const { attempts, nextAttemptAt, publishedAt, lastError } = OutboxMapper.toRecord(message);
    await this.em.nativeUpdate(OutboxRecord, { id: message.id }, { attempts, nextAttemptAt, publishedAt, lastError });
  }

  async backlog(now: Date): Promise<{ pending: number; oldestAgeSeconds: number }> {
    const rows = await this.em.execute<Array<{ pending: number; oldest: Date | null }>>(
      `SELECT count(*)::int AS pending, min(occurred_at) AS oldest
       FROM outbox_messages WHERE published_at IS NULL`,
    );
    const row = rows[0];
    const oldest = row?.oldest ? new Date(row.oldest).getTime() : now.getTime();
    return { pending: Number(row?.pending ?? 0), oldestAgeSeconds: Math.max(0, (now.getTime() - oldest) / 1000) };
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
