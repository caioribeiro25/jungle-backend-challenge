import 'reflect-metadata';
import { MikroORM } from '@mikro-orm/postgresql';
import { createContainer } from './composition';
import { loadConfig } from './config';
import { createOrmConfig } from './infrastructure/persistence/mikro-orm.config';
import { createHttpApp } from './interface/http/http-app';
import { startBackgroundComponents } from './interface/workers/background';

/**
 * Ponto de entrada. `ROLES` escolhe o que este processo roda
 * (api, consumer, outbox, pending-reference; padrão: todos). Assim dá para
 * escalar API e workers separadamente — e rodar 3+ instâncias de cada.
 */
const config = loadConfig();

if (process.env.MIGRATE_ON_START === 'true') {
  const orm = await MikroORM.init(createOrmConfig({ databaseUrl: config.database.url }));
  await orm.migrator.up();
  await orm.close(true);
}

const container = await createContainer(config);
const { logger } = container;
const stops: Array<() => Promise<void>> = [];

if (config.roles.has('api')) {
  const app = await createHttpApp(container);
  await app.listen(config.http.port);
  stops.push(() => app.close());
  logger.info('http api listening', { port: config.http.port });
}

stops.push(...startBackgroundComponents(container));
logger.info('process started', { roles: [...config.roles] });

/**
 * SIGTERM (deploy, autoscaling): para de aceitar trabalho novo, termina o que
 * está em andamento (ou devolve as mensagens à fila) e só então fecha o banco.
 */
let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('shutdown started', { signal });
  const force = setTimeout(() => {
    logger.error('shutdown timed out, forcing exit', { signal });
    process.exit(1);
  }, config.consumer.shutdownTimeoutMs + 5_000);

  for (const stop of stops.reverse()) {
    try {
      await stop();
    } catch (error) {
      logger.error('error while stopping component', { err: String(error) });
    }
  }
  await container.close();
  clearTimeout(force);
  logger.info('shutdown complete', { signal });
  process.exit(0);
}

process.once('SIGTERM', () => void shutdown('SIGTERM'));
process.once('SIGINT', () => void shutdown('SIGINT'));
