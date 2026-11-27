import { Migration } from '@mikro-orm/migrations';

/**
 * Ledger (livro-razão) e a amarração saldo ↔ ledger.
 *
 * Garantias no schema:
 * - lançamento é imutável: UPDATE, DELETE e TRUNCATE bloqueados;
 * - aritmética do lançamento confere (CHECK);
 * - no máximo um lançamento por transação por wallet (UNIQUE);
 * - UNIQUE (wallet_id, wallet_version): dois débitos concorrentes calculados
 *   sobre a mesma version não conseguem ser gravados os dois (lost update);
 * - encadeamento: balance_before de um lançamento == balance_after do anterior;
 * - no COMMIT, o saldo e a version da wallet batem com o último lançamento
 *   (constraint trigger DEFERRABLE) — logo, saldo == soma do ledger;
 * - só transação PROCESSED, que move saldo, gera lançamento, com direção e valor coerentes.
 */
export class Migration003CreateWalletLedger extends Migration {
  override name = '003-create-wallet-ledger';

  override up(): void {
    this.addSql(`
      CREATE TABLE wallet_ledger_entries (
        id              uuid          PRIMARY KEY,
        wallet_id       uuid          NOT NULL,
        transaction_id  uuid          NOT NULL,
        wallet_version  integer       NOT NULL,
        direction       text          NOT NULL,
        amount          numeric(19,2) NOT NULL,
        currency        char(3)       NOT NULL,
        balance_before  numeric(19,2) NOT NULL,
        balance_after   numeric(19,2) NOT NULL,
        created_at      timestamptz   NOT NULL,

        -- FKs verificadas no COMMIT (DEFERRABLE): a ordem dos INSERTs no flush não importa.
        CONSTRAINT fk_ledger_wallet FOREIGN KEY (wallet_id) REFERENCES wallets (id)
          DEFERRABLE INITIALLY DEFERRED,
        -- Lançamento e transação precisam ser da mesma wallet e moeda.
        CONSTRAINT fk_ledger_transaction
          FOREIGN KEY (transaction_id, wallet_id, currency)
          REFERENCES wager_transactions (id, wallet_id, currency)
          DEFERRABLE INITIALLY DEFERRED,

        CONSTRAINT uq_ledger_wallet_version     UNIQUE (wallet_id, wallet_version),
        CONSTRAINT uq_ledger_transaction_wallet UNIQUE (transaction_id, wallet_id),

        CONSTRAINT ck_ledger_direction CHECK (direction IN ('DEBIT','CREDIT')),
        CONSTRAINT ck_ledger_amount_positive CHECK (amount > 0),
        CONSTRAINT ck_ledger_balances_non_negative CHECK (balance_before >= 0 AND balance_after >= 0),
        CONSTRAINT ck_ledger_wallet_version_positive CHECK (wallet_version >= 1),
        CONSTRAINT ck_ledger_arithmetic CHECK (
          (direction = 'CREDIT' AND balance_after = balance_before + amount)
          OR (direction = 'DEBIT' AND balance_after = balance_before - amount)
        )
      )
    `);

    // ---- Imutabilidade -------------------------------------------------------
    this.addSql(`
      CREATE TRIGGER trg_ledger_forbid_update_delete
      BEFORE UPDATE OR DELETE ON wallet_ledger_entries
      FOR EACH ROW EXECUTE FUNCTION forbid_operation()
    `);
    this.addSql(`
      CREATE TRIGGER trg_ledger_forbid_truncate
      BEFORE TRUNCATE ON wallet_ledger_entries
      FOR EACH STATEMENT EXECUTE FUNCTION forbid_operation()
    `);

    // ---- Encadeamento (imediato, no INSERT) ---------------------------------
    this.addSql(`
      CREATE FUNCTION ledger_guard_chain() RETURNS trigger
      LANGUAGE plpgsql AS $$
      DECLARE
        previous_after numeric(19,2);
      BEGIN
        IF NEW.wallet_version = 1 THEN
          IF NEW.balance_before <> 0 THEN
            RAISE EXCEPTION 'ledger: the opening entry must start from zero'
              USING ERRCODE = 'check_violation';
          END IF;
          RETURN NEW;
        END IF;

        SELECT balance_after INTO previous_after
        FROM wallet_ledger_entries
        WHERE wallet_id = NEW.wallet_id AND wallet_version = NEW.wallet_version - 1;

        IF FOUND THEN
          IF previous_after <> NEW.balance_before THEN
            RAISE EXCEPTION 'ledger: chain broken (balance_before does not match previous balance_after)'
              USING ERRCODE = 'check_violation';
          END IF;
          RETURN NEW;
        END IF;

        -- Sem lançamento anterior: só vale para o 1º movimento de uma wallet
        -- aberta com saldo zero (que não tem lançamento de abertura).
        IF NEW.wallet_version = 2 AND NEW.balance_before = 0
           AND NOT EXISTS (SELECT 1 FROM wallet_ledger_entries WHERE wallet_id = NEW.wallet_id) THEN
          RETURN NEW;
        END IF;

        RAISE EXCEPTION 'ledger: chain broken (missing entry for version %)', NEW.wallet_version - 1
          USING ERRCODE = 'check_violation';
      END
      $$
    `);
    this.addSql(`
      CREATE TRIGGER trg_ledger_guard_chain
      BEFORE INSERT ON wallet_ledger_entries
      FOR EACH ROW EXECUTE FUNCTION ledger_guard_chain()
    `);

    // ---- Saldo ↔ ledger (adiado para o COMMIT) -------------------------------
    // Adiado porque, dentro da transação, wallet e lançamento são gravados em
    // comandos separados; o que importa é o estado final, no momento do COMMIT.
    this.addSql(`
      CREATE FUNCTION assert_wallet_matches_ledger(p_wallet_id uuid) RETURNS void
      LANGUAGE plpgsql AS $$
      DECLARE
        w_balance    numeric(19,2);
        w_version    integer;
        last_version integer;
        last_after   numeric(19,2);
      BEGIN
        SELECT balance, version INTO w_balance, w_version FROM wallets WHERE id = p_wallet_id;
        IF NOT FOUND THEN
          RETURN;
        END IF;

        SELECT wallet_version, balance_after INTO last_version, last_after
        FROM wallet_ledger_entries
        WHERE wallet_id = p_wallet_id
        ORDER BY wallet_version DESC
        LIMIT 1;

        IF NOT FOUND THEN
          IF w_version = 1 AND w_balance = 0 THEN
            RETURN;  -- aberta com saldo zero: nenhum lançamento é esperado
          END IF;
          RAISE EXCEPTION 'wallet %: balance changed without a ledger entry', p_wallet_id
            USING ERRCODE = 'check_violation';
        END IF;

        IF last_version <> w_version OR last_after <> w_balance THEN
          RAISE EXCEPTION 'wallet %: balance/version (%, v%) do not match last ledger entry (%, v%)',
            p_wallet_id, w_balance, w_version, last_after, last_version
            USING ERRCODE = 'check_violation';
        END IF;
      END
      $$
    `);

    this.addSql(`
      CREATE FUNCTION wallets_check_ledger_consistency() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM assert_wallet_matches_ledger(NEW.id);
        RETURN NULL;
      END
      $$
    `);
    this.addSql(`
      CREATE CONSTRAINT TRIGGER trg_wallets_ledger_consistency
      AFTER INSERT OR UPDATE ON wallets
      DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION wallets_check_ledger_consistency()
    `);

    this.addSql(`
      CREATE FUNCTION ledger_check_entry_consistency() RETURNS trigger
      LANGUAGE plpgsql AS $$
      DECLARE
        tx_kind         text;
        tx_status       text;
        tx_amount       numeric(19,2);
        tx_reference    uuid;
        tx_balance      numeric(19,2);
        ref_direction   text;
        expected        text;
      BEGIN
        SELECT kind, status, amount, reference_transaction_id, balance_after
          INTO tx_kind, tx_status, tx_amount, tx_reference, tx_balance
        FROM wager_transactions WHERE id = NEW.transaction_id;

        IF tx_status <> 'PROCESSED' THEN
          RAISE EXCEPTION 'ledger: entry for transaction in status %', tx_status
            USING ERRCODE = 'check_violation';
        END IF;

        IF tx_amount <> NEW.amount THEN
          RAISE EXCEPTION 'ledger: entry amount differs from transaction amount'
            USING ERRCODE = 'check_violation';
        END IF;

        -- O saldo que o replay devolve precisa ser o saldo real após o lançamento.
        IF tx_balance <> NEW.balance_after THEN
          RAISE EXCEPTION 'ledger: transaction balance_after differs from entry balance_after'
            USING ERRCODE = 'check_violation';
        END IF;

        IF tx_kind = 'ROLLBACK' THEN
          SELECT direction INTO ref_direction
          FROM wallet_ledger_entries
          WHERE transaction_id = tx_reference AND wallet_id = NEW.wallet_id;
          -- Inverso do lançamento da referência; sem lançamento de referência → inválido.
          expected := CASE ref_direction WHEN 'DEBIT' THEN 'CREDIT' WHEN 'CREDIT' THEN 'DEBIT' END;
        ELSE
          expected := CASE tx_kind
            WHEN 'BET' THEN 'DEBIT'
            WHEN 'OPENING' THEN 'CREDIT'
            WHEN 'WIN' THEN 'CREDIT'
            WHEN 'REFUND' THEN 'CREDIT'
            ELSE NULL  -- LOSS não move saldo
          END;
        END IF;

        IF expected IS NULL OR expected <> NEW.direction THEN
          RAISE EXCEPTION 'ledger: direction % is not valid for %', NEW.direction, tx_kind
            USING ERRCODE = 'check_violation';
        END IF;

        PERFORM assert_wallet_matches_ledger(NEW.wallet_id);
        RETURN NULL;
      END
      $$
    `);
    this.addSql(`
      CREATE CONSTRAINT TRIGGER trg_ledger_entry_consistency
      AFTER INSERT ON wallet_ledger_entries
      DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION ledger_check_entry_consistency()
    `);

    // "…e vice-versa": transação aplicada que move saldo PRECISA ter lançamento.
    this.addSql(`
      CREATE FUNCTION wager_transactions_check_ledger_entry() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.status = 'PROCESSED' AND NEW.kind <> 'LOSS'
           AND NOT EXISTS (SELECT 1 FROM wallet_ledger_entries WHERE transaction_id = NEW.id) THEN
          RAISE EXCEPTION 'wager transaction % is PROCESSED but has no ledger entry', NEW.id
            USING ERRCODE = 'check_violation';
        END IF;
        RETURN NULL;
      END
      $$
    `);
    this.addSql(`
      CREATE CONSTRAINT TRIGGER trg_wager_requires_ledger_entry
      AFTER INSERT OR UPDATE ON wager_transactions
      DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION wager_transactions_check_ledger_entry()
    `);
  }

  override down(): void {
    this.addSql('DROP TRIGGER trg_wager_requires_ledger_entry ON wager_transactions');
    this.addSql('DROP FUNCTION wager_transactions_check_ledger_entry()');
    this.addSql('DROP TRIGGER trg_wallets_ledger_consistency ON wallets');
    this.addSql('DROP TABLE wallet_ledger_entries');
    this.addSql('DROP FUNCTION ledger_check_entry_consistency()');
    this.addSql('DROP FUNCTION wallets_check_ledger_consistency()');
    this.addSql('DROP FUNCTION assert_wallet_matches_ledger(uuid)');
    this.addSql('DROP FUNCTION ledger_guard_chain()');
  }
}
