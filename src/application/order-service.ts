import { createHash } from 'node:crypto';
import { DomainError } from '../domain/errors';
import { Order, type CreateOrderInput, type OrderItem } from '../domain/order';
import type { OrderQuery, OrderRepository } from '../domain/order-repository';

export type RequestedItem = Pick<OrderItem, 'productId' | 'quantity'>;
export type Catalog = (productIds: string[]) => Promise<ReadonlyMap<string, number>>;

export class OrderService {
  constructor(
    private readonly repository: OrderRepository,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  async createOrder(input: CreateOrderInput): Promise<Order> {
    const order = Order.create(input, this.clock());
    await this.repository.save(order);
    return order;
  }

  async placeOrder(customerId: string, items: RequestedItem[], catalog: Catalog, key?: string): Promise<Order> {
    const idempotency = key === undefined ? undefined : {
      key,
      fingerprint: createHash('sha256').update(JSON.stringify(items)).digest('hex'),
    };
    if (idempotency) {
      const previous = await this.repository.findByKey(customerId, idempotency);
      if (previous) return previous;
    }

    const prices = await catalog([...new Set(items.map(({ productId }) => productId))]);
    const pricedItems = items.map(({ productId, quantity }) => {
      const unitPriceCents = prices.get(productId);
      if (unitPriceCents === undefined) throw new DomainError('PRODUCT_NOT_FOUND');
      return { productId, quantity, unitPriceCents };
    });

    const input = { customerId, items: pricedItems };
    return idempotency
      ? this.repository.saveWithKey(Order.create(input, this.clock()), idempotency)
      : this.createOrder(input);
  }

  async getOrder(id: string, customerId?: string): Promise<Order> {
    const order = await this.repository.findById(id, customerId);
    if (!order) throw new DomainError('ORDER_NOT_FOUND');
    return order;
  }

  async listOrders(query: OrderQuery) {
    const orders = await this.repository.list({ ...query, limit: query.limit + 1 });
    const items = orders.slice(0, query.limit);
    const last = items.at(-1);
    const nextCursor = orders.length > items.length && last
      ? last.id
      : null;
    return { items, nextCursor };
  }

  payOrder(id: string, customerId?: string): Promise<Order> {
    return this.transition(id, customerId, 'pay');
  }

  cancelOrder(id: string, customerId?: string): Promise<Order> {
    return this.transition(id, customerId, 'cancel');
  }

  private async transition(id: string, customerId: string | undefined, action: 'pay' | 'cancel'): Promise<Order> {
    const order = await this.getOrder(id, customerId);
    const expected = order.status;
    order[action](this.clock());
    if (!await this.repository.updateStatus(order, expected)) {
      throw new DomainError('INVALID_TRANSITION');
    }
    return order;
  }
}
