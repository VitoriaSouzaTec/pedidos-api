import type { Pool } from 'pg';
import { DomainError } from '../domain/errors';
import { Order, type OrderItem, type OrderStatus } from '../domain/order';
import type { Idempotency, OrderQuery, OrderRepository } from '../domain/order-repository';

interface OrderRow {
  id: string;
  customer_id: string;
  items: OrderItem[];
  status: OrderStatus;
  total_cents: string;
  created_at: Date;
  updated_at: Date;
}

const columns = 'id, customer_id, items, status, total_cents, created_at, updated_at';
const insertValues = (order: Order) => [
  order.id, order.customerId, JSON.stringify(order.items), order.status,
  order.totalCents, order.createdAt, order.updatedAt,
];

function restore(row: OrderRow): Order {
  return Order.restore({
    id: row.id,
    customerId: row.customer_id,
    items: row.items,
    status: row.status,
    totalCents: Number(row.total_cents),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

export class PgOrderRepository implements OrderRepository {
  constructor(private readonly pool: Pool) {}

  async save(order: Order): Promise<void> {
    await this.pool.query(
      `INSERT INTO orders (${columns}) VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7)`,
      insertValues(order),
    );
  }

  async findById(id: string, customerId?: string): Promise<Order | null> {
    const { rows } = await this.pool.query<OrderRow>(
      `SELECT ${columns} FROM orders WHERE id = $1 AND ($2::text IS NULL OR customer_id = $2)`,
      [id, customerId],
    );
    return rows[0] ? restore(rows[0]) : null;
  }

  async updateStatus(order: Order, expected: OrderStatus): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `UPDATE orders SET status = $1, updated_at = $2
       WHERE id = $3 AND customer_id = $4 AND status = $5`,
      [order.status, order.updatedAt, order.id, order.customerId, expected],
    );
    return rowCount === 1;
  }

  async findByKey(customerId: string, request: Idempotency): Promise<Order | null> {
    const { rows } = await this.pool.query<OrderRow & { request_fingerprint: string }>(
      `SELECT ${columns}, request_fingerprint FROM orders
       WHERE customer_id = $1 AND idempotency_key = $2`,
      [customerId, request.key],
    );
    const row = rows[0];
    if (!row) return null;
    if (row.request_fingerprint !== request.fingerprint) throw new DomainError('IDEMPOTENCY_CONFLICT');
    // A criação sempre devolve a versão inicial, mesmo após pagamento ou cancelamento.
    return restore({ ...row, status: 'PENDING', updated_at: row.created_at });
  }

  async saveWithKey(order: Order, request: Idempotency): Promise<Order> {
    const { rowCount } = await this.pool.query(
      `INSERT INTO orders (${columns}, idempotency_key, request_fingerprint)
       VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (customer_id, idempotency_key) DO NOTHING`,
      [...insertValues(order), request.key, request.fingerprint],
    );
    if (rowCount === 1) return order;

    const previous = await this.findByKey(order.customerId, request);
    if (!previous) throw new Error('pedido associado à chave de idempotência desapareceu');
    return previous;
  }

  async list({ customerId, status, cursorId, limit }: OrderQuery): Promise<Order[]> {
    const params: (string | Date | number)[] = [customerId];
    const filters = ['customer_id = $1'];
    if (status) {
      params.push(status);
      filters.push(`status = $${params.length}`);
    }
    if (cursorId) {
      params.push(cursorId);
      filters.push(`(created_at, id) < (
        SELECT created_at, id FROM orders WHERE customer_id = $1 AND id = $${params.length}
      )`);
    }
    params.push(limit);
    const { rows } = await this.pool.query<OrderRow>(
      `SELECT ${columns} FROM orders WHERE ${filters.join(' AND ')}
       ORDER BY created_at DESC, id DESC LIMIT $${params.length}`,
      params,
    );
    return rows.map(restore);
  }
}
