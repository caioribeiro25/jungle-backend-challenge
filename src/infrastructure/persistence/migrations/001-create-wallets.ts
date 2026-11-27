import { Migration } from '@mikro-orm/migrations';

/**
 * Tabela de wallets.
 *
 * Garantias no schema (não só no código):
 * - saldo nunca negativo (CHECK);
 * - no máximo uma wallet por player + moeda (UNIQUE);
 * - id, player e moeda imutáveis; version sobe exatamente 1 quando — e só quando — o saldo muda (trigger);
 * - wallet nunca é apagada (trigger).
 */
export class Migration001CreateWallets extends Migration {
  override name = '001-create-wallets';

  override up(): void {
    this.addSql(`
      CREATE TABLE wallets (
        id          uuid          PRIMARY KEY,
        player_id   uuid          NOT NULL,
        currency    char(3)       NOT NULL,
        balance     numeric(19,2) NOT NULL,
        version     integer       NOT NULL,
        created_at  timestamptz   NOT NULL,
        updated_at  timestamptz   NOT NULL,

        CONSTRAINT ck_wallets_currency_iso4217   CHECK (currency ~ '^[A-Z]{3}$'),
        CONSTRAINT ck_wallets_balance_non_negative CHECK (balance >= 0),
        CONSTRAINT ck_wallets_version_positive    CHECK (version >= 1),

        CONSTRAINT uq_wallets_player_currency UNIQUE (player_id, currency),
        -- Alvo de FK composta: garante que uma transação aponta para a wallet
        -- certa E com o player e a moeda certos.
        CONSTRAINT uq_wallets_identity UNIQUE (id, player_id, currency)
      )
    `);

    // Função genérica reutilizada para bloquear operações proibidas.
    this.addSql(`
      CREATE FUNCTION forbid_operation() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION '% on % is forbidden', TG_OP, TG_TABLE_NAME
          USING ERRCODE = 'check_violation';
      END
      $$
    `);

    this.addSql(`
      CREATE FUNCTION wallets_guard_update() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.id <> OLD.id
           OR NEW.player_id <> OLD.player_id
           OR NEW.currency <> OLD.currency
           OR NEW.created_at <> OLD.created_at THEN
          RAISE EXCEPTION 'wallets: identity columns are immutable'
            USING ERRCODE = 'check_violation';
        END IF;

        IF NEW.balance <> OLD.balance AND NEW.version <> OLD.version + 1 THEN
          RAISE EXCEPTION 'wallets: version must increase by exactly 1 when balance changes'
            USING ERRCODE = 'check_violation';
        END IF;

        IF NEW.balance = OLD.balance AND NEW.version <> OLD.version THEN
          RAISE EXCEPTION 'wallets: version can only change when balance changes'
            USING ERRCODE = 'check_violation';
        END IF;

        RETURN NEW;
      END
      $$
    `);

    this.addSql(`
      CREATE TRIGGER trg_wallets_guard_update
      BEFORE UPDATE ON wallets
      FOR EACH ROW EXECUTE FUNCTION wallets_guard_update()
    `);

    this.addSql(`
      CREATE TRIGGER trg_wallets_forbid_delete
      BEFORE DELETE ON wallets
      FOR EACH ROW EXECUTE FUNCTION forbid_operation()
    `);
  }

  override down(): void {
    this.addSql('DROP TABLE wallets');
    this.addSql('DROP FUNCTION wallets_guard_update()');
    this.addSql('DROP FUNCTION forbid_operation()');
  }
}
