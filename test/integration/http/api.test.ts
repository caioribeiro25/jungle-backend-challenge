import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { Container } from '../../../src/composition';
import { createTestPool, resetTestDatabase } from '../support/database';
import { findInconsistentWallets } from '../support/invariants';
import { createTestContainer, startTestApi } from '../support/test-container';

let container: Container;
let api: Awaited<ReturnType<typeof startTestApi>>;
let pool: pg.Pool;

beforeAll(async () => {
  await resetTestDatabase();
  container = await createTestContainer();
  api = await startTestApi(container);
  pool = createTestPool();
});

afterAll(async () => {
  await api.close();
  await container.close();
  await pool.end();
});

async function createWallet(amount = '1000.00') {
  const playerId = randomUUID();
  const res = await api.request('POST', '/wallets', { playerId, initialBalance: { amount, currency: 'BRL' } });
  expect(res.status).toBe(201);
  return { walletId: res.body.id as string, playerId };
}

function transaction(walletId: string, playerId: string, overrides: Record<string, unknown> = {}) {
  const externalTransactionId = (overrides.externalTransactionId as string) ?? `tx-${randomUUID()}`;
  return {
    body: {
      providerId: 'provider-a',
      externalTransactionId,
      playerId,
      walletId,
      roundId: 'round-987',
      gameId: 'fortune-chimp',
      kind: 'BET',
      money: { amount: '25.00', currency: 'BRL' },
      ...overrides,
    },
    headers: { 'Idempotency-Key': `provider-a:${externalTransactionId}` },
  };
}

const submit = (t: ReturnType<typeof transaction>) => api.request('POST', '/wagering/transactions', t.body, t.headers);

describe('POST /wallets', () => {
  test('201 com o contrato do enunciado', async () => {
    const playerId = randomUUID();
    const res = await api.request('POST', '/wallets', { playerId, initialBalance: { amount: '1000.00', currency: 'BRL' } });
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ id: expect.any(String), playerId, balance: { amount: '1000.00', currency: 'BRL' }, version: 1 });
    expect(res.headers.get('x-correlation-id')).toBeTruthy();
  });

  test('409 WALLET_ALREADY_EXISTS para player + moeda duplicados', async () => {
    const { playerId } = await createWallet();
    const res = await api.request('POST', '/wallets', { playerId, initialBalance: { amount: '1.00', currency: 'BRL' } });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('WALLET_ALREADY_EXISTS');
  });

  test.each([
    ['valor com 1 casa', { amount: '10.5', currency: 'BRL' }, 'INVALID_MONEY'],
    ['valor como number', { amount: 10, currency: 'BRL' }, 'INVALID_REQUEST'],
    ['notação científica', { amount: '1e3', currency: 'BRL' }, 'INVALID_MONEY'],
  ])('400 para %s', async (_label, initialBalance, code) => {
    const res = await api.request('POST', '/wallets', { playerId: randomUUID(), initialBalance });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe(code);
  });

  test('400 para JSON malformado', async () => {
    const res = await api.request('POST', '/wallets', '{"playerId": ');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_REQUEST');
  });
});

