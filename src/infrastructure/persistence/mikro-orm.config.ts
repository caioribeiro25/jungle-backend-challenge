import { Migrator } from '@mikro-orm/migrations';
import { defineConfig } from '@mikro-orm/postgresql';
import { migrationsList } from './migrations';

export const DEFAULT_DATABASE_URL = 'postgres://wagering:wagering@localhost:5432/wagering';

export interface OrmConfigOptions {
  databaseUrl?: string;
  silentMigrations?: boolean;
}

export function createOrmConfig(options: OrmConfigOptions = {}) {
  const databaseUrl = options.databaseUrl ?? process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL;
  return defineConfig({
    clientUrl: databaseUrl,
    // Entidades de persistência entram no Bloco 3b.
    entities: [],
    discovery: { warnWhenNoEntities: false },
    extensions: [Migrator],
    migrations: {
      migrationsList,
      tableName: 'schema_migrations',
      silent: options.silentMigrations ?? false,
      // Cada migration roda numa transação, e o lote inteiro é tudo-ou-nada.
      transactional: true,
      allOrNothing: true,
      // O schema é escrito à mão (constraints e triggers não são geradas a partir de entidades).
      snapshot: false,
      snapshotOnMigrate: false,
    },
  });
}
