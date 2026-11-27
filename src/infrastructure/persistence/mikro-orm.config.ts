import { Migrator } from '@mikro-orm/migrations';
import { defineConfig } from '@mikro-orm/postgresql';
import { migrationsList } from './migrations';
import { PERSISTENCE_SCHEMAS } from './records';

export const DEFAULT_DATABASE_URL = 'postgres://wagering:wagering@localhost:5432/wagering';

export interface OrmConfigOptions {
  databaseUrl?: string;
  silentMigrations?: boolean;
  poolSize?: number;
}

export function createOrmConfig(options: OrmConfigOptions = {}) {
  const databaseUrl = options.databaseUrl ?? process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL;
  return defineConfig({
    clientUrl: databaseUrl,
    entities: PERSISTENCE_SCHEMAS,
    pool: { min: 0, max: options.poolSize ?? 10 },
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
