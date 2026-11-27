import { Migration } from '@mikro-orm/migrations';

/**
 * Inbox (deduplicação de mensagens recebidas) e Outbox (eventos a publicar).
 *
 * Garantias no schema:
 * - inbox: PRIMARY KEY (consumer_name, message_id) — a mesma mensagem não é processada duas vezes;
 * - outbox: evento é imutável; depois de publicado, não volta a ficar pendente (trigger).
 */
export class Migration004CreateInboxOutbox extends Migration {
  override name = '004-create-inbox-outbox';

  override up(): void {
    this.addSql(`
      CREATE TABLE inbox_messages (
        consumer_name text        NOT NULL,
        message_id    text        NOT NULL,
        payload_hash  char(64)    NOT NULL,
        received_at   timestamptz NOT NULL,
        processed_at  timestamptz,

        CONSTRAINT pk_inbox_messages PRIMARY KEY (consumer_name, message_id),
        CONSTRAINT ck_inbox_payload_hash_sha256 CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
        CONSTRAINT ck_inbox_lengths
          CHECK (length(consumer_name) BETWEEN 1 AND 64 AND length(message_id) BETWEEN 1 AND 128)
      )
    `);

    this.addSql(`
      CREATE TABLE outbox_messages (
        id              uuid        PRIMARY KEY,
        aggregate_id    text        NOT NULL,
        event_type      text        NOT NULL,
        payload         jsonb       NOT NULL,
        occurred_at     timestamptz NOT NULL,
        attempts        integer     NOT NULL DEFAULT 0,
        next_attempt_at timestamptz NOT NULL,
        published_at    timestamptz,
        last_error      text,

        CONSTRAINT ck_outbox_attempts_non_negative CHECK (attempts >= 0)
      )
    `);

    // Publishers buscam só os pendentes vencidos; o índice parcial fica pequeno
    // porque os já publicados saem dele.
    this.addSql(`
      CREATE INDEX ix_outbox_pending_due
      ON outbox_messages (next_attempt_at)
      WHERE published_at IS NULL
    `);

    this.addSql(`
      CREATE FUNCTION outbox_guard_update() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF (NEW.id, NEW.aggregate_id, NEW.event_type, NEW.payload, NEW.occurred_at)
           IS DISTINCT FROM
           (OLD.id, OLD.aggregate_id, OLD.event_type, OLD.payload, OLD.occurred_at) THEN
          RAISE EXCEPTION 'outbox_messages: event content is immutable'
            USING ERRCODE = 'check_violation';
        END IF;

        IF OLD.published_at IS NOT NULL THEN
          RAISE EXCEPTION 'outbox_messages: published message cannot change'
            USING ERRCODE = 'check_violation';
        END IF;

        RETURN NEW;
      END
      $$
    `);
    this.addSql(`
      CREATE TRIGGER trg_outbox_guard_update
      BEFORE UPDATE ON outbox_messages
      FOR EACH ROW EXECUTE FUNCTION outbox_guard_update()
    `);
  }

  override down(): void {
    this.addSql('DROP TABLE outbox_messages');
    this.addSql('DROP FUNCTION outbox_guard_update()');
    this.addSql('DROP TABLE inbox_messages');
  }
}