describe('POST /wagering/transactions — status HTTP distintos por situação', () => {
  test('200 PROCESSED com saldo', async () => {
    const { walletId, playerId } = await createWallet();
    const res = await submit(transaction(walletId, playerId));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      transactionId: expect.any(String),
      status: 'PROCESSED',
      balance: { amount: '975.00', currency: 'BRL' },
      idempotentReplay: false,
    });
  });

  test('replay: mesma resposta e mesmo status, idempotentReplay true', async () => {
    const { walletId, playerId } = await createWallet();
    const t = transaction(walletId, playerId);
    const first = await submit(t);
    const replay = await submit(t);
    expect(replay.status).toBe(first.status);
    expect(replay.body).toEqual({ ...first.body, idempotentReplay: true });
  });

  test('409 IDEMPOTENCY_CONFLICT: mesma key, payload diferente', async () => {
    const { walletId, playerId } = await createWallet();
    const t = transaction(walletId, playerId);
    await submit(t);
    const res = await api.request('POST', '/wagering/transactions', { ...t.body, money: { amount: '30.00', currency: 'BRL' } }, t.headers);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  test('422 rejeição de negócio com failureCode (persistida)', async () => {
    const { walletId, playerId } = await createWallet('10.00');
    const res = await submit(transaction(walletId, playerId, { money: { amount: '50.00', currency: 'BRL' } }));
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ status: 'REJECTED', failureCode: 'INSUFFICIENT_FUNDS', balance: { amount: '10.00' } });
  });

  test('202 aceite com processamento pendente (referência ainda não chegou)', async () => {
    const { walletId, playerId } = await createWallet();
    const res = await submit(transaction(walletId, playerId, { kind: 'REFUND', referenceExternalTransactionId: 'bet-futura' }));
    expect(res.status).toBe(202);
    expect(res.body.status).toBe('PENDING_REFERENCE');
  });

  test('400 sem Idempotency-Key', async () => {
    const { walletId, playerId } = await createWallet();
    const res = await api.request('POST', '/wagering/transactions', transaction(walletId, playerId).body);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_REQUEST');
  });

  test.each([
    ['kind OPENING (interno)', { kind: 'OPENING' }],
    ['kind desconhecido', { kind: 'JACKPOT' }],
    ['REFUND sem referência', { kind: 'REFUND' }],
    ['valor negativo', { money: { amount: '-1.00', currency: 'BRL' } }],
    ['walletId não-UUID', { walletId: 'abc' }],
  ])('400 para %s', async (_label, overrides) => {
    const { walletId, playerId } = await createWallet();
    const res = await submit(transaction(walletId, playerId, overrides));
    expect(res.status).toBe(400);
  });

  test('404 wallet inexistente', async () => {
    const res = await submit(transaction(randomUUID(), randomUUID()));
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('WALLET_NOT_FOUND');
  });

  test('422 moeda diferente da wallet (não persistida)', async () => {
    const { walletId, playerId } = await createWallet();
    const res = await submit(transaction(walletId, playerId, { money: { amount: '1.00', currency: 'USD' } }));
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('CURRENCY_MISMATCH');
  });
});

