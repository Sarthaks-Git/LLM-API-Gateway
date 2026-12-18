# M9: Production readiness (security headers, Docker, CI, load testing, deploy)

> **Milestone 9 of 10.** The gateway works. M9 makes it **shippable and measurable**: secure HTTP headers, a small non-root Docker image, a CI pipeline that has to pass before anything deploys, k6 load tests with real numbers, two performance fixes found by **profiling** (not guessing), and a one-file Render blueprint plus a deployment guide.

After reading this you should be able to:

- Explain what **helmet** sets, what a **Content Security Policy** blocks, and when you need **CORS** (and when you don't).
- Write a **multi-stage Dockerfile** and explain every hardening choice (non-root, read-only, exec-form CMD, healthcheck).
- Read and write a **GitHub Actions** workflow with service containers, a matrix, and least-privilege permissions.
- Explain **open vs closed** load models and why "50 users in a loop" is a bad latency test.
- Profile a Node process, find the hot spot, and explain the two fixes: **auth cache** and **lean inserts**.
- Deploy to **Render + Atlas + Upstash** and explain each security trade-off of the free tier.

**Contents:** [1. Where we are](#1-where-we-are) · [2. Concepts](#2-concepts) · [3. Architecture](#3-architecture) · [4. Flows](#4-flows) · [5. Code walkthrough](#5-code-walkthrough-read-in-this-order) · [6. Decisions](#6-decisions-and-trade-offs) · [7. Failure cases](#7-failure-cases) · [8. Run it yourself](#8-run-it-yourself) · [9. Interview Q&A](#9-interview-qa) · [10. Glossary](#10-glossary-and-recap)

---

## 1. Where we are

| Milestone | What it gave us |
|---|---|
| M0–M8 | Auth, providers, usage logs, streaming, rate limits, budgets, failover, dashboard. 222 tests. |
| **M9** | **helmet + CSP + opt-in CORS · Dockerfile + full-stack compose · GitHub Actions CI · k6 tests · auth cache + lean usage inserts · Render blueprint + DEPLOY.md · 229 tests** |

## 2. Concepts

### 2.1 Security headers and helmet

Browsers obey instructions sent in response headers. `helmet()` sets a safe default set in one line:

| Header | What it stops |
|---|---|
| `Content-Security-Policy` | Injected scripts running (XSS), the page being framed, data sent to unknown hosts |
| `Strict-Transport-Security` | Downgrading to plain HTTP after the first HTTPS visit |
| `X-Content-Type-Options: nosniff` | Browser "guessing" a JSON file is HTML/script |
| `X-Frame-Options` / `frame-ancestors` | Clickjacking (our page inside someone's invisible iframe) |
| `Referrer-Policy` | Leaking full URLs to other sites |

An API returning JSON gets little from most of these, but **we also serve the dashboard**, a real web page that holds the admin token. That's what the CSP protects.

📺 [Maksim Ivanov: Secure ExpressJS application with Helmet](https://www.youtube.com/watch?v=tGMPWVl_l9Y)

### 2.2 Content Security Policy (CSP)

A CSP is an allow-list of where the page may load things from. Ours:

```
default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:;
connect-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'
```

Every script must be a file from our own origin, so **inline `<script>` and injected `onclick=` don't run**, and `fetch()` can only reach our own API. So even if someone injected HTML into the dashboard, it couldn't send the admin token anywhere. This only works because Vite builds the dashboard into plain files with no inline scripts (a design choice from M8 that pays off now).

We turned off `upgrade-insecure-requests`: on Render, HTTPS + HSTS already handle it, and the directive breaks running the image over plain `http://localhost`.

📺 [Jan Goebel: Content Security Policy explained](https://www.youtube.com/watch?v=txHc4zk6w3s)

### 2.3 CORS: only for browsers, only when needed

The **same-origin policy** stops JavaScript on `evil.com` from reading responses from our API. **CORS** is how a server *relaxes* that for chosen origins. Key points:

- It's enforced by **browsers only**. `curl`, Python and backend services ignore it, so CORS is **not** an auth mechanism.
- Our dashboard is same-origin, so it needs no CORS at all. Default: `CORS_ORIGINS` empty → no CORS headers.
- If a browser app on another domain must call the API, list its exact origin. We never use `*`, and `credentials` stays off because we use `Authorization` headers, not cookies.
- A **preflight** (`OPTIONS`) asks "may I send `POST` with `Authorization`?" before the real request; `maxAge: 600` lets the browser cache the answer for 10 minutes.

📺 [Fireship: CORS in 100 seconds](https://www.youtube.com/watch?v=4KHiSt0oLJ0) · [Akshay Saini: CORS, preflight, OPTIONS](https://www.youtube.com/watch?v=tcLW5d0KAYE)

### 2.4 Docker images, multi-stage builds and hardening

An **image** is a packaged filesystem + start command; a **container** is a running image. A **multi-stage build** uses throwaway stages for heavy work and copies only results into the final stage:

```
stage dashboard : npm ci (incl. Vite) → npm run build → dist/   ┐
stage deps      : npm ci --omit=dev  → node_modules/            ├─> runtime: node + src + node_modules + dist
                                                                ┘   (no compilers, no dev deps, no tests)
```

Hardening, each line with a reason:

| Choice | Why |
|---|---|
| `COPY package*.json` then `npm ci`, then `COPY src` | **Layer caching**: dependencies reinstall only when the lockfile changes |
| `USER node` | A bug in the app doesn't give root inside the container |
| Files owned by root, read by `node` | The process can't rewrite its own code |
| `read_only: true` + `no-new-privileges` (compose) | Nothing on disk can be modified; no privilege escalation via setuid |
| `CMD ["node", "src/server.js"]` (exec form) | Node is PID 1 and receives `SIGTERM`, so graceful shutdown runs (measured: < 1 s) |
| `HEALTHCHECK` using Node's `fetch` | No curl in the image = less attack surface |
| `.dockerignore` excludes `.env`, `.git`, tests | Secrets never enter the image; smaller build context |

📺 [Apna College: Docker one shot](https://www.youtube.com/watch?v=exmSJpJvIPs) (Hindi) · [TrainWithShubham: Multi-stage builds](https://www.youtube.com/watch?v=7L6X6ZaN8rg) · [Piyush Garg: Production-ready Docker](https://www.youtube.com/watch?v=hX2UAHhX8E8)

### 2.5 Continuous Integration with GitHub Actions

A **workflow** (`.github/workflows/ci.yml`) runs **jobs** on GitHub's machines on every push and PR:

| Job | What it proves |
|---|---|
| `test` (matrix: Node 22, 24) | All 229 tests pass against **real** MongoDB 7 and Redis 7 (**service containers**) on both supported Node versions |
| `audit` | No high/critical known vulnerabilities in the dependencies that actually ship (`--omit=dev`) |
| `docker` (needs: test) | The image builds and does not run as root |

Also: `concurrency` cancels outdated runs, `permissions: contents: read` gives the workflow the least access it needs, and Render deploys only after these checks pass (`autoDeployTrigger: checksPass`). So **a red CI = nothing ships**.

📺 [TechWorld with Nana: GitHub Actions](https://www.youtube.com/watch?v=R8_veQiYBjI) · [Piyush Garg: GitHub Actions for Node.js](https://www.youtube.com/watch?v=y7S2oSjJ8PA)

### 2.6 Load testing: open vs closed models

**k6** runs JavaScript test scripts that simulate many users. The most important idea is *how* traffic is generated:

| Model | How | Measures | Our script |
|---|---|---|---|
| **Closed** | N users, each sends the next request as soon as the last one returns | **Throughput** (max req/s). Latency = mostly queueing, because the server is always saturated | `capacity.js` |
| **Open** | New requests arrive at a fixed rate, whatever happens | **Latency** at a realistic load | `chat.js` |

Our first test was a closed loop of 50 users with a p95 latency goal. It "failed" with p95 = 1 s, but by Little's law (latency ≈ users ÷ throughput = 50 ÷ 118/s ≈ 0.4 s) **any** server would look slow in that setup. The fix was to measure the right thing with the right model.

**Thresholds** make a run pass/fail (exit code 99), so load tests can gate a release like unit tests do.

📺 [Alex Hyett: Performance testing with k6](https://www.youtube.com/watch?v=ghuo8m7AXEM)

### 2.7 Profiling and the event loop

Node runs your JavaScript on **one thread**. While a function runs synchronously, *no other request makes progress*. That's "blocking the event loop". So two questions matter:

1. **Where does CPU time go?** `node --cpu-prof` writes a profile; we summed time by package. Two MongoDB reads per request for auth were the biggest cost.
2. **When are requests slow?** Plotting slow requests by time showed spikes **at the same phase every second**. Something on a 1-second timer was blocking: the usage recorder's flush. Mongoose built and validated up to 100 full documents synchronously (20–70 ms).

📺 [Lydia Hallie: Event loop visualized](https://www.youtube.com/watch?v=eiC58R16hb8) · [High Voice Computing: Node CPU profiling with Chrome](https://www.youtube.com/watch?v=Dr7kzOAO1U8)

### 2.8 The two fixes

**Auth cache.** An in-memory map `sha256(key) → {key, project}` with a 10-second TTL (`AUTH_CACHE_TTL_MS`).
- Only **successful** lookups are cached (caching misses would let anyone fill memory with random keys).
- Any admin change to keys/projects on this instance **clears the cache immediately**.
- On *other* instances a revoked key may work for up to the TTL. That's the trade-off, and why the TTL is short.
- Expiry is re-checked on every hit (it's time-based).
- A cache hit also skips the Redis "failed-auth" check, which exists to protect the DB that a hit doesn't touch.

**Lean inserts.** `insertMany(rows, { lean: true })` skips Mongoose's per-document hydration and validation. To lose nothing, `trackUsage` now builds rows with the exact stored types (`ObjectId`s, numbers, no `undefined`).

| | Throughput (closed, 50 users) |
|---|---|
| Before | 118 req/s |
| + auth cache | 243 req/s |
| + lean inserts | **334 req/s, 0 errors / 25,070** |

📺 [Hello Interview: Caching in system design](https://www.youtube.com/watch?v=1NngTUYPdpI)

### 2.9 Deploying: managed services and their trade-offs

| Piece | Service | Notes |
|---|---|---|
| Gateway | **Render** web service (Docker) | Blueprint in `render.yaml`; `healthCheckPath: /ready`; `PORT` set by Render |
| MongoDB | **Atlas** M0 | `mongodb+srv://` (TLS). Free tier → allow `0.0.0.0/0`; protected by a generated password |
| Redis | **Upstash** | `rediss://` = TLS; ioredis enables it automatically. **Eviction off** so limits are never silently reset |

`ADMIN_API_KEY` and `ENCRYPTION_KEY` are generated by Render (`generateValue: true` → random 256-bit base64, exactly the format `ENCRYPTION_KEY` needs). `TRUST_PROXY=1` because Render puts one proxy in front of the app. Full steps: [`docs/DEPLOY.md`](../DEPLOY.md).

## 3. Architecture

```mermaid
flowchart LR
  Dev[git push] --> GH[GitHub Actions CI<br/>tests ×2 Node · audit · docker build]
  GH -->|checks pass| R[Render<br/>build Dockerfile]
  C[Client] -->|HTTPS| RC
  subgraph R2[Render container: USER node, read-only]
    RC[helmet + CORS] --> AK[authKey + auth cache] --> RL[rate limit / budget] --> RT[router + failover] --> TU[trackUsage → lean insertMany]
  end
  R --> R2
  AK -.cache miss.-> M[(MongoDB Atlas)]
  TU --> M
  RL --> U[(Upstash Redis, TLS)]
  classDef new fill:#ffe8d9,stroke:#d9480f,color:#000;
  class GH,R,RC,AK,TU new
```

## 4. Flows

**Auth with the cache:**

```mermaid
sequenceDiagram
  participant C as Client
  participant G as Gateway
  participant Cache as Auth cache (memory)
  participant R as Redis
  participant M as MongoDB
  C->>G: POST /v1/chat (Bearer gwk_…)
  G->>Cache: get(sha256(key))
  alt hit (fresh, key not expired)
    Cache-->>G: {key, project}
  else miss
    G->>R: failed-auth peek for this IP
    G->>M: find key by hash, find project
    M-->>G: key, project
    G->>Cache: set (TTL 10 s)
  end
  G->>R: rate limit + budget (Lua)
  Note over G: admin revoke / project update → cache.clear()
```

**From commit to production:**

```mermaid
sequenceDiagram
  participant D as Developer
  participant GH as GitHub Actions
  participant R as Render
  D->>GH: push to main
  par
    GH->>GH: tests on Node 22 (Mongo + Redis services)
    GH->>GH: tests on Node 24
    GH->>GH: npm audit (server + dashboard)
  end
  GH->>GH: docker build, check non-root
  GH-->>R: checks passed
  R->>R: build image, start, wait for GET /ready = 200
  R->>R: switch traffic, SIGTERM old instance (graceful shutdown)
```

## 5. Code walkthrough (read in this order)

### ① `src/app.js`: helmet and CORS
helmet is mounted right after `requestId`, so even 404s and errors carry the headers. The CORS middleware is mounted **only** when `CORS_ORIGINS` is non-empty. Read the `exposedHeaders` list: without it, browser JavaScript couldn't read our `X-RateLimit-*` or `Retry-After` headers.

### ② `src/config/config.js`: `CORS_ORIGINS`, `AUTH_CACHE_TTL_MS`
`CORS_ORIGINS` is a comma-separated string turned into an array of validated `http(s)` URLs, so a typo fails at startup, not silently in a browser.

### ③ `Dockerfile`, `.dockerignore`, `docker-compose.yml`
Three stages. Note the order of `COPY` lines (caching) and that the `api` service sits in the `full` profile (plain `docker compose up -d` still starts only the databases), and compose overrides `MONGO_URI`/`REDIS_URL` to use service names (`mongo`, `redis`) instead of `localhost`.

### ④ `.github/workflows/ci.yml`
Service containers with health checks; the matrix; `needs: test` for the Docker job.

### ⑤ `src/services/authCache.js` → `apiKeys.service.js` → `middleware/authKey.js`
The cache is ~50 lines: a `Map`, a TTL, oldest-first eviction at 10,000 entries. Then see where `invalidateAuthCache()` is called (`revokeKey`, `updateProject`) and how `authKey` skips the failed-auth peek on a hit.

### ⑥ `src/middleware/trackUsage.js` + `src/services/usageRecorder.js`
`new mongoose.Types.ObjectId(...)` and `withoutUndefined()` in trackUsage; `lean: true` in the recorder, with the reason in a comment.

### ⑦ `load/*.js` and `docs/LOAD-TESTING.md`
`lib.js` creates a throwaway project + key in `setup()` and disables it in `teardown()`. Compare the `executor` of `chat.js` (`constant-arrival-rate`) with `capacity.js` (`ramping-vus`).

### ⑧ `render.yaml` and `docs/DEPLOY.md`

### ⑨ Tests (229 total)
`tests/security.test.js` (headers, CORS allow/deny, preflight) and `tests/authCache.test.js` (TTL, hit skips Mongo, revoke/disable take effect immediately, expiry while cached, staleness bounded by TTL).

## 6. Decisions and trade-offs

| Decision | Alternatives | Why |
|---|---|---|
| Strict CSP, no inline scripts | `'unsafe-inline'` | The dashboard holds an admin token; Vite output needs no inline code |
| CORS off by default, exact origins | `origin: *` | Same-origin dashboard needs none; `*` would let any site's JS use leaked keys |
| `node:22-alpine`, multi-stage | Full `node` image; distroless | Small, has a shell for debugging; distroless is a good next step |
| Non-root + read-only FS | Default root container | Limits damage from an app compromise |
| CI on Node 22 and 24 | One version | `engines: >=20`; catches runtime differences early |
| Deploy only when CI passes | Deploy on every commit | A broken commit can't reach production |
| k6 (JS scripts) | JMeter, autocannon | Scripts in the same language, thresholds, open + closed executors |
| Gate latency on the **median** | Gate on p95 | p95 on a shared laptop varied 27–367 ms between identical runs; an unstable gate is noise |
| In-memory auth cache, 10 s TTL | Redis cache; no cache | Zero network hops; staleness bounded and documented; Redis would still cost a round trip |
| Clear the whole cache on admin writes | Targeted invalidation | Admin writes are rare; clearing all is simple and obviously correct |
| `insertMany({lean:true})` + typed rows | Keep Mongoose validation; raw driver | Removes the event-loop stall but keeps the model (indexes, TTL) in one place |
| Render + Atlas + Upstash free tiers | AWS/GCP, a VPS | Zero cost, managed TLS, deploy from a blueprint file |

## 7. Failure cases

| Situation | Result |
|---|---|
| Browser app on a non-listed origin calls the API | No `Access-Control-Allow-Origin` → the browser blocks reading the response |
| Key revoked on instance A, request hits instance B | Works for at most `AUTH_CACHE_TTL_MS` (10 s), then 401 |
| Key expires while cached | 401 immediately (expiry re-checked on every hit) |
| Process receives `SIGTERM` (deploy/scale down) | Stops accepting, finishes in-flight requests, flushes usage rows, closes DBs |
| Mongo unreachable on Render | `/ready` = 503 → Render doesn't route traffic to the new deploy |
| Upstash URL uses `redis://` | Connection fails (TLS required) → `/ready` shows `redis: down` |
| A dependency gets a high-severity CVE | `audit` job fails → no deploy |
| `ENCRYPTION_KEY` changed | Stored provider keys can't be decrypted. Never change it; re-enter keys if you must |

## 8. Run it yourself

```bash
# Full stack in Docker (uses your .env for secrets)
docker compose --profile full up -d --build
curl localhost:3000/ready
curl -sI localhost:3000/dashboard/ | grep -i content-security

# Check hardening
docker compose exec api id            # uid=1000(node)
docker compose exec api touch /app/x  # Read-only file system

# Load tests (k6 via Docker; set CHAOS_ENABLED=true in .env for chaos.js)
docker run --rm --network llm-api-gateway_default -v "$PWD/load:/load" \
  -e ADMIN_API_KEY=$ADMIN_API_KEY -e BASE_URL=http://api:3000 grafana/k6 run /load/capacity.js

# Profile it yourself
node --cpu-prof src/server.js   # run load, stop the server, open the .cpuprofile in Chrome DevTools → Performance
```

(The compose network name is `<folder name>_default`; `docker network ls` shows it.)

## 9. Interview Q&A

**Q: What does helmet do, and does an API even need it?**
A: It sets security headers (CSP, HSTS, nosniff, frame protection, referrer policy). A pure JSON API gains little, but ours also serves an admin dashboard, and the CSP stops injected scripts from running or sending the admin token elsewhere.

**Q: Is CORS a security feature for your API?**
A: No. It's a browser rule that *relaxes* the same-origin policy. Non-browser clients ignore it. Our real protection is API keys; CORS is off by default and, when needed, limited to exact origins.

**Q: Walk me through your Dockerfile.**
A: Three stages: build the React dashboard, install production-only deps, then a runtime stage with just Node, `src`, `node_modules` and the built dashboard. Lockfiles are copied first for layer caching. It runs as the non-root `node` user, uses exec-form `CMD` so `SIGTERM` reaches Node for graceful shutdown, and has a healthcheck without curl.

**Q: How did you load test, and what did you find?**
A: k6 with four scripts. Capacity went from 118 to 334 req/s after two fixes found by profiling. The rate limiter allowed exactly 100 + refill out of a 300-request concurrent burst, and with the primary provider failing 50% of calls clients saw 0 errors in 2,824 requests thanks to retries, the breaker and failover.

**Q: Why was your first latency test misleading?**
A: It was a closed model (50 users, no think time), which always saturates the server. Then latency ≈ users ÷ throughput, i.e. queueing. Latency must be measured with an open model at a fixed rate below capacity. We use constant-arrival-rate for that.

**Q: Isn't caching auth dangerous?**
A: It trades freshness for speed, so it's bounded: only successes are cached, the TTL is 10 s, expiry is re-checked on every hit, and admin changes clear the cache instantly on that instance. Worst case, a revoked key works for 10 more seconds on another instance. For instant global revocation you'd publish invalidations over Redis pub/sub.

**Q: How did you find the once-per-second latency spikes?**
A: Exported per-request timings and grouped slow requests by their phase within each second. They lined up with the usage recorder's 1-second flush, where Mongoose hydrated up to 100 documents synchronously. Lean inserts of pre-typed rows fixed it.

**Q: Why is the event loop relevant?**
A: Node runs JS on one thread. Any synchronous work, like building 100 Mongoose documents, delays every other request. You find it by profiling and by measuring event-loop delay.

**Q: How do you make sure a broken commit never reaches production?**
A: CI runs tests against real Mongo/Redis on two Node versions, audits dependencies and builds the image. Render is configured to deploy only when those checks pass, and the new instance only gets traffic after `/ready` returns 200.

## 10. Glossary and recap

| Term | Meaning |
|---|---|
| CSP | Header listing where a page may load scripts/styles/data from |
| HSTS | "Only ever use HTTPS for this site" |
| Same-origin policy / CORS | Browser rule blocking cross-site reads / the server's opt-in exceptions to it |
| Preflight | Browser's `OPTIONS` request asking permission before a cross-origin call |
| Multi-stage build | Dockerfile with throwaway build stages; only results are copied into the final image |
| Layer cache | Docker reuses unchanged steps; order `COPY` lines to maximise reuse |
| PID 1 | The first process in a container; receives the stop signal |
| Service container | A database started next to a CI job |
| Open / closed model | Fixed arrival rate / fixed number of looping users |
| Little's law | Requests in system = arrival rate × time in system |
| Threshold | k6 pass/fail rule on a metric |
| Event-loop blocking | Synchronous work that stops Node from serving other requests |
| TTL cache | Entries expire after a fixed time |
| Lean insert | Writing plain objects without building Mongoose documents |
| Blueprint | Render's infrastructure-as-code file (`render.yaml`) |

**Recap checklist:**
- [ ] I can list five headers helmet sets and what each prevents.
- [ ] I can explain why our dashboard needs no CORS.
- [ ] I can write the three-stage Dockerfile from memory and justify `USER node` and exec-form `CMD`.
- [ ] I can explain each CI job and why Render waits for them.
- [ ] I can explain open vs closed load models with Little's law.
- [ ] I can explain the auth cache's staleness trade-off and how invalidation works.
- [ ] I can explain why lean inserts removed the once-per-second spikes.
- [ ] I can deploy the gateway by following `docs/DEPLOY.md`.
