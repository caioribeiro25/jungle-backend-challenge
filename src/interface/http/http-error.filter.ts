import { type ArgumentsHost, Catch, type ExceptionFilter } from '@nestjs/common';
import type { Logger } from '../../application/ports/observability';
import { toHttpError } from './error-mapping';
import type { HttpRequest, HttpResponse } from './http-types';

/** Converte qualquer erro em `{ error: { code, message } }` com o status da tabela. */
@Catch()
export class HttpErrorFilter implements ExceptionFilter {
  constructor(private readonly logger: Logger) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const response = http.getResponse<HttpResponse>();
    const request = http.getRequest<HttpRequest>();
    const mapped = toHttpError(exception);

    if (mapped.status >= 500 && !mapped.retryable) {
      this.logger.error('unhandled error', {
        correlationId: request.correlationId,
        route: request.route?.path,
        err: exception instanceof Error ? { name: exception.name, message: exception.message, stack: exception.stack } : String(exception),
      });
    }
    if (mapped.retryable) response.setHeader('Retry-After', '1');

    response.status(mapped.status).json({ error: { code: mapped.code, message: mapped.message } });
  }
}
