/**
 * Configuração por variáveis de ambiente (12-factor). Valores padrão
 * apontam para o docker-compose local.
 */

export type Role = 'api' | 'consumer' | 'outbox' | 'pending-reference';
const ALL_ROLES: readonly Role[] = ['api', 'consumer', 'outbox', 'pending-reference'];

export interface BackoffConfig {
  baseDelayMs: number;
  maxDelayMs: number;
  maxAttempts: number;
}

export interface AppConfig {
  /** Quais componentes este processo roda. Permite escalar API e workers separadamente. */
  roles: ReadonlySet<Role>;
  logLevel: string;
  http: { port: number };
  database: { url: string; poolSize: number; lockTimeoutMs: number };
  sqs: {
    endpoint: string | undefined;
    region: string;
    wagerQueueUrl: string;
    wagerDlqUrl: string;
    eventsQueueUrl: string;
  };
  consumer: {
    name: string;
    waitTimeSeconds: number;
    maxMessages: number;
    /** Tentativas antes de desistir de um erro transitório (deve ser < maxReceiveCount da fila). */
    maxReceiveCount: number;
    retryBackoff: BackoffConfig;
    /** Sobrescreve o VisibilityTimeout da fila; ausente = o configurado na fila. */
    visibilityTimeoutSeconds: number | undefined;
    shutdownTimeoutMs: number;
  };
  outbox: { batchSize: number; pollIntervalMs: number; retryBackoff: BackoffConfig };
  pendingReference: { batchSize: number; pollIntervalMs: number; retryBackoff: BackoffConfig };
}

type Env = Record<string, string | undefined>;

const int = (env: Env, key: string, fallback: number): number => {
  const raw = env[key];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value)) throw new Error(`Environment variable ${key} must be an integer`);
  return value;
};

const str = (env: Env, key: string, fallback: string): string => env[key] || fallback;

function parseRoles(raw: string | undefined): ReadonlySet<Role> {
  if (!raw || raw === 'all') return new Set(ALL_ROLES);
  const roles = raw.split(',').map((r) => r.trim()) as Role[];
  for (const role of roles) {
    if (!ALL_ROLES.includes(role)) throw new Error(`Unknown role "${role}" in ROLES`);
  }
  return new Set(roles);
}

export function loadConfig(env: Env = process.env): AppConfig {
  const sqsEndpoint = env.SQS_ENDPOINT ?? 'http://localhost:4566';
  const queueBase = `${sqsEndpoint}/000000000000`;
  return {
    roles: parseRoles(env.ROLES),
    logLevel: str(env, 'LOG_LEVEL', 'info'),
    http: { port: int(env, 'PORT', 3000) },
    database: {
      url: str(env, 'DATABASE_URL', 'postgres://wagering:wagering@localhost:5432/wagering'),
      poolSize: int(env, 'DATABASE_POOL_SIZE', 10),
      lockTimeoutMs: int(env, 'DATABASE_LOCK_TIMEOUT_MS', 5_000),
    },
    sqs: {
      endpoint: sqsEndpoint || undefined,
      region: str(env, 'AWS_REGION', 'us-east-1'),
      wagerQueueUrl: str(env, 'SQS_WAGER_QUEUE_URL', `${queueBase}/wager-transactions.fifo`),
      wagerDlqUrl: str(env, 'SQS_WAGER_DLQ_URL', `${queueBase}/wager-transactions-dlq.fifo`),
      eventsQueueUrl: str(env, 'SQS_EVENTS_QUEUE_URL', `${queueBase}/wagering-events.fifo`),
    },
    consumer: {
      name: str(env, 'CONSUMER_NAME', 'wager-transactions-consumer'),
      waitTimeSeconds: int(env, 'CONSUMER_WAIT_TIME_SECONDS', 10),
      maxMessages: int(env, 'CONSUMER_MAX_MESSAGES', 10),
      maxReceiveCount: int(env, 'CONSUMER_MAX_RECEIVE_COUNT', 5),
      retryBackoff: {
        baseDelayMs: int(env, 'CONSUMER_RETRY_BASE_MS', 1_000),
        maxDelayMs: int(env, 'CONSUMER_RETRY_MAX_MS', 60_000),
        maxAttempts: int(env, 'CONSUMER_MAX_RECEIVE_COUNT', 5),
      },
      visibilityTimeoutSeconds: env.CONSUMER_VISIBILITY_TIMEOUT_SECONDS
        ? int(env, 'CONSUMER_VISIBILITY_TIMEOUT_SECONDS', 30)
        : undefined,
      shutdownTimeoutMs: int(env, 'CONSUMER_SHUTDOWN_TIMEOUT_MS', 20_000),
    },
    outbox: {
      batchSize: int(env, 'OUTBOX_BATCH_SIZE', 50),
      pollIntervalMs: int(env, 'OUTBOX_POLL_INTERVAL_MS', 500),
      retryBackoff: {
        baseDelayMs: int(env, 'OUTBOX_RETRY_BASE_MS', 1_000),
        maxDelayMs: int(env, 'OUTBOX_RETRY_MAX_MS', 60_000),
        // A outbox nunca desiste; o valor só existe porque o backoff exige um teto de tentativas.
        maxAttempts: Number.MAX_SAFE_INTEGER,
      },
    },
    pendingReference: {
      batchSize: int(env, 'PENDING_REFERENCE_BATCH_SIZE', 50),
      pollIntervalMs: int(env, 'PENDING_REFERENCE_POLL_INTERVAL_MS', 1_000),
      // base 1 s, teto 5 min, 10 tentativas ≈ 13,5 min até REFERENCE_NOT_FOUND (ver ARCHITECTURE.md).
      retryBackoff: {
        baseDelayMs: int(env, 'PENDING_REFERENCE_RETRY_BASE_MS', 1_000),
        maxDelayMs: int(env, 'PENDING_REFERENCE_RETRY_MAX_MS', 300_000),
        maxAttempts: int(env, 'PENDING_REFERENCE_MAX_ATTEMPTS', 10),
      },
    },
  };
}
