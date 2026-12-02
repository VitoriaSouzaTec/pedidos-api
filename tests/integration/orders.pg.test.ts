import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/http/app';
import { migrate } from '../../src/infra/migrations';
import { createPgCatalog } from '../../src/infra/pg-catalog';
import { PgOrderRepository } from '../../src/infra/pg-order-repository';

const connectionString = process.env.TEST_DATABASE_URL;
const testToken = 'd'.repeat(40);
const customerId = 'customer-pg';
const body = { items: [{ productId: 'pg-product', quantity: 2 }] };

describe.skipIf(!connectionString)('Pedidos com PostgreSQL', () => {
  const admin = new Pool({ connectionString, connectionTimeoutMillis: 5_000 });
  const schema = `orders_test_${randomUUID().replaceAll('-', '')}`;
  const pool = new Pool({ connectionString, options: `-c search_path=${schema}` });
  const repository = new PgOrderRepository(pool);
  const app = createApp(repository, {
    httpLogs: false,
    credentials: [{
      customerId,
      canPay: true,
      tokenHash: createHash('sha256').update(testToken).digest('hex'),
    }],
    catalog: createPgCatalog(pool),
  });
  const api = () => request.agent(app).auth(testToken, { type: 'bearer' });

  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await Promise.all([migrate(pool), migrate(pool)]);
    await pool.query('INSERT INTO products (id, unit_price_cents) VALUES ($1, $2)', ['pg-product', 1599]);
  }, 15_000);

  afterAll(async () => {
    await pool.end();
    try {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await admin.end();
    }
  });

  it('aplica migrações uma vez e executa o ciclo HTTP com preço do catálogo', async () => {
    const { rows } = await pool.query('SELECT filename FROM schema_migrations ORDER BY filename');
    expect(rows.map((row) => row.filename)).toEqual(['001_orders.sql', '002_order_operations.sql']);
    const created = await api().post('/orders').send(body).expect(201);
    expect(created.body.totalCents).toBe(3198);
    await api().get(created.headers.location).expect(200, created.body);
    const paid = await api().post(`${created.headers.location}/pay`).expect(200);
    expect(paid.body.status).toBe('PAID');
    await api().post(`${created.headers.location}/cancel`).expect(409);
  });

  it('protege o estado mesmo quando dois escritores leram PENDING', async () => {
    const created = await api().post('/orders').send(body).expect(201);
    const [payment, cancellation] = await Promise.all([
      repository.findById(created.body.id), repository.findById(created.body.id),
    ]);
    if (!payment || !cancellation) throw new Error('pedido não encontrado no teste');
    payment.pay();
    cancellation.cancel();
    const results = await Promise.all([
      repository.updateStatus(payment, 'PENDING'), repository.updateStatus(cancellation, 'PENDING'),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect((await repository.findById(created.body.id))?.status)
      .toBe(results[0] ? 'PAID' : 'CANCELLED');
  });

  it('retorna 200 e 409 sob pagamento e cancelamento concorrentes', async () => {
    const { headers } = await api().post('/orders').send(body).expect(201);
    const responses = await Promise.all([
      api().post(`${headers.location}/pay`), api().post(`${headers.location}/cancel`),
    ]);
    expect(responses.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect(responses.find(({ status }) => status === 409)?.body.code).toBe('INVALID_TRANSITION');
    const stored = await api().get(headers.location).expect(200);
    expect(stored.body.status).toBe(responses.find(({ status }) => status === 200)?.body.status);
  });

  it('cria só um pedido para a chave concorrente e repete o snapshot com o preço original', async () => {
    const send = () => api().post('/orders').set('Idempotency-Key', 'pg-concurrent');
    const [first, second] = await Promise.all([
      send().send(body).expect(201),
      send().send(body).expect(201),
    ]);
    expect(second.text).toBe(first.text);
    expect(second.headers.location).toBe(first.headers.location);
    const { rows } = await pool.query(
      "SELECT id FROM orders WHERE customer_id = $1 AND idempotency_key = 'pg-concurrent'",
      [customerId],
    );
    expect(rows).toEqual([{ id: first.body.id }]);
    await api().post(`${first.headers.location}/cancel`).expect(200);
    await pool.query('UPDATE products SET unit_price_cents = 1700 WHERE id = $1', ['pg-product']);
    const replay = await send().send(body).expect(201);
    expect(replay.text).toBe(first.text);
    const conflict = await send().send({ items: [{ productId: 'pg-product', quantity: 1 }] }).expect(409);
    expect(conflict.body.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('pagina e filtra pedidos existentes sem perder a precisão do timestamp do banco', async () => {
    const ids = [randomUUID(), randomUUID(), randomUUID()];
    const insert = (id: string, createdAt: string, owner: string) => pool.query(
      `INSERT INTO orders (id, customer_id, items, status, total_cents, created_at)
       VALUES ($1, $2, '[]', 'PENDING', 0, $3)`,
      [id, owner, createdAt],
    );
    await insert(ids[0], '2050-01-01T00:00:00.000200Z', customerId);
    await insert(ids[1], '2050-01-01T00:00:00.000100Z', customerId);
    await insert(ids[2], '2050-01-01T00:00:00.000300Z', 'other-pg-customer');
    const page = await api().get('/orders?limit=1&status=PENDING').expect(200);
    expect(page.body.items[0].id).toBe(ids[0]);
    const next = await api().get('/orders').query({
      limit: 1, status: 'PENDING', cursor: page.body.nextCursor,
    }).expect(200);
    expect(next.body.items[0].id).toBe(ids[1]);
    const foreign = await api().get('/orders').query({
      cursor: Buffer.from(ids[2]).toString('base64url'),
    }).expect(200);
    expect(foreign.body).toEqual({ items: [], nextCursor: null });
  });

  it('adota um banco inicializado pelo schema antigo e preserva pedidos', async () => {
    const legacySchema = `${schema}_legacy`;
    await admin.query(`CREATE SCHEMA ${legacySchema}`);
    const legacy = new Pool({ connectionString, options: `-c search_path=${legacySchema}` });
    const id = randomUUID();
    try {
      await legacy.query(await readFile('db/migrations/001_orders.sql', 'utf8'));
      await legacy.query(
        "INSERT INTO orders (id, customer_id, items, status, total_cents) VALUES ($1, $2, '[]', 'PAID', 2190)",
        [id, customerId],
      );
      await migrate(legacy);
      const order = await new PgOrderRepository(legacy).findById(id, customerId);
      expect(order?.toJSON()).toMatchObject({ id, status: 'PAID', totalCents: 2190 });
    } finally {
      await legacy.end();
      await admin.query(`DROP SCHEMA ${legacySchema} CASCADE`);
    }
  });
});
