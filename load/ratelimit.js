// Correctness under concurrency: 50 virtual users fire 300 requests at once at
// a project limited to 100 requests/minute. A racy limiter (read, then write)
// would let more than 100 through; the atomic Lua token bucket must not.
//
//   k6 run -e ADMIN_API_KEY=... load/ratelimit.js
import { check } from 'k6';
import { Counter } from 'k6/metrics';
import { chat, createProjectAndKey, disableProject } from './lib.js';

const LIMIT = 100;
const allowed = new Counter('allowed_requests');
const limited = new Counter('rate_limited_requests');
const other = new Counter('unexpected_status');

export const options = {
  scenarios: {
    burst: { executor: 'shared-iterations', vus: 50, iterations: 300, maxDuration: '30s' },
  },
  thresholds: {
    // The bucket starts full (100) and refills at 100/60 ≈ 1.7 tokens per second,
    // so a burst lasting a couple of seconds may get 1-4 extra. Anything more is a bug.
    allowed_requests: [`count<=${LIMIT + 5}`],
    rate_limited_requests: [`count>=${300 - LIMIT - 5}`],
    unexpected_status: ['count==0'],
  },
};

export function setup() {
  return createProjectAndKey('k6-ratelimit', {
    limits: { requestsPerMinute: LIMIT, tokensPerMinute: 1_000_000_000 },
  });
}

export default function ({ apiKey }) {
  const res = chat(apiKey);
  if (res.status === 200) allowed.add(1);
  else if (res.status === 429) limited.add(1);
  else other.add(1);
  check(res, {
    '429 has Retry-After': (r) => r.status !== 429 || Number(r.headers['Retry-After']) >= 1,
  });
}

export function teardown({ projectId }) {
  disableProject(projectId);
}
