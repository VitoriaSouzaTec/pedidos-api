import { sleep } from 'k6';
import { orderFlow, thresholds, validateToken } from './order-flow.js';

export const options = { vus: 2, duration: '30s', thresholds };
export const setup = validateToken;

export default function () {
  orderFlow();
  sleep(1);
}
