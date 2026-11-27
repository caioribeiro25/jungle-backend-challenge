import { MikroORM } from '@mikro-orm/postgresql';
import { createOrmConfig } from '../src/infrastructure/persistence/mikro-orm.config';

/**
 * Uso:
 *   bun run db:migrate     → aplica todas as pendentes
 *   bun run db:rollback    → desfaz a última
 */
const direction = process.argv[2] === 'down' ? 'down' : 'up';

const orm = await MikroORM.init(createOrmConfig());
try {
  const applied = direction === 'up' ? await orm.migrator.up() : await orm.migrator.down();
  const names = applied.map((m) => m.name).join(', ') || 'nothing to do';
  console.log(`migrations ${direction}: ${names}`);
} finally {
  await orm.close(true);
}
