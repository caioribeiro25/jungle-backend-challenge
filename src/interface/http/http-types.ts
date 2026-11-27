/**
 * Formas mínimas de request/response do Express que usamos — evita depender
 * dos tipos completos do Express na camada HTTP.
 */
export interface HttpRequest {
  method: string;
  originalUrl: string;
  headers: Record<string, string | string[] | undefined>;
  route?: { path?: string };
  correlationId?: string;
  providerId?: string;
}

export interface HttpResponse {
  statusCode: number;
  status(code: number): HttpResponse;
  json(body: unknown): void;
  send(body: unknown): void;
  setHeader(name: string, value: string): void;
  on(event: 'finish', listener: () => void): void;
}
