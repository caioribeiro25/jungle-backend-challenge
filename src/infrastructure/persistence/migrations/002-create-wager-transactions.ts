import { Migration } from '@mikro-orm/migrations';

/**
 * Transações de aposta (BET, WIN, LOSS, REFUND, ROLLBACK e a interna OPENING).
 *
 * Garantias no schema:
 * - idempotência: UNIQUE (provider_id, idempotency_key) e UNIQUE (provider_id, external_transaction_id);
 * - transação pertence a uma wallet existente, com o mesmo player e a mesma moeda (FK composta);
 * - referência é do mesmo provider, wallet e rodada, e o id externo bate (FK composta);
 * - REFUND, WIN e LOSS só referenciam BET; ROLLBACK referencia BET, WIN ou REFUND (trigger);
 * - uma transação é revertida no máximo uma vez (índice único parcial);
 * - status terminal (PROCESSED, REJECTED, FAILED) nunca muda; campos de negócio são imutáveis (trigger);
 * - nada é apagado (trigger).
 */
export class Migration002CreateWagerTransactions extends Migration {
  override name = '002-create-wager-transactions';

  override up(): void {
    this.addSql(`
      CREATE TABLE wager_transactions (
        id                                uuid          PRIMARY KEY,
        provider_id                       text          NOT NULL,
        external_transaction_id           text          NOT NULL,
        idempotency_key                   text          NOT NULL,
        payload_hash                      char(64)      NOT NULL,
        wallet_id                         uuid          NOT NULL,
        player_id                         uuid          NOT NULL,
        round_id                          text,
        game_id                           text,
        kind                              text          NOT NULL,
        amount                            numeric(19,2) NOT NULL,
        currency                          char(3)       NOT NULL,
        reference_external_transaction_id text,
        reference_transaction_id          uuid,
        status                            text          NOT NULL,
        failure_code                      text,
        -- Saldo observado quando a transação foi finalizada. Permite que o
        -- replay idempotente devolva exatamente a resposta original.
        balance_after                     numeric(19,2),
        -- Controle do reprocessamento de PENDING_REFERENCE (backoff).
        attempts                          integer       NOT NULL DEFAULT 0,
        next_attempt_at                   timestamptz,
        created_at                        timestamptz   NOT NULL,
        updated_at                        timestamptz   NOT NULL,
        processed_at                      timestamptz,

        CONSTRAINT fk_wager_wallet
          FOREIGN KEY (wallet_id, player_id, currency)
          REFERENCES wallets (id, player_id, currency)
          -- Verificada no COMMIT: a ordem dos INSERTs dentro da transação
          -- (decidida pelo flush do ORM) não importa, só o estado final.
          DEFERRABLE INITIALLY DEFERRED,

        CONSTRAINT uq_wager_idempotency_key UNIQUE (provider_id, idempotency_key),
        CONSTRAINT uq_wager_external_id     UNIQUE (provider_id, external_transaction_id),
        -- Alvos de FK composta (ledger e referência).
        CONSTRAINT uq_wager_wallet_identity UNIQUE (id, wallet_id, currency),
        CONSTRAINT uq_wager_reference_identity
          UNIQUE (id, external_transaction_id, provider_id, wallet_id, round_id),

        -- A referência precisa ser do MESMO provider, wallet (logo player e moeda)
        -- e rodada, e o id externo informado precisa bater com o da referência.
        CONSTRAINT fk_wager_reference
          FOREIGN KEY (reference_transaction_id, reference_external_transaction_id,
                       provider_id, wallet_id, round_id)
          REFERENCES wager_transactions (id, external_transaction_id,
                                         provider_id, wallet_id, round_id)
          DEFERRABLE INITIALLY DEFERRED,

        CONSTRAINT ck_wager_kind CHECK (kind IN ('OPENING','BET','WIN','LOSS','REFUND','ROLLBACK')),
        CONSTRAINT ck_wager_status
          CHECK (status IN ('PENDING','PENDING_REFERENCE','PROCESSED','REJECTED','FAILED')),
        CONSTRAINT ck_wager_currency_iso4217 CHECK (currency ~ '^[A-Z]{3}$'),
        CONSTRAINT ck_wager_payload_hash_sha256 CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
        CONSTRAINT ck_wager_text_lengths CHECK (
          length(provider_id) BETWEEN 1 AND 64
          AND length(external_transaction_id) BETWEEN 1 AND 128
          AND length(idempotency_key) BETWEEN 1 AND 255
          AND (round_id IS NULL OR length(round_id) BETWEEN 1 AND 128)
          AND (game_id IS NULL OR length(game_id) BETWEEN 1 AND 128)
        ),
        -- Valor positivo; LOSS pode vir com zero (não move saldo).
        CONSTRAINT ck_wager_amount CHECK (amount > 0 OR (kind = 'LOSS' AND amount = 0)),
        CONSTRAINT ck_wager_round_game_required
          CHECK (kind = 'OPENING' OR (round_id IS NOT NULL AND game_id IS NOT NULL)),
        CONSTRAINT ck_wager_reference_required
          CHECK (kind NOT IN ('REFUND','ROLLBACK') OR reference_external_transaction_id IS NOT NULL),
        CONSTRAINT ck_wager_reference_forbidden
          CHECK (kind NOT IN ('OPENING','BET') OR reference_external_transaction_id IS NULL),
        CONSTRAINT ck_wager_reversal_resolved_when_processed
          CHECK (status <> 'PROCESSED' OR kind NOT IN ('REFUND','ROLLBACK')
                 OR reference_transaction_id IS NOT NULL),
        -- failure_code existe se, e somente se, a transação foi rejeitada ou falhou.
        CONSTRAINT ck_wager_failure_code
          CHECK ((status IN ('REJECTED','FAILED')) = (failure_code IS NOT NULL)),
        CONSTRAINT ck_wager_processed_fields
          CHECK ((status = 'PROCESSED') = (processed_at IS NOT NULL)
                 AND (status <> 'PROCESSED' OR balance_after IS NOT NULL)),
        CONSTRAINT ck_wager_balance_after_non_negative CHECK (balance_after >= 0),
        CONSTRAINT ck_wager_attempts_non_negative CHECK (attempts >= 0)
      )
    `);

    // Regra 4 (com interpretação mais estrita, documentada): uma transação é
    // revertida no máximo UMA vez, por qualquer tipo. Se REFUND e ROLLBACK
    // pudessem reverter a mesma BET, o crédito seria duplicado.
    this.addSql(`
      CREATE UNIQUE INDEX uq_wager_reversal_once
      ON wager_transactions (reference_transaction_id)
      WHERE kind IN ('REFUND','ROLLBACK') AND status = 'PROCESSED'
    `);

    // Worker de PENDING_REFERENCE: busca as vencidas.
    this.addSql(`
      CREATE INDEX ix_wager_pending_reference_due
      ON wager_transactions (next_attempt_at)
      WHERE status = 'PENDING_REFERENCE'
    `);

    // Quando a referência chega, encontrar quem estava esperando por ela.
    this.addSql(`
      CREATE INDEX ix_wager_waiting_for_reference
      ON wager_transactions (provider_id, reference_external_transaction_id)
      WHERE status = 'PENDING_REFERENCE'
    `);

    this.addSql(`
      CREATE INDEX ix_wager_reference_transaction
      ON wager_transactions (reference_transaction_id)
      WHERE reference_transaction_id IS NOT NULL
    `);

    this.addSql(`
      CREATE FUNCTION wager_transactions_guard_reference() RETURNS trigger
      LANGUAGE plpgsql AS $$
      DECLARE
        ref_kind   text;
        ref_status text;
      BEGIN
        IF NEW.reference_transaction_id IS NULL THEN
          RETURN NEW;
        END IF;

        SELECT kind, status INTO ref_kind, ref_status
        FROM wager_transactions WHERE id = NEW.reference_transaction_id;

        IF NEW.kind IN ('REFUND','WIN','LOSS') AND ref_kind <> 'BET' THEN
          RAISE EXCEPTION '% can only reference a BET (got %)', NEW.kind, ref_kind
            USING ERRCODE = 'check_violation';
        END IF;

        IF NEW.kind = 'ROLLBACK' AND ref_kind NOT IN ('BET','WIN','REFUND') THEN
          RAISE EXCEPTION 'ROLLBACK can only reference BET, WIN or REFUND (got %)', ref_kind
            USING ERRCODE = 'check_violation';
        END IF;

        IF NEW.kind IN ('REFUND','ROLLBACK') AND NEW.status = 'PROCESSED'
           AND ref_status <> 'PROCESSED' THEN
          RAISE EXCEPTION 'a reversal can only be processed against a PROCESSED reference'
            USING ERRCODE = 'check_violation';
        END IF;

        RETURN NEW;
      END
      $$
    `);

    this.addSql(`
      CREATE TRIGGER trg_wager_guard_reference
      BEFORE INSERT OR UPDATE ON wager_transactions
      FOR EACH ROW EXECUTE FUNCTION wager_transactions_guard_reference()
    `);

    this.addSql(`
      CREATE FUNCTION wager_transactions_guard_update() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF OLD.status IN ('PROCESSED','REJECTED','FAILED') THEN
          RAISE EXCEPTION 'wager_transactions: % is terminal and cannot change', OLD.status
            USING ERRCODE = 'check_violation';
        END IF;

        IF (NEW.id, NEW.provider_id, NEW.external_transaction_id, NEW.idempotency_key,
            NEW.payload_hash, NEW.wallet_id, NEW.player_id, NEW.round_id, NEW.game_id,
            NEW.kind, NEW.amount, NEW.currency, NEW.reference_external_transaction_id,
            NEW.created_at)
           IS DISTINCT FROM
           (OLD.id, OLD.provider_id, OLD.external_transaction_id, OLD.idempotency_key,
            OLD.payload_hash, OLD.wallet_id, OLD.player_id, OLD.round_id, OLD.game_id,
            OLD.kind, OLD.amount, OLD.currency, OLD.reference_external_transaction_id,
            OLD.created_at) THEN
          RAISE EXCEPTION 'wager_transactions: business columns are immutable'
            USING ERRCODE = 'check_violation';
        END IF;

        -- Transições válidas a partir de estados não terminais.
        IF OLD.status = 'PENDING_REFERENCE' AND NEW.status = 'PENDING' THEN
          RAISE EXCEPTION 'wager_transactions: PENDING_REFERENCE cannot go back to PENDING'
            USING ERRCODE = 'check_violation';
        END IF;

        RETURN NEW;
      END
      $$
    `);

    this.addSql(`
      CREATE TRIGGER trg_wager_guard_update
      BEFORE UPDATE ON wager_transactions
      FOR EACH ROW EXECUTE FUNCTION wager_transactions_guard_update()
    `);

    this.addSql(`
      CREATE TRIGGER trg_wager_forbid_delete
      BEFORE DELETE ON wager_transactions
      FOR EACH ROW EXECUTE FUNCTION forbid_operation()
    `);
  }

  override down(): void {
    this.addSql('DROP TABLE wager_transactions');
    this.addSql('DROP FUNCTION wager_transactions_guard_update()');
    this.addSql('DROP FUNCTION wager_transactions_guard_reference()');
  }
}
