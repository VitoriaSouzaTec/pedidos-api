import { createHash } from 'node:crypto';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/http/app';
import { InMemoryOrderRepository } from '../../src/infra/in-memory-order-repository';
import { createLogger } from '../../src/observability/logger';

const token = 'a'.repeat(40);
const otherToken = 'b'.repeat(40);
const tokenHash = (value: string) => createHash('sha256').update(value).digest('hex');
const options = {
  httpLogs: false,
  credentials: [
    { tokenHash: tokenHash(token), customerId: 'cli-1', canPay: true },
    { tokenHash: tokenHash(otherToken), customerId: 'cli-2', canPay: false },
  ],
  catalog: async () => new Map([['p1', 1500], ['expensive', Number.MAX_SAFE_INTEGER]]),
};
const validBody = { items: [{ productId: 'p1', quantity: 2 }] };
const missingId = '00000000-0000-4000-8000-000000000000';
const buildApp = () => createApp(new InMemoryOrderRepository(), options);
const api = (app = buildApp(), value = token) => request.agent(app).auth(value, { type: 'bearer' });

describe('API de pedidos', () => {
  it('fluxo completo: POST 201 → GET 200 → pay 200 → cancel 409', async () => {
    const app = buildApp();

    const created = await api(app).post('/orders').send(validBody).expect(201);
    expect(created.body).toMatchObject({
      customerId: 'cli-1',
      status: 'PENDING',
      totalCents: 3000,
      items: [{ ...validBody.items[0], unitPriceCents: 1500 }],
    });
    expect(created.headers.location).toBe(`/orders/${created.body.id}`);

    const fetched = await api(app).get(created.headers.location).expect(200);
    expect(fetched.body.id).toBe(created.body.id);
    expect(fetched.body.status).toBe('PENDING');

    const paid = await api(app).post(`/orders/${created.body.id}/pay`).expect(200);
    expect(paid.body.status).toBe('PAID');

    const cancel = await api(app).post(`/orders/${created.body.id}/cancel`).expect(409);
    expect(cancel.body.code).toBe('INVALID_TRANSITION');
  });

  it('cancela pedido PENDING', async () => {
    const app = buildApp();
    const created = await api(app).post('/orders').send(validBody).expect(201);
    const cancelled = await api(app).post(`/orders/${created.body.id}/cancel`).expect(200);
    expect(cancelled.body.status).toBe('CANCELLED');
  });

  it('400 VALIDATION_ERROR para corpo fora do schema', async () => {
    const res = await api()
      .post('/orders')
      .send({ customerId: 123, items: 'x' })
      .expect(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(res.body.details.length).toBeGreaterThan(0);
  });

  it('400 VALIDATION_ERROR para JSON malformado', async () => {
    const res = await api()
      .post('/orders')
      .set('content-type', 'application/json')
      .send('{"customerId":')
      .expect(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
  });

  it.each([
    [{ ...validBody, items: [] }, 'EMPTY_ORDER'],
    [{ ...validBody, items: [{ productId: 'p1', quantity: 0 }] }, 'INVALID_QUANTITY'],
    [{ items: [{ productId: 'expensive', quantity: 2 }] }, 'INVALID_TOTAL'],
  ])('400 com código de domínio %#', async (body, code) => {
    const res = await api().post('/orders').send(body).expect(400);
    expect(res.body.code).toBe(code);
  });

  it.each([
    ['get', `/orders/${missingId}`],
    ['post', `/orders/${missingId}/pay`],
    ['post', `/orders/${missingId}/cancel`],
    ['get', '/orders/nao-e-uuid'],
  ] as const)('404 ORDER_NOT_FOUND em %s %s', async (method, path) => {
    const res = await api()[method](path).expect(404);
    expect(res.body.code).toBe('ORDER_NOT_FOUND');
  });

  it('404 NOT_FOUND para rota inexistente', async () => {
    const res = await api().get('/nao-existe').expect(404);
    expect(res.body.code).toBe('NOT_FOUND');
  });

  it('500 INTERNAL_ERROR quando o repositório falha', async () => {
    const failing = new InMemoryOrderRepository();
    failing.save = async () => { throw new Error('banco fora do ar'); };
    const res = await api(createApp(failing, options))
      .post('/orders')
      .send(validBody)
      .expect(500);
    expect(res.body).toEqual({ code: 'INTERNAL_ERROR', message: 'erro interno do servidor' });
  });

  it('GET /health', async () => {
    const res = await api().get('/health').expect(200);
    expect(res.body).toEqual({ status: 'ok' });
  });

  it('GET /metrics expõe o histograma de latência no formato Prometheus', async () => {
    const app = buildApp();
    await api(app).post('/orders').send(validBody).expect(201);
    await api(app).get('/nao-existe').expect(404);

    const res = await api(app).get('/metrics').expect(200);
    expect(res.headers['content-type']).toContain('text/plain');
    expect(res.text).toContain('# TYPE http_request_duration_seconds histogram');
    expect(res.text).toMatch(
      /http_request_duration_seconds_bucket\{le="0.01",method="POST",route="\/orders",status="201"\}/,
    );
    expect(res.text).toContain('route="unmatched"');
  });

  it('com logs HTTP habilitados, propaga ou gera x-request-id', async () => {
    const app = createApp(new InMemoryOrderRepository(), { ...options, httpLogs: true, logger: createLogger('silent') });

    const generated = await api(app).get('/health').expect(200);
    expect(generated.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);

    const propagated = await api(app).get('/health').set('x-request-id', 'abc-123').expect(200);
    expect(propagated.headers['x-request-id']).toBe('abc-123');

    await api(app).get(`/orders/${missingId}`).expect(404);
  });

  it('com logs HTTP habilitados, registra erro 500', async () => {
    const failing = new InMemoryOrderRepository();
    failing.save = async () => { throw 'falha sem Error'; };
    const app = createApp(failing, { ...options, httpLogs: true, logger: createLogger('silent') });
    await api(app).post('/orders').send(validBody).expect(500);
  });

  it('exige credencial e isola pedidos de clientes diferentes', async () => {
    const app = buildApp();
    await request(app).get('/orders').expect(401).expect('WWW-Authenticate', 'Bearer');
    await api(app, 'c'.repeat(40)).get('/orders').expect(401);
    const order = await api(app).post('/orders').send(validBody).expect(201);
    await api(app, otherToken).get(order.headers.location).expect(404);
    await api(app, otherToken).post(`${order.headers.location}/cancel`).expect(404);
    await api(app, otherToken).get('/orders').expect(200, { items: [], nextCursor: null });
    const otherOrder = await api(app, otherToken).post('/orders').send(validBody).expect(201);
    await api(app, otherToken).post(`${otherOrder.headers.location}/pay`).expect(403);
    await api(app).post(`${otherOrder.headers.location}/pay`).expect(404);
  });

  it('rejeita preço informado pelo cliente e produto ausente no catálogo', async () => {
    await api().post('/orders').send({
      items: [{ ...validBody.items[0], unitPriceCents: 1 }],
    }).expect(400);
    await api().post('/orders').send({
      items: [{ productId: 'missing', quantity: 1 }],
    }).expect(422);
    await api().post('/orders').send({ items: 'a'.repeat(103_000) }).expect(413);
  });

  it('reproduz a resposta original da criação e rejeita a mesma chave com outro corpo', async () => {
    const client = api();
    const create = () => client.post('/orders').set('Idempotency-Key', 'key-1');
    const first = await create().send(validBody).expect(201);
    await client.post(`${first.headers.location}/cancel`).expect(200);
    await create().send(validBody).expect(201, first.body).expect('Location', first.headers.location);
    await create().send({ items: [{ productId: 'p1', quantity: 1 }] }).expect(409);
    await client.post('/orders').set('Idempotency-Key', 'x'.repeat(129)).send(validBody).expect(400);
  });

  it('valida cursor, status e tamanho de página', async () => {
    const client = api();
    await client.get('/orders?cursor=bad').expect(400);
    await client.get('/orders?cursor=e30').expect(400);
    await client.get('/orders?limit=101').expect(400);
    await client.get('/orders?status=OTHER').expect(400);
  });

  it('pagina por cursor sem repetir pedidos e filtra pelo status', async () => {
    const client = api();
    const first = await client.post('/orders').send(validBody).expect(201);
    await client.post('/orders').send(validBody).expect(201);
    await client.post(`${first.headers.location}/cancel`).expect(200);
    const pending = await client.get('/orders?status=PENDING').expect(200);
    expect(pending.body.items).toHaveLength(1);
    const page = await client.get('/orders?limit=1').expect(200);
    const next = await client.get('/orders').query({ limit: 1, cursor: page.body.nextCursor }).expect(200);
    expect(next.body.items[0].id).not.toBe(page.body.items[0].id);
    expect(next.body.nextCursor).toBeNull();
  });
});
