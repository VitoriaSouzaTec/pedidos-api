import { orderFlow, thresholds, validateToken } from './order-flow.js';

const target = Number(__ENV.TARGET_ORDERS_PER_SECOND || 50);
const steadyDuration = __ENV.STEADY_DURATION || '1m';

export const options = {
  scenarios: {
    orders: {
      executor: 'ramping-arrival-rate',
      startRate: 1,
      timeUnit: '1s',
      preAllocatedVUs: 20,
      maxVUs: 100,
      stages: [
        { duration: '30s', target },
        { duration: steadyDuration, target },
        { duration: '30s', target: 0 },
      ],
    },
  },
  thresholds: { ...thresholds, dropped_iterations: ['count==0'] },
};

export const setup = validateToken;
export default orderFlow;
