# Load testing

Four [k6](https://k6.io) scripts in [`load/`](../load) answer four different questions:

| Script | Question | Model |
|---|---|---|
| `load/chat.js` | How much time does the gateway itself add to a request? | Open: a fixed 100 req/s, below capacity |
| `load/capacity.js` | How many requests per second can one instance serve? | Closed: 50 users firing back-to-back |
| `load/ratelimit.js` | Does the rate limit hold under a concurrent burst? | 300 requests from 50 users at once vs a 100/min limit |
| `load/chaos.js` | Do clients notice when the primary provider fails half its calls? | 20 users, chaos switch on |

All of them use the **mock provider**, which answers instantly. So every millisecond measured is
gateway work: auth, rate-limit and budget scripts in Redis, validation, routing and usage logging.
That is exactly the part this project owns; a real LLM adds its own 300 ms to several seconds on top.

## How to run

Start the stack (chaos enabled only for the chaos test, never in production):

```bash
CHAOS_ENABLED=true docker compose --profile full up -d --build
```

Run k6 from Docker on the same network (no install needed), or with a local k6 and `-e BASE_URL=http://localhost:3000`:

```bash
docker run --rm --network <project>_default -v "$PWD/load:/load" \
  -e ADMIN_API_KEY=<your admin key> -e BASE_URL=http://api:3000 \
  grafana/k6 run /load/chat.js          # or capacity.js, ratelimit.js, chaos.js
```

Each script creates its own throwaway project and key in `setup()` and disables the project in
`teardown()`. A run **fails (exit code 99)** if its thresholds are not met, so these can gate a deploy.

## Results

Environment: one gateway container (Node 22, `NODE_ENV=production`), MongoDB 7 and Redis 7 in
Docker Desktop on a Windows laptop (4 CPUs shared by the VM), with k6 on the same machine.
Measured on 2026-12-18.

### Capacity (`capacity.js`)

| Version | Throughput | Errors |
|---|---|---|
| Before optimisation | 118 req/s | 0 of 10,087 |
| + auth cache | 243 req/s | 0 of 20,725 |
| + lean usage inserts | **334 req/s** | **0 of 25,070** |

Under saturation the gateway gets slower but does not fail.

### Latency at a steady 100 req/s (`chat.js`)

| Run | Median | p90 | p95 | Max |
|---|---|---|---|---|
| 1 | 3.9 ms | 24.7 ms | 49.8 ms | 188 ms |
| 2 | 4.3 ms | 15.9 ms | 27.4 ms | 154 ms |
| 3 | 5.1 ms | 79.6 ms | 156 ms | 544 ms |
| 4 | 5.5 ms | 107 ms | 367 ms | 3.1 s |

**Median gateway overhead: 4-6 ms, stable across runs.** The tail is not: identical runs gave p95
from 27 ms to 367 ms. Earlier, a regular once-a-second spike pattern was traced to the usage
logger and fixed (see below). After the fix, the remaining slow requests are spread evenly over time
with no periodic pattern, which points to the machine (Docker Desktop's VM sharing 4 CPUs with
k6, the databases and Windows) rather than to the gateway. So the script gates on the median, and
tail latency should be re-measured on deployment hardware before quoting it.

### Rate limit under a concurrent burst (`ratelimit.js`)

300 requests from 50 concurrent users against a project limited to 100 requests/minute:

| Allowed | Rejected with 429 | Other statuses |
|---|---|---|
| 103 | 197 (all with `Retry-After`) | 0 |

The bucket starts with 100 tokens and refills at 100/60 = 1.7 per second; the burst lasted about
2 seconds, so 100 + ~3 is exactly what a correct limiter allows. A racy "read, then write"
limiter would let far more through. The atomic Lua script does not.

### Failover under chaos (`chaos.js`)

The primary provider (`mock`) fails 50% of its calls and adds 100 ms latency; `mock-1` has
`mock-2` (on a different provider) as its fallback.

| Requests | Client-visible errors | Served by the fallback model |
|---|---|---|
| 2,824 | **0** | 351 |

Retries absorb most single failures; after 5 failures in a row the circuit breaker opens and
traffic goes straight to the fallback until the cool-down ends.

## What profiling found

`node --cpu-prof` during a load run, then summing time by package:

1. **Two MongoDB reads per request for auth** (API key, then project) were the biggest single cost.
   Fixed with a 10-second in-memory auth cache (ADR-042): 118 → 243 req/s.
2. **Latency spikes exactly once per second.** Plotting slow requests by time showed them at the
   same phase each second: the usage recorder's flush. `insertMany` was building and validating a
   full Mongoose document for each of up to 100 rows, blocking the event loop for 20-70 ms.
   Inserting lean (rows already built with the right types) blocks for 0.1 ms (ADR-043):
   243 → 334 req/s, and the periodic pattern disappeared.
