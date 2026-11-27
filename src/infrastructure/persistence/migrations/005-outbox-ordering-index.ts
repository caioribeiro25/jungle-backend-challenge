import { Migration } from '@mikro-orm/migrations';

/**
 * Suporte à publicação em ORDEM por agregado.
 *
 * O publicador só pega um evento se não houver outro mais antigo, ainda
 * pendente, do mesmo agregado (NOT EXISTS). Este índice parcial torna essa
 * checagem barata — e só contém eventos pendentes, então fica pequeno.
 */
export class Migration005OutboxOrderingIndex extends Migration {
  override name = '005-outbox-ordering-index';

  override up(): void {
    this.addSql(`
      CREATE INDEX ix_outbox_pending_by_aggregate
      ON outbox_messages (aggregate_id, occurred_at, id)
      WHERE published_at IS NULL
    `);
  }

  override down(): void {
    this.addSql('DROP INDEX ix_outbox_pending_by_aggregate');
  }
}
