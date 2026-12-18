// Resilience under failure: make the primary provider fail half of its calls
// (plus 100 ms of extra latency) and check that clients still almost never see
// an error, thanks to retries, the circuit breaker and failover to the backup model.
//
// Needs the gateway started with CHAOS_ENABLED=true (never in production).
//   k6 run -e ADMIN_API_KEY=... load/chaos.js
import http from 'k6/http';
import { check, fail } from 'k6';
import { Counter } from 'k6/metrics';
import { BASE_URL, adminHeaders, chat, createProjectAndKey, disableProject } from './lib.js';

const servedByFallback = new Counter('served_by_fallback');

export const options = {
  scenarios: {
    chaos: { executor: 'constant-vus', vus: 20, duration: '45s' },
  },
  thresholds: {
    // Half the primary's calls fail, yet clients should see (almost) none of it.
    http_req_failed: ['rate<0.01'],
    checks: ['rate>0.99'],
  },
};

export function setup() {
  const chaos = http.put(
    `${BASE_URL}/admin/chaos/mock`,
    JSON.stringify({ failRate: 0.5, failKind: 'unavailable', latencyMs: 100 }),
    { headers: adminHeaders() },
  );
  if (chaos.status !== 200) fail(`enable chaos failed (${chaos.status}); is CHAOS_ENABLED=true?`);
  return createProjectAndKey('k6-chaos', {
    limits: { requestsPerMinute: 1_000_000, tokensPerMinute: 1_000_000_000 },
  });
}

export default function ({ apiKey }) {
  const res = chat(apiKey, 'mock-1');
  if (res.headers['X-Gateway-Fallback-From']) servedByFallback.add(1);
  check(res, { 'status is 200': (r) => r.status === 200 });
}

export function teardown({ projectId }) {
  http.del(`${BASE_URL}/admin/chaos`, null, { headers: adminHeaders() });
  disableProject(projectId);
}
