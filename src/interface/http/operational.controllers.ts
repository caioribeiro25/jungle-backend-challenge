import { Controller, Get, Inject, Res } from '@nestjs/common';
import type { HttpResponse } from './http-types';

/** Verifica uma dependência externa. Lança se ela estiver indisponível. */
export interface HealthIndicator {
  readonly name: string;
  check(): Promise<void>;
}

export const HEALTH_INDICATORS = Symbol('HealthIndicators');
export const METRICS_REGISTRY = Symbol('MetricsRegistry');

export interface MetricsRegistry {
  contentType: string;
  metrics(): Promise<string>;
}

const CHECK_TIMEOUT_MS = 2_000;

function withTimeout(promise: Promise<void>, ms: number): Promise<void> {
  return Promise.race([
    promise,
    new Promise<void>((_, reject) => setTimeout(() => reject(new Error(`timeout after ${ms}ms`)), ms)),
  ]);
}

/**
 * Health checks SEM autenticação (seção 2):
 * - /health/live:  o processo está vivo e respondendo (não olha dependências —
 *   se olhasse, um Postgres fora do ar faria o orquestrador reiniciar todas
 *   as instâncias sem necessidade);
 * - /health/ready: PostgreSQL e SQS alcançáveis — pode receber tráfego?
 */
@Controller('health')
export class HealthController {
  constructor(@Inject(HEALTH_INDICATORS) private readonly indicators: HealthIndicator[]) {}

  @Get('live')
  live() {
    return { status: 'ok' };
  }

  @Get('ready')
  async ready(@Res({ passthrough: true }) response: HttpResponse) {
    const results = await Promise.all(
      this.indicators.map(async (indicator) => {
        try {
          await withTimeout(indicator.check(), CHECK_TIMEOUT_MS);
          return [indicator.name, 'up'] as const;
        } catch {
          return [indicator.name, 'down'] as const;
        }
      }),
    );
    const healthy = results.every(([, state]) => state === 'up');
    response.status(healthy ? 200 : 503);
    return { status: healthy ? 'ok' : 'unavailable', checks: Object.fromEntries(results) };
  }
}

@Controller('metrics')
export class MetricsController {
  constructor(@Inject(METRICS_REGISTRY) private readonly registry: MetricsRegistry) {}

  @Get()
  async metrics(@Res() response: HttpResponse): Promise<void> {
    response.setHeader('Content-Type', this.registry.contentType);
    response.send(await this.registry.metrics());
  }
}
