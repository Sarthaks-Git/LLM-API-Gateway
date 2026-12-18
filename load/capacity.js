// Capacity test: what is the most requests/second one gateway instance can serve?
//
// Closed model: 50 virtual users each send a request, wait for the answer, and
// immediately send the next. The server is kept saturated, so the interesting
// number is http_reqs per second (throughput). Latency here is mostly queueing
// and is NOT the gateway's per-request overhead (see chat.js for that).
//
//   k6 run -e ADMIN_API_KEY=... load/capacity.js
import { check } from 'k6';
import { chat, createProjectAndKey, disableProject } from './lib.js';

export const options = {
  scenarios: {
    saturate: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '10s', target: 50 }, // ramp up
        { duration: '60s', target: 50 }, // hold
        { duration: '5s', target: 0 },
      ],
    },
  },
  thresholds: {
    // Under full load the gateway may get slower, but it must not start failing.
    http_req_failed: ['rate<0.01'],
    checks: ['rate>0.99'],
  },
};

export function setup() {
  return createProjectAndKey('k6-capacity', {
    limits: { requestsPerMinute: 1_000_000, tokensPerMinute: 1_000_000_000 },
  });
}

export default function ({ apiKey }) {
  check(chat(apiKey), { 'status is 200': (r) => r.status === 200 });
}

export function teardown({ projectId }) {
  disableProject(projectId);
}
