ALTER TABLE orders
  ADD COLUMN idempotency_key TEXT,
  ADD COLUMN request_fingerprint TEXT,
  ADD CONSTRAINT orders_idempotency_pair CHECK (
    (idempotency_key IS NULL) = (request_fingerprint IS NULL)
  ),
  ADD CONSTRAINT orders_customer_idempotency_key UNIQUE (customer_id, idempotency_key);

CREATE INDEX idx_orders_customer_created ON orders (customer_id, created_at DESC, id DESC);
CREATE INDEX idx_orders_customer_status_created ON orders (customer_id, status, created_at DESC, id DESC);

CREATE TABLE products (
  id TEXT PRIMARY KEY CHECK (id <> ''),
  unit_price_cents BIGINT NOT NULL CHECK (unit_price_cents BETWEEN 0 AND 9007199254740991)
);