describe('consultas', () => {
  test('GET /wallets/:id', async () => {
    const { walletId, playerId } = await createWallet('100.00');
    await submit(transaction(walletId, playerId));
    const res = await api.request('GET', `/wallets/${walletId}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: walletId, playerId, balance: { amount: '75.00', currency: 'BRL' }, version: 2 });
  });

  test('GET transação por id interno e por id externo do provedor', async () => {
    const { walletId, playerId } = await createWallet();
    const t = transaction(walletId, playerId);
    const { body } = await submit(t);

    const byId = await api.request('GET', `/wagering/transactions/${body.transactionId}`);
    expect(byId.status).toBe(200);
    expect(byId.body).toMatchObject({ id: body.transactionId, kind: 'BET', status: 'PROCESSED', money: { amount: '25.00', currency: 'BRL' } });

    const byExternal = await api.request('GET', `/providers/provider-a/wagering/transactions/${t.body.externalTransactionId}`);
    expect(byExternal.body.id).toBe(body.transactionId);

    expect((await api.request('GET', `/wagering/transactions/${randomUUID()}`)).status).toBe(404);
  });

  test('GET ledger: paginação por cursor estável e opaco', async () => {
    const { walletId, playerId } = await createWallet('100.00');
    for (let i = 0; i < 4; i++) await submit(transaction(walletId, playerId, { money: { amount: '1.00', currency: 'BRL' } }));

    const page1 = await api.request('GET', `/wallets/${walletId}/ledger?limit=2`);
    expect(page1.status).toBe(200);
    expect(page1.body.items.map((e: { walletVersion: number }) => e.walletVersion)).toEqual([1, 2]);
    expect(page1.body.nextCursor).toEqual(expect.any(String));

    // Um lançamento novo entre as páginas não desloca a paginação.
    await submit(transaction(walletId, playerId, { money: { amount: '1.00', currency: 'BRL' } }));

    const page2 = await api.request('GET', `/wallets/${walletId}/ledger?limit=2&cursor=${page1.body.nextCursor}`);
    expect(page2.body.items.map((e: { walletVersion: number }) => e.walletVersion)).toEqual([3, 4]);
    const page3 = await api.request('GET', `/wallets/${walletId}/ledger?limit=2&cursor=${page2.body.nextCursor}`);
    expect(page3.body.items.map((e: { walletVersion: number }) => e.walletVersion)).toEqual([5, 6]);
    expect(page3.body.nextCursor).toBeNull();
  });

  test('ledger: cursor inválido e limit fora da faixa → 400', async () => {
    const { walletId } = await createWallet();
    expect((await api.request('GET', `/wallets/${walletId}/ledger?cursor=lixo`)).status).toBe(400);
    expect((await api.request('GET', `/wallets/${walletId}/ledger?limit=0`)).status).toBe(400);
    expect((await api.request('GET', `/wallets/${walletId}/ledger?limit=999`)).status).toBe(400);
  });
});

describe('POST /wallets/:id/reconciliation', () => {
  test('consistente', async () => {
    const { walletId, playerId } = await createWallet('1000.00');
    await submit(transaction(walletId, playerId));
    const res = await api.request('POST', `/wallets/${walletId}/reconciliation`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      walletId,
      storedBalance: { amount: '975.00', currency: 'BRL' },
      calculatedBalance: { amount: '975.00', currency: 'BRL' },
      difference: { amount: '0.00', currency: 'BRL' },
      consistent: true,
      checkedEntries: 2,
    });
  });

  test('divergência é sinalizada, contabilizada em métrica e NÃO corrigida', async () => {
    const { walletId } = await createWallet('100.00');
    // Simula corrupção por fora da aplicação: desliga os triggers e altera o saldo.
    await pool.query('ALTER TABLE wallets DISABLE TRIGGER ALL');
    try {
      await pool.query("UPDATE wallets SET balance = '90.00' WHERE id = $1", [walletId]);
    } finally {
      await pool.query('ALTER TABLE wallets ENABLE TRIGGER ALL');
    }

    const res = await api.request('POST', `/wallets/${walletId}/reconciliation`);
    expect(res.body).toMatchObject({
      storedBalance: { amount: '90.00' },
      calculatedBalance: { amount: '100.00' },
      difference: { amount: '-10.00' },
      consistent: false,
    });
    // Não corrigiu:
    expect((await api.request('GET', `/wallets/${walletId}`)).body.balance.amount).toBe('90.00');
    // Contabilizou:
    const metrics = await api.request('GET', '/metrics');
    expect(metrics.body).toContain('wagering_reconciliations_total{result="divergent"} 1');

    // Restaura para não afetar a invariante dos outros testes.
    await pool.query('ALTER TABLE wallets DISABLE TRIGGER ALL');
    await pool.query("UPDATE wallets SET balance = '100.00' WHERE id = $1", [walletId]);
    await pool.query('ALTER TABLE wallets ENABLE TRIGGER ALL');
    expect(await findInconsistentWallets(pool)).toEqual([]);
  });
});

describe('operacional', () => {
  test('GET /health/live e /health/ready (Postgres e SQS no ar)', async () => {
    expect(await api.request('GET', '/health/live')).toMatchObject({ status: 200, body: { status: 'ok' } });
    expect(await api.request('GET', '/health/ready')).toMatchObject({
      status: 200,
      body: { status: 'ok', checks: { database: 'up', sqs: 'up' } },
    });
  });

  test('GET /metrics expõe contadores de transação e latência', async () => {
    const res = await api.request('GET', '/metrics');
    expect(res.status).toBe(200);
    expect(res.body).toContain('wagering_transactions_total{channel="http",kind="BET",status="PROCESSED"}');
    expect(res.body).toContain('wagering_processing_duration_seconds_bucket');
    expect(res.body).toContain('wagering_idempotent_replays_total{channel="http"}');
  });

  test('x-correlation-id recebido é devolvido', async () => {
    const res = await api.request('GET', '/health/live', undefined, { 'x-correlation-id': 'abc-123' });
    expect(res.headers.get('x-correlation-id')).toBe('abc-123');
  });
});
