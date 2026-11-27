import { type CanActivate, type ExecutionContext, Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import type { HttpRequest } from './http-types';

/**
 * PONTO DE EXTENSÃO DE AUTENTICAÇÃO (seção 2 do enunciado).
 *
 * Decisão: autenticação não foi implementada neste desafio (não vale pontos
 * e não deve competir com correção financeira). O desenho previsto está no
 * ARCHITECTURE.md: Keycloak com OAuth2 client credentials, um client por
 * provedor; o guard valida o JWT (assinatura via JWKS, `iss`, `aud`, `exp`)
 * e extrai o providerId do token, que precisa ser igual ao `providerId` do body.
 *
 * Para ligar: implementar ProviderIdentityPort com a validação do JWT e
 * registrá-lo no lugar do NoopProviderIdentity. Nenhum controller muda.
 */
export interface ProviderIdentity {
  /** Provedor autenticado; `undefined` = sem restrição (modo no-op). */
  providerId: string | undefined;
}

export interface ProviderIdentityPort {
  /** Lança se a credencial for inválida. */
  authenticate(request: HttpRequest): Promise<ProviderIdentity>;
}

export const PROVIDER_IDENTITY = Symbol('ProviderIdentityPort');

/** Implementação atual: aceita tudo e não restringe provedor. */
export class NoopProviderIdentity implements ProviderIdentityPort {
  async authenticate(): Promise<ProviderIdentity> {
    return { providerId: undefined };
  }
}

@Injectable()
export class ProviderAuthGuard implements CanActivate {
  constructor(@Inject(PROVIDER_IDENTITY) private readonly identity: ProviderIdentityPort) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<HttpRequest>();
    try {
      const { providerId } = await this.identity.authenticate(request);
      if (providerId !== undefined) request.providerId = providerId;
      return true;
    } catch {
      throw new UnauthorizedException();
    }
  }
}
