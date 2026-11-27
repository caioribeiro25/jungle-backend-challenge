import { ConnectionException, DriverException, UniqueConstraintViolationException } from '@mikro-orm/core';
import type { MikroORM } from '@mikro-orm/postgresql';
import { ConcurrencyConflictError, TransientInfrastructureError } from '../../application/errors';
import { noopMetrics, type WageringMetrics } from '../../application/ports/observability';
import type { TransactionManager, UnitOfWork } from '../../application/ports/unit-of-work';
import { MikroOrmUnitOfWork } from './mikro-orm-repositories';

export interface TransactionManagerOptions {
  /**
   * Quanto uma transação espera por um lock (ex.: wallet muito disputada)
   * antes de desistir com erro transitório. Sem isso, uma wallet "quente"
   * poderia acumular requisições esperando indefinidamente.
   */
  lockTimeoutMs: number;
  metrics?: WageringMetrics;
}

/**
 * SQLSTATEs do Postgres que indicam falha TRANSITÓRIA: nada foi gravado e
 * repetir a operação é seguro.
 */
const TRANSIENT_SQLSTATES = new Set([
  '40001', // serialization_failure
  '40P01', // deadlock_detected
  '55P03', // lock_not_available (lock_timeout)
  '57014', // query_canceled (statement_timeout)
  '57P01', // admin_shutdown
  '53300', // too_many_connections
]);

export class MikroOrmTransactionManager implements TransactionManager {
  constructor(
    private readonly orm: MikroORM,
    private readonly options: TransactionManagerOptions,
  ) {}

  async run<T>(work: (uow: UnitOfWork) => Promise<T>): Promise<T> {
    try {
      // fork(): EntityManager novo por operação → Identity Map isolado.
      // transactional(): BEGIN … flush … COMMIT (ou ROLLBACK se lançar).
      return await this.orm.em.fork().transactional(async (em) => {
        await em.execute(`SET LOCAL lock_timeout = ${Math.trunc(this.options.lockTimeoutMs)}`);
        return work(new MikroOrmUnitOfWork(em));
      });
    } catch (error) {
      throw translate(error, this.options.metrics ?? noopMetrics);
    }
  }
}

function translate(error: unknown, metrics: WageringMetrics): unknown {
  if (error instanceof UniqueConstraintViolationException) {
    metrics.recordLockConflict('write_conflict');
    return new ConcurrencyConflictError((error as { constraint?: string }).constraint);
  }
  if (error instanceof ConnectionException) {
    return new TransientInfrastructureError('database connection failed', { cause: error });
  }
  if (error instanceof DriverException) {
    const sqlState = error.code ?? error.sqlState;
    if (sqlState === '55P03') metrics.recordLockConflict('lock_timeout');
    if (sqlState === '40P01') metrics.recordLockConflict('deadlock');
    if (sqlState && (TRANSIENT_SQLSTATES.has(sqlState) || sqlState.startsWith('08'))) {
      return new TransientInfrastructureError(`database error ${sqlState}`, { cause: error });
    }
  }
  if (isNetworkError(error)) {
    return new TransientInfrastructureError('database unreachable', { cause: error });
  }
  // Erros de domínio, da aplicação e bugs (ex.: CHECK violado) seguem como estão.
  return error;
}

function isNetworkError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE'].includes(code);
}
