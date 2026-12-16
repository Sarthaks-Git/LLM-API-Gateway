# M0: Project Skeleton

> **Milestone 0 of 10.** We build the foundation every later feature plugs into: a validated configuration, an Express app with a clean middleware pipeline, MongoDB and Redis connections that fail fast, liveness and readiness checks, request IDs, one error format, graceful shutdown, Docker Compose for local databases, and an automated test suite (14 tests).

After reading this you should be able to:

- Explain what an API gateway is and what ours will do.
- Trace any request through the Express middleware chain.
- Explain liveness vs readiness, fail-fast config and graceful shutdown in an interview.
- Run the project and its tests, and break it on purpose to see each safety net work.

**Contents:** [1. Where we are](#1-where-we-are) · [2. Concepts](#2-concepts) · [3. Architecture](#3-architecture) · [4. Flows](#4-request-flow-startup-and-shutdown) · [5. Code walkthrough](#5-code-walkthrough-read-in-this-order) · [6. Decisions](#6-decisions-and-trade-offs) · [7. Failure cases](#7-failure-cases) · [8. Run it yourself](#8-run-it-yourself) · [9. Interview Q&A](#9-interview-qa) · [10. Glossary](#10-glossary-and-recap)

---

## 1. Where we are

The finished gateway sits between client apps (a support bot, a doubt-solver app, your own DevTrack) and LLM providers (Gemini, Groq). Apps send every AI request to the gateway instead of calling providers directly. The gateway checks the app's key, enforces limits and budgets, picks a healthy provider, streams the answer back, and records usage and cost.

```mermaid
flowchart LR
  A[Client apps] -->|HTTPS + API key| G
  subgraph G[LLM API Gateway]
    direction TB
    P[Express pipeline<br/>request ID · errors · health]:::m0
    K[Auth: API keys · M1]
    R[Rate limits · M5]
    B[Budgets · M6]
    RT[Router + failover · M7]
    P --> K --> R --> B --> RT
  end
  RT --> GE[Gemini]
  RT --> GR[Groq]
  G --- M[(MongoDB<br/>keys, usage)]:::m0
  G --- RD[(Redis<br/>counters, cache)]:::m0
  classDef m0 fill:#ffe8d9,stroke:#d9480f,color:#000;
```
*Figure 1: The finished system. Orange = built in M0.*

**Why start with a "boring" skeleton?** Every later feature (keys, limits, streaming) is just another middleware or route plugged into this pipeline. If the foundation already has one error format, request IDs, validated config and clean shutdown, every later feature gets them for free. Interviewers also notice these details: they're what separates a tutorial project from production-minded code.

## 2. Concepts

Read these in order. Each builds on the previous one, and each ends with a video if you want a second explanation.

### 2.1 API gateway

A gateway is a server that stands at the single entrance to a set of backend services. Instead of every client talking to every service directly, all traffic goes through one door, and that door handles the cross-cutting jobs every request needs: authentication, rate limiting, routing, logging, monitoring.

Related terms you'll be asked to compare:

- **Reverse proxy:** forwards client requests to backend servers (e.g. Nginx). A gateway is a reverse proxy with extra business logic on top.
- **Load balancer:** spreads requests across many copies of the same service.
- **API gateway:** reverse proxy + auth + limits + routing to different services + analytics.

Ours is an **LLM gateway**: the "backend services" are AI providers, and the extra logic is specific to LLMs (tokens, cost, streaming, provider failover).

▶ ByteByteGo, "Reverse Proxy vs API Gateway vs Load Balancer": https://www.youtube.com/watch?v=RqfaTIWc3LQ
▶ Java Brains, "What is API gateway really all about?": https://www.youtube.com/watch?v=1vjOv_f9L8I

### 2.2 Node project setup and ES modules

`package.json` is the project's ID card: name, scripts, dependencies. We set `"type": "module"`, which switches Node from the old CommonJS style (`require()` / `module.exports`) to standard ES modules (`import` / `export`), the same syntax you use in React.

- **dependencies:** needed to run (express, mongoose, ioredis, zod, dotenv).
- **devDependencies:** only needed while developing (vitest, supertest, nodemon).
- **scripts:** `npm run dev` (auto-restarts on save via nodemon), `npm start`, `npm test`, `npm run test:run`.
- **package-lock.json:** pins the exact version of every package, so everyone installs identical code.

In ES modules, local imports must include the file extension: `import { createApp } from './app.js'`.

▶ Hindi, full backend series: Chai aur Code, "Chai aur Javascript Backend": https://www.youtube.com/playlist?list=PLu71SKxNbfoBGh_8p_NS-ZAh6v7HhYqHW

### 2.3 Environment variables and fail-fast configuration

Settings that change between your laptop and production (database URLs, ports, secrets) live in **environment variables**, not in code. Locally they come from a `.env` file (loaded by dotenv). In production the hosting platform sets them. `.env` is gitignored. `.env.example` is committed to document which variables exist.

**Problem:** `process.env` values are always strings or `undefined`. A typo like `MONGO_URl` silently gives `undefined`, and the app crashes much later, in the middle of a user's request, with a confusing error.

**Fix (fail fast):** validate everything once at startup with a **Zod schema**. If anything is missing or malformed, refuse to start and print exactly which variable is wrong. Zod also **coerces** types (the string `"3000"` becomes the number `3000`) and fills in defaults.

```mermaid
flowchart LR
  E[.env / platform env] --> Z{Zod schema<br/>at boot}
  Z -->|valid| C[frozen config object] --> S[server starts]
  Z -->|invalid| X[print variable NAMES<br/>exit 1]
```
*Figure 2: Config is validated once at boot. Bad config never reaches a user request.*

▶ Matt Pocock, "You're typing process.env wrong": https://www.youtube.com/watch?v=q1im-hMlKhM
▶ Hindi: Thapa Technical, "Validate Environment Variables in Express.js Using Zod": https://www.youtube.com/watch?v=FkfNT_nCwHQ

### 2.4 Express middleware: the request pipeline

In Express, a request passes through a chain of functions registered with `app.use()`, **in the order they were registered**. Each middleware receives `(req, res, next)` and does one of three things:

- **Pass it on:** call `next()` (e.g. requestId adds an ID, then passes on).
- **Answer:** call `res.json()` and stop (e.g. the health route).
- **Fail:** call `next(err)` or `throw`. Express skips all normal middleware and jumps straight to the error handler.

An **error handler** is just middleware with **four** parameters: `(err, req, res, next)`. Express recognises it by that count, so it must be registered last. In **Express 5** (what we use), errors thrown inside `async` handlers are caught automatically and sent to the error handler. In Express 4 you needed try/catch or a wrapper for that.

```mermaid
flowchart LR
  R[request] --> A[requestId] --> B["express.json (1 MB)"] --> C[healthRouter] --> D[notFound] --> E[errorHandler]
  B -. parse error .-> E
  C -. throw / next(err) .-> E
```
*Figure 3: The M0 middleware chain (`src/app.js`). Order is everything.*

▶ Steve Griffith, "Express JS - What the Heck is Middleware": https://www.youtube.com/watch?v=MIr1oxQ3pao
▶ Hindi: Geeky Shows, "Middleware in Express JS": https://www.youtube.com/watch?v=JpBLb_OQzTA

### 2.5 HTTP status codes and a consistent error format

The status code tells the client what kind of outcome happened before it even reads the body. 2xx = success, 4xx = the client did something wrong (don't retry unchanged), 5xx = the server failed (a retry later may work).

| Code | Meaning | Where we use it |
|---|---|---|
| 200 | OK | `/health`, `/ready` when all is up |
| 400 | Bad request | body is not valid JSON (M0), invalid fields (M2) |
| 401 | Unauthenticated: missing/invalid credentials | bad API key (M1) |
| 402 | Payment required | budget exhausted (M6) |
| 403 | Authenticated but not allowed | key lacks a scope (M1) |
| 404 | Not found | unknown route (M0) |
| 413 | Payload too large | body over 1 MB (M0) |
| 429 | Too many requests | rate limit hit (M5) |
| 500 | Internal error | an unexpected bug |
| 502 / 504 | Bad gateway / gateway timeout | the LLM provider failed or timed out (M7) |
| 503 | Service unavailable | `/ready` when a database is down (M0) |

**Consistent format:** every error from our API has the same shape, so client apps need just one piece of error-handling code:

```json
{ "error": { "code": "not_found", "message": "No route for GET /nope", "requestId": "f378…" } }
```

`code` is a stable, machine-readable string apps can switch on. `message` is for humans and may change. `requestId` lets support find the exact logs.

▶ Elegant Code, "HTTP Status Codes Explained: What Every API Developer Must Know": https://www.youtube.com/watch?v=S_g6O36_TVI

### 2.6 Request IDs and structured logging

**Request ID (correlation ID):** a unique ID (a UUID) attached to every request, returned in the `X-Request-Id` response header and included in every error. When a user says "my request failed at 3pm", they send the ID and you search the logs for exactly that request. If a proxy in front of us already set an ID, we reuse it, so one ID follows the request across systems. We only accept IDs matching a safe pattern, so nobody can inject junk into our logs.

**Structured logging:** each log line is a JSON object, not free text:

```json
{"time":"2026-12-13T13:13:49.174Z","level":"warn","msg":"redis unavailable, retrying in background","code":"ECONNREFUSED"}
```

Log tools can then filter by field. Log levels (error < warn < info < debug) let production show less noise than development. **Security rule:** never log secrets. Our logs never contain connection strings (they hold passwords) or raw error messages that might.

▶ Ladderly, "Correlation ID is useful when a request passed through multiple services": https://www.youtube.com/watch?v=amvl5AVuh9c
▶ CodeSpace, "Lets Talk About CorrelationId In Microservices": https://www.youtube.com/watch?v=7Qch7UfgVck

### 2.7 MongoDB and Redis: two databases, two jobs

| MongoDB: long-term memory | Redis: fast shared scratchpad |
|---|---|
| Stored on disk: durable, survives restarts | Stored in memory: ~1 ms, very fast |
| Rich queries and aggregations | Atomic counters, keys that expire (TTL) |
| Will hold: projects, API keys, usage logs | Will hold: rate-limit counters, budget reservations, cache |
| A few ms per query | Shared by all server instances |

**Why not just Mongo for everything?** Rate limiting runs on every request and must be atomic and shared across instances. That's exactly what Redis is built for. **Why not just Redis?** Usage logs and keys must be durable and queryable for the dashboard, which is MongoDB's strength.

Fail-fast connection settings (`src/config/redis.js`):

- `maxRetriesPerRequest: 1`: if Redis is down, a command fails quickly instead of hanging the user's request.
- `enableOfflineQueue: false`: don't secretly queue commands while disconnected. Error now, so our code can decide what to do (e.g. return 503).
- An `'error'` listener is **mandatory**. Without it, Node treats a Redis outage as an unhandled error event and crashes the whole process.
- Mongo `serverSelectionTimeoutMS: 5000` means boot fails in 5 s instead of 30 s if Mongo is unreachable.

### 2.8 Health checks: liveness vs readiness

Hosting platforms (Render, Docker, Kubernetes) and load balancers keep asking your server "are you OK?". There are two different questions, and mixing them up causes outages:

| | Liveness: `GET /health` | Readiness: `GET /ready` |
|---|---|---|
| Question | Is the process alive and responding? | Can it serve real traffic right now? |
| Checks | Nothing external. Answering at all = alive. | MongoDB and Redis connections |
| On failure | Platform restarts the server | Load balancer stops sending traffic here (no restart) |
| Our response | Always 200 if we can answer | 200 `ready`, or 503 `not_ready` + which check failed |

**The classic mistake:** checking the database in liveness. When Mongo blips for 10 seconds, the platform restarts every server at once. Restarting doesn't fix Mongo, and now you have a full outage plus a stampede of reconnections.

▶ VK Seth, "Kubernetes Probes Explained | Liveness vs Readiness vs Startup": https://www.youtube.com/watch?v=8quZUZWm4oM

### 2.9 Graceful shutdown and OS signals

Servers get stopped all the time: every deploy, every scale-down, every Ctrl+C. The OS sends the process a **signal**:

- **SIGINT:** Ctrl+C in the terminal.
- **SIGTERM:** "please stop" from Docker/Render/Kubernetes. It can be caught, so we get a chance to clean up.
- **SIGKILL** (`kill -9`): instant death. It can't be caught. Platforms send it if you ignore SIGTERM for too long.

Without handling, an in-progress LLM answer (which can take 10+ seconds) gets cut off mid-sentence. **Graceful shutdown** = stop taking new work, finish current work, close resources, exit. A 10-second safety timer stops a stuck request from blocking shutdown forever.

```mermaid
sequenceDiagram
  participant OS
  participant S as server.js
  participant H as HTTP server
  participant DB as Mongo + Redis
  OS->>S: SIGTERM / SIGINT
  S->>S: shuttingDown = true, start 10 s force-exit timer (unref)
  S->>H: server.close() — no new connections
  H-->>S: all in-flight requests finished
  S->>DB: Promise.allSettled([disconnectMongo, disconnectRedis])
  S->>OS: process.exit(0)
```
*Figure 4: The graceful shutdown timeline (`src/server.js`).*

▶ Software Developer Diaries, "Here's how to Gracefully Shutdown your apps (with Node.js examples)": https://www.youtube.com/watch?v=-OjPhPV6Rjs

### 2.10 Docker Compose

Docker runs software in isolated **containers** built from **images** (`mongo:7`, `redis:7`), so you don't install databases on your machine. **Docker Compose** describes several containers in one YAML file, and `docker compose up -d` starts them all (`-d` = in the background).

- `ports: "6379:6379"`: your machine's port → the container's port.
- `volumes`: Mongo's data lives in a named volume, so it survives container restarts.
- `healthcheck`: Docker itself pings each database (`redis-cli ping`) and reports it healthy or unhealthy.

In M9 we add the gateway itself as an `api` service, so the whole stack starts with one command.

▶ CodeFlow Daily, "Docker Compose Explained: Run Multi-Container Apps With One File": https://www.youtube.com/watch?v=pcTAWDbXMY0
▶ Hindi: The Techzeen, "DevOps Tutorial #49: Docker: Compose.yaml File Explained": https://www.youtube.com/watch?v=79RRlclcBxQ

### 2.11 Testing: Vitest, Supertest and dependency injection

**Vitest** is the test runner (`describe`, `it`, `expect`, the same API as Jest). **Supertest** sends fake HTTP requests straight into an Express app in memory: no port, no network, very fast.

The key design trick is to separate **building** the app from **running** it:

- `src/app.js` → `createApp()` only builds the Express app. No listening, no DB connections.
- `src/server.js` → connects DBs, calls `createApp()`, listens on a port.

**Dependency injection (DI)** means a function receives the things it depends on as parameters instead of reaching out for them itself. `createApp({ checks })` accepts the health-check functions, so tests pass fakes like `() => false` to simulate "Redis is down" without stopping Redis.

▶ unblockMe, "Supertest Basics": https://www.youtube.com/watch?v=QbVVh9khL7s (uses Jest; Vitest's API is the same)

## 3. Architecture

```mermaid
flowchart TB
  server[server.js] --> app[app.js]
  server --> db[config/db.js]
  server --> redis[config/redis.js]
  server --> config[config/config.js]
  app --> rid[middleware/requestId.js]
  app --> eh[middleware/errorHandler.js]
  app --> health[routes/health.routes.js]
  db --> mongo[(MongoDB)]
  redis --> rds[(Redis)]
  eh --> lib[lib/: logger, errors]
```
*Figure 5: Module map after M0. Arrows mean "imports / uses". `lib/` is used by every module.*

```
src/
  server.js      # the ONLY file that touches the network/process: boot, listen, signals
  app.js         # builds the Express app (pure, testable)
  config/        # connecting to the outside world: env, Mongo, Redis
  middleware/    # functions that run on many routes (later: auth, rate limits, budgets)
  routes/        # URL → handler mapping, grouped by feature
  lib/           # small shared helpers with no Express knowledge (logger, AppError)
tests/           # Vitest + Supertest
docker-compose.yml
```

Folders for later milestones: `models/` (Mongoose schemas, M1), `services/` (business logic, M1), `providers/` (Gemini/Groq/mock adapters, M2), `lib/lua/` (Redis scripts, M5).

## 4. Request flow, startup and shutdown

### 4.1 Startup sequence (`src/server.js`)

```mermaid
flowchart LR
  A[import config<br/>Zod validates env] --> B[await connectMongo<br/>5 s timeout]
  B -->|fails| X[log + exit 1]
  B --> C[connectRedis<br/>background, not awaited]
  C --> D[createApp] --> E[listen on PORT] --> F[register SIGINT/SIGTERM]
```

### 4.2 `GET /ready` while Redis is down

```mermaid
sequenceDiagram
  participant LB as Load balancer
  participant App as Express app
  participant Chk as checks
  LB->>App: GET /ready
  App->>Chk: mongo() → true, redis() → false
  App-->>LB: 503 {"status":"not_ready","checks":{"mongo":"up","redis":"down"}}
  Note over LB: stop routing traffic here (no restart)
```
*Figure 6: A readiness probe, exactly what you see when running the server without Redis.*

### 4.3 A malformed JSON body

`POST /health` with body `{"oops":` → `express.json()` fails to parse it and calls `next(err)` with `err.type = 'entity.parse.failed'` → Express skips the routes and `notFound` → `errorHandler` maps it to **400 invalid_json**. The client gets a clean JSON error instead of an HTML stack trace.

## 5. Code walkthrough (read in this order)

### ① `src/config/config.js`: validated configuration

```js
import 'dotenv/config';              // side-effect import: copies .env into process.env
import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000), // "3000" → 3000
  MONGO_URI: z.string().regex(/^mongodb(\+srv)?:\/\//, 'must start with mongodb:// or mongodb+srv://'),
  REDIS_URL: z.string().regex(/^rediss?:\/\//, 'must start with redis:// or rediss://'),
  LOG_LEVEL: z.enum(['error', 'warn', 'info', 'debug']).default('info'),
});

export function loadConfig(env = process.env) {   // param with default = easy to test with a fake env
  const result = envSchema.safeParse(env);        // safeParse returns {success, data|error}, never throws
  if (!result.success) {
    const problems = result.error.issues
      .map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`)  // NAME + problem, never the value
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${problems}`);
  }
  return Object.freeze(result.data);              // frozen: nobody can mutate config at runtime
}
```

- **Why print names but not values?** A bad `MONGO_URI` may still contain a real password. Startup errors end up in logs, and logs get shared.
- **Why `rediss`?** The regex allows `redis://` (plain) and `rediss://` (TLS, used by hosted Redis like Upstash).
- **Why export `loadConfig`?** Tests call it with fake objects to check every rule without touching the real environment.

### ② `src/lib/logger.js`: a 20-line structured logger

```js
const LEVELS = { error: 0, warn: 1, info: 2, debug: 3 };
function write(level, msg, fields = {}) {
  if (config.NODE_ENV === 'test') return;          // clean test output
  if (LEVELS[level] > threshold) return;           // LOG_LEVEL=warn hides info + debug
  const line = JSON.stringify({ time: new Date().toISOString(), level, msg, ...fields });
  (level === 'error' ? console.error : console.log)(line);
}
```

We wrote our own instead of installing pino so there's no magic. The interface (`logger.info(msg, fields)`) matches pino's, so it can be swapped later without touching call sites.

### ③ `src/config/db.js` and `src/config/redis.js`: connections

```js
// db.js
await mongoose.connect(uri, { serverSelectionTimeoutMS: 5000 });   // fail in 5 s, not 30
export function isMongoReady() { return mongoose.connection.readyState === 1; } // 1 = connected

// redis.js
client = new Redis(url, { maxRetriesPerRequest: 1, enableOfflineQueue: false, connectTimeout: 5000 });
let healthy = true;
client.on('error', (err) => {               // REQUIRED, or an outage crashes the process
  if (!healthy) return;                     // log the FIRST error of an outage only
  healthy = false;
  logger.warn('redis unavailable, retrying in background', { code: err.code });
});
client.on('ready', () => { healthy = true; logger.info('redis ready'); });
export function isRedisReady() { return client?.status === 'ready'; }
```

**A real bug we fixed:** the first version logged on every error. With Redis down, ioredis retries every few hundred ms, so the log filled with identical `ECONNREFUSED` lines within seconds. The `healthy` flag makes it log once per outage and once on recovery. Noisy logs hide real problems, and this makes a good small interview story.

### ④ `src/lib/errors.js`: AppError

```js
export class AppError extends Error {
  constructor(status, code, message) { super(message); this.name = 'AppError'; this.status = status; this.code = code; }
}
// usage: throw new AppError(401, 'invalid_api_key', 'API key is invalid or revoked');
```

Separating **expected** errors (AppError: wrong key, over limit) from **unexpected** ones (bugs) lets the error handler show helpful messages for the first kind and hide internals for the second.

### ⑤ `src/middleware/requestId.js`

```js
const SAFE_ID = /^[A-Za-z0-9_-]{8,64}$/;
export function requestId(req, res, next) {
  const incoming = req.get('x-request-id');
  req.id = incoming && SAFE_ID.test(incoming) ? incoming : randomUUID();  // reuse if safe, else new UUID
  res.set('X-Request-Id', req.id);
  next();
}
```

### ⑥ `src/middleware/errorHandler.js`

```js
export function notFound(req, res, next) {
  next(new AppError(404, 'not_found', `No route for ${req.method} ${req.path}`));
}
export function errorHandler(err, req, res, next) {      // 4 params = error handler
  let status = 500, code = 'internal_error', message = 'Something went wrong';  // safe default
  if (err instanceof AppError) ({ status, code, message } = err);
  else if (err.type === 'entity.parse.failed') { status = 400; code = 'invalid_json'; /* … */ }
  else if (err.type === 'entity.too.large')  { status = 413; code = 'payload_too_large'; /* … */ }
  if (status >= 500) logger.error('unhandled error', { requestId: req.id, name: err.name, stack: err.stack });
  res.status(status).json({ error: { code, message, requestId: req.id } });
}
```

The default is the **safe answer**: unknown errors become a generic 500 with no stack trace sent to the client (stack traces reveal file paths and library versions to attackers), but the full stack is logged server-side, tagged with the request ID.

### ⑦ `src/routes/health.routes.js`

```js
export function healthRouter(checks) {                      // checks injected: { mongo: fn, redis: fn }
  router.get('/health', (req, res) => res.json({ status: 'ok', uptimeSeconds: Math.round(process.uptime()) }));
  router.get('/ready', (req, res) => {
    const results = Object.fromEntries(
      Object.entries(checks).map(([name, check]) => [name, check() ? 'up' : 'down']));
    const allUp = Object.values(results).every((s) => s === 'up');
    res.status(allUp ? 200 : 503).json({ status: allUp ? 'ready' : 'not_ready', checks: results });
  });
}
```

`Object.entries → map → Object.fromEntries` is a common idiom for transforming every value of an object: `{mongo: fn, redis: fn}` → `{mongo: 'up', redis: 'down'}`.

### ⑧ `src/app.js`: assembling the pipeline

```js
export function createApp({ checks = { mongo: isMongoReady, redis: isRedisReady } } = {}) {
  const app = express();
  app.disable('x-powered-by');                 // don't advertise "Express" to attackers
  app.use(requestId);                          // 1st: so even errors carry an ID
  app.use(express.json({ limit: '1mb' }));     // cap body size: one huge body can't eat RAM
  app.use(healthRouter(checks));
  app.use(notFound);
  app.use(errorHandler);                       // always last
  return app;
}
```

`{ checks = {...} } = {}` is destructuring with defaults: call `createApp()` with nothing and you get the real checks. Tests call `createApp({ checks: { redis: () => false } })`.

### ⑨ `src/server.js`: boot and graceful shutdown

```js
await connectMongo(config.MONGO_URI);        // required
connectRedis(config.REDIS_URL);              // not awaited: reconnects by itself
const server = createApp().listen(config.PORT, ...);

async function shutdown(signal) {
  if (shuttingDown) return;                  // pressing Ctrl+C twice mustn't run it twice
  shuttingDown = true;
  const forceExit = setTimeout(() => process.exit(1), 10_000);
  forceExit.unref();                         // this timer alone won't keep Node alive
  server.close(async () => {                 // callback runs when all connections have finished
    await Promise.allSettled([disconnectMongo(), disconnectRedis()]);
    process.exit(0);
  });
}
```

- **`Promise.allSettled` vs `Promise.all`:** `all` stops at the first rejection, so if Mongo's disconnect failed, Redis would never be closed. `allSettled` waits for both.
- **`10_000`:** numeric separators, the same as 10000.

### ⑩ `tests/`: what the 14 tests prove

| File | Tests | Proves |
|---|---|---|
| `config.test.js` | 6 | defaults + coercion · TLS/Atlas URLs accepted · frozen · missing var fails · malformed values fail · secrets never appear in errors |
| `app.test.js` | 8 | `/health` is 200 even when DBs are down · `/ready` 200 vs 503 + names the failing check · X-Request-Id added, safe one kept, unsafe one replaced · JSON 404 · 400 invalid_json · no X-Powered-By |

`vitest.config.js` gives tests their own env (a separate `llm_gateway_test` DB and Redis DB `/1`), so tests never touch your real `.env`.

## 6. Decisions and trade-offs

| Decision | Alternatives | Why |
|---|---|---|
| JavaScript + Express 5 | TypeScript; Fastify | Same stack as DevTrack, so time goes into new concepts. Express 5 forwards async errors automatically. |
| Validate env with Zod at boot | Read `process.env` wherever needed | Fail fast with a clear message. One frozen source of truth. Zod also validates request bodies later. |
| Split `app.js` / `server.js` | One file | Tests run in memory without ports or databases. |
| Inject health checks into `createApp` | Module mocking | Simple fakes. The same pattern injects providers in M2. |
| Separate `/health` and `/ready` | One endpoint checking everything | Avoids restart storms when a database blips. |
| Mongo required at boot, Redis not | Require both / neither | Without Mongo we can't authenticate anyone. Redis outages are recoverable. |
| Own tiny JSON logger | pino, winston | Zero magic while learning. Same call signature as pino. |
| Standard error envelope | Plain-text errors | Clients write one error handler. Stable `code` values are a contract. |
| 1 MB body limit | Express default 100 kb; no limit | Long LLM prompts can exceed 100 kb. No limit is a memory-exhaustion risk. |

## 7. Failure cases

| What breaks | What happens |
|---|---|
| A required env var is missing or wrong | Server refuses to start: `Invalid environment configuration: - MONGO_URI: …`, exit 1 |
| MongoDB unreachable at boot | Fails after 5 s with `failed to start`, exit 1 |
| MongoDB drops later | `mongo disconnected` logged, `/ready` → 503. Mongoose reconnects, then `mongo reconnected` |
| Redis down (boot or later) | Server still runs. One warning is logged. `/ready` → 503. Commands fail fast. Recovery logs `redis ready` |
| Invalid JSON body | 400 `invalid_json` |
| Body over 1 MB | 413 `payload_too_large` |
| Unknown URL | 404 `not_found` |
| A bug throws inside a route | 500 `internal_error`, no stack sent to the client, full stack logged with the requestId |
| Deploy / Ctrl+C mid-request | In-flight requests finish, DBs close, exit 0. Forced exit after 10 s |

## 8. Run it yourself

```bash
git clone https://github.com/Sarthaks-Git/LLM-API-Gateway.git
cd LLM-API-Gateway
npm install
cp .env.example .env
docker compose up -d          # start Docker Desktop first
npm run dev
```

| # | Do this | Expect |
|---|---|---|
| 1 | `curl -i localhost:3000/health` | 200, `{"status":"ok",...}`, and an `X-Request-Id` header |
| 2 | `curl localhost:3000/ready` | `{"status":"ready","checks":{"mongo":"up","redis":"up"}}` |
| 3 | `docker compose stop redis`, then step 2 again | 503 `redis: down`, plus exactly one warning in the log |
| 4 | `docker compose start redis`, wait 2 s, then step 2 | Back to ready, and `redis ready` in the log |
| 5 | `curl -i -X POST localhost:3000/health -H "Content-Type: application/json" -d "{bad"` | 400 `invalid_json` |
| 6 | `curl localhost:3000/nope` | 404 `not_found` with a requestId |
| 7 | `curl -i localhost:3000/health -H "X-Request-Id: my-trace-123"` | The response echoes `my-trace-123` |
| 8 | In `.env` set `PORT=abc`, then `npm start` | Refuses to start: `PORT: …expected number…`. Undo it. |
| 9 | Ctrl+C on the running server | `shutting down` → `shutdown complete` |
| 10 | `npm run test:run` | All tests pass |

## 9. Interview Q&A

**Q1. What is an API gateway, and how is it different from a load balancer?**
A gateway is the single entry point in front of backend services. It handles cross-cutting concerns: auth, rate limiting, routing and logging. A load balancer only spreads traffic across identical copies of one service. Mine is LLM-specific: it adds per-key token limits, budgets, streaming and provider failover.

**Q2. Why validate environment variables at startup?**
`process.env` only gives strings or undefined. A missing variable otherwise fails later, inside a user request, with a confusing error. A schema at boot fails fast with a precise message, coerces types and applies defaults. The error names the variable but never prints its value.

**Q3. Liveness vs readiness: what goes wrong if you mix them up?**
Liveness asks "is the process alive?", and failing it triggers a restart. Readiness asks "can it serve traffic now?", and failing it removes the instance from the load balancer. If you check the DB in liveness, a short DB blip restarts every instance at once.

**Q4. How does your server shut down gracefully?**
On SIGTERM or SIGINT, `server.close()` stops new connections and waits for in-flight requests. Then I close Mongo and Redis with `Promise.allSettled` and exit 0. A 10-second unref'd timer forces exit if something hangs, and a flag prevents running shutdown twice.

**Q5. How does Express error handling work?**
Middleware runs in registration order. `next(err)` or a throw skips to the error handler, which Express identifies by its four parameters. Express 5 also catches rejected promises from async handlers. Known errors map to proper status codes. Everything else becomes a generic 500 that logs the stack server-side only.

**Q6. Why separate `app.js` from `server.js`?**
`app.js` builds the app without any I/O, and `server.js` handles the process concerns. Supertest drives the app in memory, and DI lets tests simulate a Redis outage with a one-line fake.

**Q7. Why `enableOfflineQueue: false` and `maxRetriesPerRequest: 1`?**
The defaults queue commands and retry them many times, so a user request could hang during an outage. A gateway wants a fast, clear failure. Plus an `error` listener, because an unhandled `'error'` event crashes Node.

**Q8. Why use request IDs?**
To find one request's logs among millions. The ID is echoed in `X-Request-Id` and in error bodies. An upstream ID is kept only if it matches a safe pattern, to prevent log injection.

**Q9. Why both MongoDB and Redis?**
Mongo is durable and queryable (keys, projects, usage). Redis is in-memory, atomic and shared, which suits per-request hot paths (counters, reservations, cache).

**Q10. A bug you found?**
The Redis error listener logged every retry, flooding the logs. I changed it to log state transitions only.

## 10. Glossary and recap

| Term | Meaning |
|---|---|
| API gateway | Single entry point in front of backend services, handling auth, limits, routing, logging |
| Reverse proxy | Server that forwards client requests to backend servers |
| Middleware | Function `(req, res, next)` in Express' request pipeline |
| Error-handling middleware | Middleware with 4 params `(err, req, res, next)`, registered last |
| ES modules | Standard `import`/`export`, enabled by `"type": "module"` |
| Fail fast | Detect problems as early as possible (at boot), with a clear error |
| Zod / schema | Description of valid data, used to validate and coerce |
| Liveness / readiness | "Is it alive?" (restart) / "Can it take traffic?" (stop routing) |
| SIGTERM / SIGINT / SIGKILL | Polite stop / Ctrl+C / forced kill (not catchable) |
| Graceful shutdown | Stop new work, finish current work, release resources, exit |
| Correlation ID | Unique ID tying together all logs of one request |
| Structured logging | Logs as JSON fields rather than free text |
| Docker Compose | YAML + CLI to run several containers together |
| Dependency injection | Passing dependencies in as parameters, so they can be swapped |
| `Promise.allSettled` | Wait for all promises, whether they resolve or reject |

**Recap checklist: can you…**

- [ ] Draw Figure 1 from memory and say what each future milestone adds?
- [ ] Explain why `/health` must not check the database?
- [ ] List the middleware order in `app.js` and say why `requestId` is first and `errorHandler` last?
- [ ] Explain what `enableOfflineQueue: false` protects against?
- [ ] Say why config errors print names but not values?
- [ ] Describe the four steps of graceful shutdown and the safety timer?
- [ ] Explain how `createApp({ checks })` makes testing easy?

**Next: [M1, Projects and API keys](M1-projects-and-api-keys.md).**
