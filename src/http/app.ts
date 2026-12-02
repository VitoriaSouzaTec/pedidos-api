import { randomUUID } from 'node:crypto';
import express, { type ErrorRequestHandler, type Express, type Request } from 'express';
import type { Logger } from 'pino';
import { pinoHttp } from 'pino-http';
import { z, ZodError } from 'zod';
import { OrderService, type Catalog } from '../application/order-service';
import { DomainError, type DomainErrorCode } from '../domain/errors';
import type { OrderRepository } from '../domain/order-repository';
import { createAuthenticator, type Credential, type Principal } from './auth';
import { createLogger } from '../observability/logger';
import { metricsHandler, metricsMiddleware } from '../observability/metrics';

export interface AppOptions {
  httpLogs?: boolean;
  logger?: Logger;
  credentials: Credential[];
  catalog: Catalog;
}

const createOrderSchema = z.strictObject({
  items: z.array(z.strictObject({
    productId: z.string().trim().min(1).max(200).refine((id) => !id.includes('\0')),
    quantity: z.number(),
  })).max(100),
});

const idSchema = z.uuid();
const keySchema = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/).optional();
const listSchema = z.strictObject({
  status: z.enum(['PENDING', 'PAID', 'CANCELLED']).optional(),
  limit: z.string().regex(/^[1-9]\d{0,2}$/).transform(Number).pipe(z.number().max(100)).optional(),
  cursor: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/).optional(),
});

const DOMAIN_STATUS: Record<DomainErrorCode, number> = {
  INVALID_CUSTOMER: 400,
  EMPTY_ORDER: 400,
  INVALID_QUANTITY: 400,
  INVALID_PRICE: 400,
  INVALID_TOTAL: 400,
  PRODUCT_NOT_FOUND: 422,
  IDEMPOTENCY_CONFLICT: 409,
  ORDER_NOT_FOUND: 404,
  INVALID_TRANSITION: 409,
};

const parseId = (req: Request<{ id: string }>): string => {
  const result = idSchema.safeParse(req.params.id);
  if (!result.success) {
    throw new DomainError('ORDER_NOT_FOUND');
  }
  return result.data;
};

const isJsonSyntaxError = (error: unknown): boolean =>
  error instanceof SyntaxError && (error as { type?: string }).type === 'entity.parse.failed';

const errorHandler: ErrorRequestHandler = (error, _req, res, _next) => {
  if (error instanceof DomainError) {
    res.status(DOMAIN_STATUS[error.code]).json({ code: error.code, message: error.message });
    return;
  }
  if (error instanceof ZodError) {
    res.status(400).json({
      code: 'VALIDATION_ERROR',
      message: 'requisição inválida',
      details: error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
    });
    return;
  }
  if (isJsonSyntaxError(error)) {
    res.status(400).json({ code: 'VALIDATION_ERROR', message: 'JSON malformado' });
    return;
  }
  if (error instanceof Error && (error as { type?: string }).type === 'entity.too.large') {
    res.status(413).json({ code: 'PAYLOAD_TOO_LARGE', message: 'corpo da requisição excede 100 KB' });
    return;
  }
  res.err = error instanceof Error ? error : new Error(String(error));
  res.status(500).json({ code: 'INTERNAL_ERROR', message: 'erro interno do servidor' });
};

export const createApp = (repository: OrderRepository, options: AppOptions): Express => {
  const { httpLogs = true, logger = createLogger(), credentials, catalog } = options;
  const authenticate = createAuthenticator(credentials);
  const service = new OrderService(repository);
  const app = express();

  app.disable('x-powered-by');
  app.use(metricsMiddleware);
  if (httpLogs) {
    app.use(
      pinoHttp({
        logger,
        genReqId: (req, res) => {
          const id = req.headers['x-request-id'] ?? randomUUID();
          res.setHeader('x-request-id', id);
          return id;
        },
        customLogLevel: (_req, res, err) => {
          if (err || res.statusCode >= 500) return 'error';
          if (res.statusCode >= 400) return 'warn';
          return 'info';
        },
      }),
    );
  }
  app.get('/metrics', metricsHandler);

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  app.use('/orders', (req, res, next) => {
    const principal = authenticate(req.get('authorization'));
    if (!principal) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      res.status(401).json({ code: 'UNAUTHORIZED', message: 'credencial inválida ou ausente' });
      return;
    }
    res.locals.principal = principal;
    next();
  });

  app.post('/orders', express.json({ limit: '100kb' }), async (req, res) => {
    const { customerId } = res.locals.principal as Principal;
    const { items } = createOrderSchema.parse(req.body);
    const key = keySchema.parse(req.get('idempotency-key'));
    const order = await service.placeOrder(customerId, items, catalog, key);
    res.status(201).location(`/orders/${order.id}`).json(order);
  });

  app.get('/orders', async (req, res) => {
    const { customerId } = res.locals.principal as Principal;
    const { status, cursor, limit = 20 } = listSchema.parse(req.query);
    const page = await service.listOrders({
      customerId, status, limit,
      cursorId: cursor ? idSchema.parse(Buffer.from(cursor, 'base64url').toString('utf8')) : undefined,
    });
    res.json({
      items: page.items,
      nextCursor: page.nextCursor ? Buffer.from(page.nextCursor).toString('base64url') : null,
    });
  });

  app.get('/orders/:id', async (req, res) => {
    const { customerId } = res.locals.principal as Principal;
    res.json(await service.getOrder(parseId(req), customerId));
  });

  app.post('/orders/:id/pay', async (req, res) => {
    const { customerId, canPay } = res.locals.principal as Principal;
    if (!canPay) {
      res.status(403).json({ code: 'FORBIDDEN', message: 'credencial sem permissão de pagamento' });
      return;
    }
    res.json(await service.payOrder(parseId(req), customerId));
  });

  app.post('/orders/:id/cancel', async (req, res) => {
    const { customerId } = res.locals.principal as Principal;
    res.json(await service.cancelOrder(parseId(req), customerId));
  });

  app.use((_req, res) => {
    res.status(404).json({ code: 'NOT_FOUND', message: 'rota não encontrada' });
  });

  app.use(errorHandler);

  return app;
};
