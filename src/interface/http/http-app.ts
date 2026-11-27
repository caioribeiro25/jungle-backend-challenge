import { randomUUID } from 'node:crypto';
import { type INestApplication, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { LOGGER, METRICS } from '../../application/ports/observability';
import { WageringQueries } from '../../application/queries/wagering-queries';
import { SubmitWagerTransactionUseCase } from '../../application/wagering/submit-wager-transaction.use-case';
import { CreateWalletUseCase } from '../../application/wallets/create-wallet.use-case';
import type { Container } from '../../composition';
import { NoopProviderIdentity, PROVIDER_IDENTITY, ProviderAuthGuard } from './auth';
import { WageringController, WalletsController } from './controllers';
import { HttpErrorFilter } from './http-error.filter';
import type { HttpRequest, HttpResponse } from './http-types';
import { HEALTH_INDICATORS, HealthController, METRICS_REGISTRY, MetricsController } from './operational.controllers';

const CORRELATION_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * Monta a aplicação Nest a partir do container. O Nest cuida só do HTTP
 * (rotas, guard, filtro de erro); os objetos vêm prontos da composição.
 */
export async function createHttpApp(container: Container): Promise<INestApplication> {
  @Module({
    controllers: [WageringController, WalletsController, HealthController, MetricsController],
    providers: [
      { provide: SubmitWagerTransactionUseCase, useValue: container.submitTransaction },
      { provide: CreateWalletUseCase, useValue: container.createWallet },
      { provide: WageringQueries, useValue: container.queries },
      { provide: METRICS, useValue: container.metrics },
      { provide: LOGGER, useValue: container.logger },
      { provide: METRICS_REGISTRY, useValue: container.metrics.registry },
      { provide: HEALTH_INDICATORS, useValue: container.healthIndicators },
      { provide: PROVIDER_IDENTITY, useValue: new NoopProviderIdentity() },
      ProviderAuthGuard,
    ],
  })
  class HttpModule {}

  const app = await NestFactory.create(HttpModule, { logger: false });
  app.use(requestLogging(container));
  app.useGlobalFilters(new HttpErrorFilter(container.logger));
  return app;
}

/**
 * Correlation id (do header x-correlation-id ou gerado) + um log JSON por
 * requisição. Loga identificadores e status — nunca o corpo nem valores.
 */
function requestLogging(container: Container) {
  return (request: HttpRequest, response: HttpResponse, next: () => void) => {
    const header = request.headers['x-correlation-id'];
    const correlationId = typeof header === 'string' && CORRELATION_ID.test(header) ? header : randomUUID();
    request.correlationId = correlationId;
    response.setHeader('x-correlation-id', correlationId);

    const startedAt = performance.now();
    response.on('finish', () => {
      const path = request.originalUrl.split('?')[0];
      if (path?.startsWith('/health') || path === '/metrics') return;
      container.logger.info('http request', {
        correlationId,
        method: request.method,
        path,
        status: response.statusCode,
        durationMs: Math.round(performance.now() - startedAt),
      });
    });
    next();
  };
}
