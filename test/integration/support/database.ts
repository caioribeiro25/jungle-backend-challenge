import { MikroORM } from '@mikro-orm/postgresql';
import pg from 'pg';
import { createOrmConfig } from '../../../src/infrastructure/persistence/mikro-orm.config';

export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://wagering:wagering@localhost:5432/wagering_test';

/** ORM apontando para o banco de testes, com logs de migration silenciados. */
export function initTestOrm(): Promise<MikroORM> {
  return MikroORM.init(createOrmConfig({ databaseUrl: TEST_DATABASE_URL, silentMigrations: true }));
}

/**
 * Apaga tudo e aplica as migrations do zero. Usado no início de cada arquivo
 * de teste de integração para que um arquivo não dependa do estado de outro.
 * (DROP SCHEMA ignora os triggers de imutabilidade — só faz sentido em teste.)
 */
export async function resetTestDatabase(): Promise<void> {
  const client = new pg.Client({ connectionString: TEST_DATABASE_URL });
  await client.connect();
  try {
    await client.query('DROP SCHEMA public CASCADE');
    await client.query('CREATE SCHEMA public');
  } finally {
    await client.end();
  }

  const orm = await initTestOrm();
  try {
    await orm.migrator.up();
  } finally {
    await orm.close(true);
  }
}

export function createTestPool(): pg.Pool {
  return new pg.Pool({ connectionString: TEST_DATABASE_URL, max: 10 });
}

/** Executa `fn` dentro de BEGIN/COMMIT; faz ROLLBACK se algo falhar (inclusive o COMMIT). */
export async function inTransaction<T>(
  pool: pg.Pool,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

interface PgError {
  code?: string;
  constraint?: string;
  message: string;
}

/**
 * Espera que a operação falhe com um erro do Postgres.
 * `code` é o SQLSTATE: 23505 unique, 23503 foreign key, 23514 check (e nossos triggers).
 * `match` é o nome da constraint ou um trecho da mensagem do trigger.
 */
export async function expectPgError(
  operation: () => Promise<unknown>,
  code: '23505' | '23503' | '23514',
  match?: string,
): Promise<void> {
  let caught: PgError | undefined;
  try {
    await operation();
  } catch (error) {
    caught = error as PgError;
  }

  if (!caught) throw new Error(`expected Postgres error ${code}, but the operation succeeded`);
  if (caught.code !== code) {
    throw new Error(`expected SQLSTATE ${code}, got ${caught.code}: ${caught.message}`);
  }
  if (match && caught.constraint !== match && !caught.message.includes(match)) {
    throw new Error(`expected error matching "${match}", got: ${caught.constraint ?? caught.message}`);
  }
}
