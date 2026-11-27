import type { MigrationObject } from '@mikro-orm/core';
import { Migration001CreateWallets } from './001-create-wallets';
import { Migration002CreateWagerTransactions } from './002-create-wager-transactions';
import { Migration003CreateWalletLedger } from './003-create-wallet-ledger';
import { Migration004CreateInboxOutbox } from './004-create-inbox-outbox';
import { Migration005OutboxOrderingIndex } from './005-outbox-ordering-index';

/**
 * Lista explícita e ordenada. Preferida à descoberta por glob de arquivos:
 * a ordem é revisável no code review e não depende de como o runtime
 * (Bun/Node, TS/JS compilado) resolve caminhos.
 */
export const migrationsList: MigrationObject[] = [
  { name: '001-create-wallets', class: Migration001CreateWallets },
  { name: '002-create-wager-transactions', class: Migration002CreateWagerTransactions },
  { name: '003-create-wallet-ledger', class: Migration003CreateWalletLedger },
  { name: '004-create-inbox-outbox', class: Migration004CreateInboxOutbox },
  { name: '005-outbox-ordering-index', class: Migration005OutboxOrderingIndex },
];
