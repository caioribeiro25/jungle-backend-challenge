import { createServer } from 'node:net';
import type { Subprocess } from 'bun';
import { TEST_DATABASE_URL } from './database';

export interface Instance {
  name: string;
  port: number;
  baseUrl: string;
  process: Subprocess;
  output: string[];
}

/**
 * Sobe uma instância REAL da aplicação (outro processo do sistema operacional,
 * com seu próprio pool de conexões e seu próprio estado em memória),
 * exatamente como em produção: `bun run src/main.ts`.
 */
/** Pede ao sistema operacional uma porta livre (porta 0 = "escolha você"). */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => (typeof address === 'object' && address ? resolve(address.port) : reject(new Error('no port'))));
    });
  });
}

export async function spawnInstance(name: string, env: Record<string, string>): Promise<Instance> {
  const port = await freePort();
  const output: string[] = [];
  const child = Bun.spawn([process.execPath, 'run', 'src/main.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      DATABASE_URL: TEST_DATABASE_URL,
      DATABASE_POOL_SIZE: '8',
      PORT: String(port),
      ROLES: 'all',
      LOG_LEVEL: 'warn',
      ...env,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  collect(child.stdout, output);
  collect(child.stderr, output);

  const instance = { name, port, baseUrl: `http://127.0.0.1:${port}`, process: child, output };
  await waitUntilReady(instance);
  return instance;
}

async function collect(stream: ReadableStream<Uint8Array> | undefined, sink: string[]) {
  if (!stream) return;
  const decoder = new TextDecoder();
  for await (const chunk of stream) sink.push(decoder.decode(chunk));
}

async function waitUntilReady(instance: Instance, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(instance)) {
      throw new Error(`${instance.name} exited early:\n${instance.output.join('')}`);
    }
    try {
      const res = await fetch(`${instance.baseUrl}/health/ready`);
      if (res.status === 200) return;
    } catch {
      // ainda subindo
    }
    await Bun.sleep(200);
  }
  throw new Error(`${instance.name} did not become ready:\n${instance.output.join('')}`);
}

/** Morto por sinal: o Bun deixa exitCode = null e preenche signalCode. */
export function isAlive(instance: Instance): boolean {
  return instance.process.exitCode === null && instance.process.signalCode === null;
}

/** Mata o processo SEM chance de limpeza (equivale a queda de máquina / OOM kill). */
export async function killHard(instance: Instance) {
  instance.process.kill('SIGKILL');
  await instance.process.exited;
}

export async function stopAll(instances: Instance[]) {
  for (const instance of instances) {
    if (isAlive(instance)) instance.process.kill('SIGKILL');
  }
  await Promise.all(instances.map((i) => i.process.exited));
}
