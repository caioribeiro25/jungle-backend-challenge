import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { IdempotencyConflictError } from '../../application/errors';
import type { RequestContext } from '../../application/events/wagering-event-recorder';
import { LOGGER, type Logger, METRICS, type WageringMetrics } from '../../application/ports/observability';
import { WageringQueries } from '../../application/queries/wagering-queries';
import { InvalidRequestError } from '../../application/shared/input-guards';
import { parseCreateWallet, parseSubmitTransaction } from '../../application/wagering/parse-command';
import { SubmitWagerTransactionUseCase } from '../../application/wagering/submit-wager-transaction.use-case';
import type { WagerTransactionResult } from '../../application/wagering/wager-transaction-command';
import { CreateWalletUseCase } from '../../application/wallets/create-wallet.use-case';
import { WagerTransactionStatus } from '../../domain/wagering/wager-transaction-status';
import { ProviderAuthGuard } from './auth';
import type { HttpRequest, HttpResponse } from './http-types';

/**
 * Status HTTP de um RESULTADO de transação (não de erro):
 * - PROCESSED          → 200
 * - PENDING_REFERENCE  → 202 Accepted (aceita, processamento pendente)
 * - REJECTED           → 422 (rejeitada por regra de negócio; ver failureCode)
 * - FAILED             → 422 (erro permanente de infraestrutura, definitivo para esta key;
 *                         failureCode PERMANENT_INFRASTRUCTURE_FAILURE — reenviar não adianta)
 * O replay devolve o mesmo status da resposta original.
 */
export function statusForResult(result: WagerTransactionResult): number {
  switch (result.status) {
    case WagerTransactionStatus.Processed:
      return 200;
    case WagerTransactionStatus.PendingReference:
    case WagerTransactionStatus.Pending:
      return 202;
    default:
      return 422;
  }
}

const requestContext = (request: HttpRequest): RequestContext => ({
  correlationId: request.correlationId ?? 'unknown',
});

@Controller()
@UseGuards(ProviderAuthGuard)
export class WageringController {
  constructor(
    @Inject(SubmitWagerTransactionUseCase) private readonly submit: SubmitWagerTransactionUseCase,
    @Inject(WageringQueries) private readonly queries: WageringQueries,
    @Inject(METRICS) private readonly metrics: WageringMetrics,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {}

  @Post('wagering/transactions')
  async submitTransaction(
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() body: unknown,
    @Req() request: HttpRequest,
    @Res({ passthrough: true }) response: HttpResponse,
  ): Promise<WagerTransactionResult> {
    const command = parseSubmitTransaction(body, idempotencyKey);
    if (request.providerId !== undefined && request.providerId !== command.providerId) {
      throw new ForbiddenException('providerId does not match the authenticated provider');
    }

    const log = this.logger.child({
      correlationId: request.correlationId,
      walletId: command.walletId,
      providerId: command.providerId,
      externalTransactionId: command.externalTransactionId,
      kind: command.kind,
    });
    const startedAt = performance.now();
    try {
      const result = await this.submit.execute(command, requestContext(request));
      if (result.idempotentReplay) this.metrics.recordIdempotentReplay('http');
      else this.metrics.recordTransaction('http', command.kind, result.status, (performance.now() - startedAt) / 1000);
      log.info('wager transaction submitted', {
        transactionId: result.transactionId,
        status: result.status,
        failureCode: result.failureCode,
        idempotentReplay: result.idempotentReplay,
      });
      response.status(statusForResult(result));
      return result;
    } catch (error) {
      if (error instanceof IdempotencyConflictError) this.metrics.recordIdempotencyConflict('http');
      log.warn('wager transaction not accepted', { errorCode: (error as { code?: string }).code ?? 'UNKNOWN' });
      throw error;
    }
  }

  @Get('wagering/transactions/:transactionId')
  getTransaction(@Param('transactionId') transactionId: string) {
    return this.queries.getTransaction(transactionId);
  }

  @Get('providers/:providerId/wagering/transactions/:externalTransactionId')
  getByExternalId(
    @Param('providerId') providerId: string,
    @Param('externalTransactionId') externalTransactionId: string,
  ) {
    return this.queries.getTransactionByExternalId(providerId, externalTransactionId);
  }
}

@Controller('wallets')
@UseGuards(ProviderAuthGuard)
export class WalletsController {
  constructor(
    @Inject(CreateWalletUseCase) private readonly createWallet: CreateWalletUseCase,
    @Inject(WageringQueries) private readonly queries: WageringQueries,
  ) {}

  @Post()
  @HttpCode(201)
  create(@Body() body: unknown, @Req() request: HttpRequest) {
    return this.createWallet.execute(parseCreateWallet(body), requestContext(request));
  }

  @Get(':walletId')
  get(@Param('walletId') walletId: string) {
    return this.queries.getWallet(walletId);
  }

  @Get(':walletId/ledger')
  ledger(
    @Param('walletId') walletId: string,
    @Query('cursor') cursor: string | undefined,
    @Query('limit') limit: string | undefined,
  ) {
    return this.queries.getLedger(walletId, {
      ...(cursor ? { cursor } : {}),
      ...(limit !== undefined ? { limit: parseLimit(limit) } : {}),
    });
  }

  @Post(':walletId/reconciliation')
  @HttpCode(200)
  reconcile(@Param('walletId') walletId: string) {
    return this.queries.reconcile(walletId);
  }
}

function parseLimit(raw: string): number {
  if (!/^\d+$/.test(raw)) throw new InvalidRequestError('limit must be a positive integer');
  return Number(raw);
}
