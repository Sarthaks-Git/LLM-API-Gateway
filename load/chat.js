// Latency test: how much time does the gateway itself add to a request?
//
// It sends a FIXED rate of requests (open model: new requests arrive on schedule
// whether or not earlier ones finished), kept below the gateway's capacity.
// That measures real per-request latency. (A closed loop of users firing
// back-to-back always saturates the server, and then latency only measures
// queueing. That's what capacity.js is for.)
//
// The mock provider answers instantly, so every millisecond measured here is
// gateway work: auth lookup, rate limit + budget Lua scripts in Redis,
// validation, routing and the async usage log.
//
//   k6 run -e ADMIN_API_KEY=... [-e BASE_URL=http://localhost:3000] load/chat.js
import { check } from 'k6';
import { chat, createProjectAndKey, disableProject } from './lib.js';

export const options = {
  scenarios: {
    steady: {
      executor: 'constant-arrival-rate',
      rate: Number(__ENV.RATE || 100), // requests per second
      timeUnit: '1s',
      duration: '60s',
      preAllocatedVUs: 20,
      maxVUs: 100, // if the gateway slows down, k6 adds users to keep the rate
    },
  },
  // The run FAILS (exit code 99) if these are not met, so it can gate CI or a deploy.
  thresholds: {
    http_req_failed: ['rate<0.01'], // under 1% errors
    // Gateway overhead in ms. The median is stable run to run, so it is the gate.
    // The tail (p95/p99) depends heavily on the machine: on a laptop running
    // Docker Desktop and k6 side by side it varied 15-580 ms between identical
    // runs. So it is only sanity-checked here (no request may hang); measure it
    // on real deployment hardware before promising a tail number.
    http_req_duration: ['med<20', 'max<10000'],
    checks: ['rate>0.99'],
  },
};

export function setup() {
  // Limits far above what the test sends, so we measure speed, not 429s.
  return createProjectAndKey('k6-chat', {
    limits: { requestsPerMinute: 1_000_000, tokensPerMinute: 1_000_000_000 },
  });
}

export default function ({ apiKey }) {
  const res = chat(apiKey);
  check(res, {
    'status is 200': (r) => r.status === 200,
    'has a reply': (r) => r.status === 200 && r.json('choices.0.message.content').length > 0,
  });
}

export function teardown({ projectId }) {
  disableProject(projectId);
}
