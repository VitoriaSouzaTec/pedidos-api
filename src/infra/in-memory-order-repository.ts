import { DomainError } from '../domain/errors';
import { Order, type OrderProps, type OrderStatus } from '../domain/order';
import type { Idempotency, OrderQuery, OrderRepository } from '../domain/order-repository';

export class InMemoryOrderRepository implements OrderRepository {
  private readonly store = new Map<string, OrderProps>();
  private readonly requests = new Map<string, { fingerprint: string; order: OrderProps }>();

  async save(order: Order): Promise<void> {
    this.store.set(order.id, order.toJSON());
  }

  async findById(id: string, customerId?: string): Promise<Order | null> {
    const props = this.store.get(id);
    return props && (customerId === undefined || props.customerId === customerId) ? Order.restore(props) : null;
  }

  async updateStatus(order: Order, expected: OrderStatus): Promise<boolean> {
    const stored = this.store.get(order.id);
    if (!stored || stored.customerId !== order.customerId || stored.status !== expected) return false;
    this.store.set(order.id, order.toJSON());
    return true;
  }

  async findByKey(customerId: string, request: Idempotency): Promise<Order | null> {
    return this.replay(customerId, request);
  }

  async saveWithKey(order: Order, request: Idempotency): Promise<Order> {
    const previous = this.replay(order.customerId, request);
    if (previous) return previous;
    const snapshot = order.toJSON();
    this.requests.set(JSON.stringify([order.customerId, request.key]), {
      fingerprint: request.fingerprint,
      order: snapshot,
    });
    this.store.set(order.id, snapshot);
    return order;
  }

  async list({ customerId, status, cursorId, limit }: OrderQuery): Promise<Order[]> {
    const cursor = cursorId ? this.store.get(cursorId) : undefined;
    if (cursorId && cursor?.customerId !== customerId) return [];

    return [...this.store.values()]
      .filter((order) => order.customerId === customerId && (!status || order.status === status))
      .filter((order) => !cursor || order.createdAt < cursor.createdAt ||
        (order.createdAt.getTime() === cursor.createdAt.getTime() && order.id < cursor.id))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id))
      .slice(0, limit)
      .map((order) => Order.restore(order));
  }

  private replay(customerId: string, request: Idempotency): Order | null {
    const previous = this.requests.get(JSON.stringify([customerId, request.key]));
    if (!previous) return null;
    if (previous.fingerprint !== request.fingerprint) throw new DomainError('IDEMPOTENCY_CONFLICT');
    return Order.restore(previous.order);
  }
}
