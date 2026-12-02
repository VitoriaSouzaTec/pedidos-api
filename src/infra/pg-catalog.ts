import type { Pool } from 'pg';
import type { Catalog } from '../application/order-service';

export const createPgCatalog = (pool: Pool): Catalog => async (productIds) => {
  const { rows } = await pool.query<{ id: string; unit_price_cents: string }>(
    'SELECT id, unit_price_cents FROM products WHERE id = ANY($1::text[])',
    [productIds],
  );
  return new Map(rows.map(({ id, unit_price_cents }) => [id, Number(unit_price_cents)]));
};
