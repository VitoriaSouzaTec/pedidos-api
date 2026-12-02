import type { Order, OrderStatus } from './order';

export interface Idempotency {
  key: string;
  fingerprint: string;
}

export interface OrderQuery {
  customerId: string;
  limit: number;
  status?: OrderStatus;
  cursorId?: string;
}

export interface OrderRepository {
  save(order: Order): Promise<void>;
  findById(id: string, customerId?: string): Promise<Order | null>;
  updateStatus(order: Order, expected: OrderStatus): Promise<boolean>;
  findByKey(customerId: string, idempotency: Idempotency): Promise<Order | null>;
  saveWithKey(order: Order, idempotency: Idempotency): Promise<Order>;
  list(query: OrderQuery): Promise<Order[]>;
}
