import http from 'k6/http';
import { check } from 'k6';

const baseUrl = __ENV.BASE_URL || 'http://localhost:3000';
const token = __ENV.API_TOKEN;
const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
const body = JSON.stringify({
  items: [
    { productId: 'p1', quantity: 2 },
    { productId: 'p2', quantity: 1 },
  ],
});

export function validateToken() {
  if (!token) throw new Error('Defina API_TOKEN com uma credencial de teste que tenha canPay=true');
}

export const thresholds = {
  http_req_failed: ['rate<0.01'],
  checks: ['rate>0.99'],
  'http_req_duration{name:POST /orders}': ['p(95)<300'],
};

export function orderFlow() {
  const created = http.post(`${baseUrl}/orders`, body, {
    headers,
    tags: { name: 'POST /orders' },
  });
  if (!check(created, {
    'cria pedido com Location e total correto': (r) =>
      r.status === 201 && Boolean(r.headers.Location) && r.json('totalCents') === 3990,
  })) return;

  const url = `${baseUrl}/orders/${created.json('id')}`;
  const fetched = http.get(url, { headers, tags: { name: 'GET /orders/:id' } });
  check(fetched, {
    'consulta pedido pendente': (r) => r.status === 200 && r.json('status') === 'PENDING',
  });

  const paid = http.post(`${url}/pay`, null, { headers, tags: { name: 'POST /orders/:id/pay' } });
  check(paid, {
    'registra pagamento': (r) => r.status === 200 && r.json('status') === 'PAID',
  });
}
