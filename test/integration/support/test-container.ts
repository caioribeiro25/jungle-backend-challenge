import 'reflect-metadata';
import type { AddressInfo } from 'node:net';
import { noopLogger } from '../../../src/application/ports/observability';
import { createContainer, type Container } from '../../../src/composition';
import { loadConfig, type AppConfig } from '../../../src/config';
import { createHttpApp } from '../../../src/interface/http/http-app';
import { TEST_DATABASE_URL } from './database';

export function testConfig(env: Record<string, string> = {}): AppConfig {
  return loadConfig({ DATABASE_URL: TEST_DATABASE_URL, DATABASE_POOL_SIZE: '20', LOG_LEVEL: 'silent', ...env });
}

export async function createTestContainer(env: Record<string, string> = {}): Promise<Container> {
  return createContainer(testConfig(env), { logger: noopLogger });
}

/** Sobe a API Nest real numa porta livre. */
export async function startTestApi(container: Container) {
  const app = await createHttpApp(container);
  await app.listen(0);
  const { port } = app.getHttpServer().address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  const request = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    let json: any;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = text;
    }
    return { status: response.status, body: json, headers: response.headers };
  };

  return { app, baseUrl, request, close: () => app.close() };
}
