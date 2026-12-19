# Chapter 1 · M0: The Skeleton

> **Goal:** a server that starts, validates its configuration, connects to MongoDB and Redis, answers `/health` and `/ready`, gives every request an ID, returns every error in one JSON format, and shuts down cleanly. No business features yet. This is the frame every later milestone hangs on.
>
> **Code at the end of this chapter = commit `53dddb6`.** Concepts and videos: [`docs/milestones/M0-project-skeleton.md`](../milestones/M0-project-skeleton.md).

**Contents:** [1. What and why](#1-what-we-are-building-and-why) · [2. Setup](#2-create-the-project) · [3. Config files](#3-project-config-files) · [4. Source files](#4-source-files-in-order) · [5. Tests](#5-tests) · [6. Run it](#6-run-it-yourself) · [7. Commits](#7-commits)

---

## 1. What we are building and why

```mermaid
flowchart TD
  S[server.js<br/>start + shutdown] -->|1. connect| DB[(MongoDB)]
  S -->|2. connect in background| R[(Redis)]
  S -->|3. createApp + listen| A[app.js]
  subgraph A2[app.js: every request goes top to bottom]
    direction TB
    M1[requestId] --> M2[express.json]
    M2 --> M3[healthRouter<br/>/health · /ready]
    M3 --> M4[notFound → 404]
    M4 --> M5[errorHandler → JSON error]
  end
  A --> A2
  C[config.js<br/>validated env] -.used by.-> S
  C -.-> L[logger.js]
```

**Why build a "skeleton" first, before any feature?** Because every feature needs the same five things: config, logging, error format, database connections, and a way to test. If each feature invented its own, you'd get five error formats and three ways to read env vars. Building the frame once means every later milestone just plugs in.

The design decisions of this chapter:

| Decision | What we chose | Main alternative | Why ours |
|---|---|---|---|
| Language/runtime | Node.js + JavaScript (ESM) | TypeScript, Go, Python FastAPI | You already know JS from MERN; one language for server, dashboard and load tests. TS would add a build step and types to learn at the same time. |
| Web framework | Express 5 | Fastify, Koa, Hono, NestJS | Most-used, most tutorials, you know it. Express 5 finally catches errors from `async` handlers by itself (Express 4 didn't). Fastify is faster but the difference doesn't matter next to a 500 ms LLM call. |
| Module system | ES modules (`"type": "module"`) | CommonJS (`require`) | The modern standard, same syntax as React. |
| Config validation | Zod | `envalid`, `joi`, manual `if` checks | We use Zod again for request validation in M1, so one library does both. |
| Tests | Vitest + Supertest | Jest + Supertest, Node's `node:test` | Vitest works with ESM out of the box (Jest needs extra config for ESM), is fast, and has the same API as Jest. |
| Local databases | Docker Compose | Installing MongoDB/Redis on Windows | One command, same versions as production, nothing installed on your machine. |

---

## 2. Create the project

```bash
mkdir llm-api-gateway
cd llm-api-gateway
git init
npm init -y
npm install express@5 mongoose ioredis zod dotenv
npm install -D vitest supertest nodemon
mkdir -p src/config src/lib src/middleware src/routes tests
```

What each package is for:

| Package | Type | Purpose | Alternative |
|---|---|---|---|
| `express` | runtime | HTTP server and routing | Fastify, Koa |
| `mongoose` | runtime | MongoDB driver + schemas + validation | the raw `mongodb` driver (no schemas), Prisma (schema file + generated client) |
| `ioredis` | runtime | Redis client: auto-reconnect, Lua scripts, TLS | `redis` (node-redis, the official one; also fine) |
| `zod` | runtime | validate env vars (now) and request bodies (M1) | joi, yup, ajv |
| `dotenv` | runtime | load `.env` file into `process.env` | Node 22's `--env-file=.env` flag (works too, but tests and tools then need the flag as well) |
| `vitest` | dev | test runner | Jest |
| `supertest` | dev | send fake HTTP requests to the app in tests, no real port needed | calling `fetch` against a running server (slower, needs a port) |
| `nodemon` | dev | restart the server when files change | `node --watch` (built into Node 22, works too) |

> `-D` = **devDependency**: only needed while developing/testing. The production Docker image in M9 installs only `dependencies`, so it's smaller and has fewer packages that could have vulnerabilities.

---

## 3. Project config files

**`package.json`**

```json
{
  "name": "llm-api-gateway",
  "version": "0.1.0",
  "description": "Multi-provider LLM API gateway: API keys, rate limits, budgets, streaming, failover and usage tracking.",
  "type": "module",
  "main": "src/server.js",
  "scripts": {
    "dev": "nodemon src/server.js",
    "start": "node src/server.js",
    "test": "vitest",
    "test:run": "vitest run"
  },
  "engines": {
    "node": ">=20"
  },
  "keywords": ["llm", "api-gateway", "rate-limiting", "redis", "express"],
  "author": "Sarthak Rastogi",
  "license": "MIT",
  "dependencies": {
    "dotenv": "^18.0.10",
    "express": "^5.3.0",
    "ioredis": "^6.1.1",
    "mongoose": "^9.13.4",
    "zod": "^4.6.7"
  },
  "devDependencies": {
    "nodemon": "^3.1.14",
    "supertest": "^7.3.2",
    "vitest": "^5.1.2"
  }
}
```

Line by line:

- `"name"`, `"version"`, `"description"`: metadata. `version` follows semver (`MAJOR.MINOR.PATCH`); `0.x` means "not stable yet".
- `"type": "module"`: **the most important line**. It makes Node treat every `.js` file as an ES module, so we can write `import x from 'y'` instead of `const x = require('y')`. Without it, every `import` would be a syntax error.
- `"main": "src/server.js"`: which file is the entry point (used by tools; we start the server through the scripts below).
- `"scripts"`: shortcuts run with `npm run <name>`:
  - `dev`: start with **nodemon**, which restarts the server every time you save a file.
  - `start`: plain `node` (what production uses: no file watching).
  - `test`: Vitest in **watch mode**: re-runs tests when you save.
  - `test:run`: run all tests **once** and exit (what CI and your pre-commit check use).
- `"engines": { "node": ">=20" }`: documents which Node versions work. npm only warns; it doesn't enforce.
- `"author"`, `"license": "MIT"`: MIT = anyone may use the code if they keep the copyright notice. The common choice for portfolio projects.
- `dependencies` / `devDependencies`: filled in by `npm install`. `^5.3.0` means "5.3.0 or any newer 5.x" (a caret allows minor and patch updates, not a new major version that could break things). Your exact versions may be newer; that's fine. `package-lock.json` (generated, not shown) pins the exact versions installed, and **must be committed** so everyone gets the same versions.

**`.gitignore`**

```gitignore
node_modules/
.env
.env.*
!.env.example
coverage/
*.log
.DS_Store
Thumbs.db

# local tooling / editor folders
.vscode/
.idea/

# build artifacts for the learning guides (sources are kept, temp output is not)
docs/guides/src/build/
```

- `node_modules/`: thousands of downloaded files; anyone can recreate them with `npm install`. Never commit.
- `.env` and `.env.*`: **your secrets** (database passwords, API keys). Never commit.
- `!.env.example`: the `!` *un-ignores* this one file. It's a template with no real secrets, so others know which variables to set.
- `coverage/`, `*.log`, `.DS_Store` (Mac), `Thumbs.db` (Windows): generated junk.
- `.vscode/`, `.idea/`: personal editor settings.
- `docs/guides/src/build/`: a temporary folder for a doc-building script that existed in this repo early on. You can leave this line out.

**`.env.example`**

```bash
# Copy this file to .env and fill in the values.
# .env is gitignored: never commit real secrets.

# development | test | production
NODE_ENV=development
PORT=3000

# MongoDB stores projects, API keys and usage logs.
# Local Mongo or the docker-compose one both listen here.
MONGO_URI=mongodb://127.0.0.1:27017/llm_gateway

# Redis stores rate-limit counters, budget reservations and the response cache.
# Use rediss:// (two s = TLS) for hosted Redis such as Upstash.
REDIS_URL=redis://127.0.0.1:6379

# error | warn | info | debug
LOG_LEVEL=info
```

- Copy it: `cp .env.example .env` (Windows PowerShell: `Copy-Item .env.example .env`). The app reads `.env`, never `.env.example`.
- `NODE_ENV`: `development` locally, `test` in tests, `production` when deployed. The code uses it to e.g. silence logs in tests.
- `PORT=3000`: where the server listens. Hosting platforms set this themselves.
- `MONGO_URI`: `mongodb://host:port/databaseName`. The database `llm_gateway` is created automatically on first write.
- `REDIS_URL`: `redis://` = plain, `rediss://` = TLS (encrypted). Hosted Redis (Upstash) requires TLS.
- `LOG_LEVEL`: how chatty the logger is. `debug` shows everything, `error` only errors.
- **Why `127.0.0.1` and not `localhost`?** On some Windows/Node setups `localhost` resolves to IPv6 `::1` first, and Docker's port may only be bound on IPv4, giving a confusing "connection refused". `127.0.0.1` is always IPv4.

**`docker-compose.yml`**

```yaml
# Local infrastructure: `docker compose up -d` starts MongoDB and Redis.
# The gateway itself runs with `npm run dev` for now; an `api` service is
# added here in the deployment milestone so the whole stack starts with one command.
services:
  mongo:
    image: mongo:7
    ports:
      - "27017:27017"
    volumes:
      - mongo-data:/data/db # keep data between restarts
    healthcheck:
      test: ["CMD", "mongosh", "--quiet", "--eval", "db.adminCommand('ping')"]
      interval: 10s
      timeout: 5s
      retries: 5

  redis:
    image: redis:7
    ports:
      - "6379:6379"
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 10s
      timeout: 5s
      retries: 5

volumes:
  mongo-data:
```

- `services:`: each entry is one container.
- `mongo:` → `image: mongo:7`: the official MongoDB 7 image from Docker Hub. Pinning the major version (`7`, not `latest`) means a surprise MongoDB 8 can't break you.
- `ports: - "27017:27017"`: `"HOST:CONTAINER"`. Makes the container's port 27017 reachable on your machine's 27017, so `npm run dev` (running outside Docker) can connect.
- `volumes: - mongo-data:/data/db`: MongoDB writes its files to `/data/db` inside the container. Mapping it to a **named volume** keeps your data when the container is removed or recreated. Without it, `docker compose down` would delete all projects and keys.
- `healthcheck:`: Docker runs this command every 10 s; if it succeeds, the container is "healthy". `mongosh --eval "db.adminCommand('ping')"` asks MongoDB "are you up?". Used later (M9) so the API waits for a healthy database.
- `redis:` → `image: redis:7`: same idea. `redis-cli ping` returns `PONG` when Redis is up. No volume: rate-limit counters are temporary by nature, losing them on restart is fine.
- `volumes: mongo-data:` at the bottom: declares the named volume.

Commands: `docker compose up -d` (start in background), `docker compose ps` (status), `docker compose logs mongo`, `docker compose down` (stop; data kept), `docker compose down -v` (stop and **delete** data).

> **Alternative:** MongoDB Atlas free tier and Upstash for development too. Works, but every test then goes over the internet (slow) and you need internet to code.

**`vitest.config.js`**

```js
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    // Tests get their own safe env, so they never depend on (or touch) your .env values.
    env: {
      NODE_ENV: 'test',
      MONGO_URI: 'mongodb://127.0.0.1:27017/llm_gateway_test',
      REDIS_URL: 'redis://127.0.0.1:6379/1',
    },
  },
});
```

- `defineConfig`: only gives your editor autocomplete; it returns the object unchanged.
- `environment: 'node'`: run tests in Node, not a fake browser (`jsdom`).
- `env: { ... }`: **sets these env vars for the tests**, before any of our code is imported. This matters because `config.js` validates env vars the moment it's imported: without these, tests would fail if you have no `.env`, or worse, would use your real development database.
  - `NODE_ENV: 'test'` silences the logger.
  - `MONGO_URI: ...llm_gateway_test`: a **separate test database**, so tests can freely create and delete data without touching your dev data.
  - `REDIS_URL: 'redis://127.0.0.1:6379/1'`: the `/1` selects Redis **database number 1** (Redis has 16 numbered databases, default is 0). Same separation idea.

---

## 4. Source files, in order

The order matters: each file only imports files already written.

```mermaid
flowchart LR
  config.js --> logger.js
  errors.js
  logger.js --> db.js
  logger.js --> redis.js
  errors.js --> errorHandler.js
  logger.js --> errorHandler.js
  requestId.js
  health.routes.js
  errorHandler.js --> app.js
  requestId.js --> app.js
  health.routes.js --> app.js
  db.js --> app.js
  redis.js --> app.js
  app.js --> server.js
  db.js --> server.js
  redis.js --> server.js
```

### 4.1 `src/config/config.js`: read and validate env vars

**`src/config/config.js`**

```js
// Loads and validates environment variables ONCE at startup.
//
// Why validate? process.env values are always strings (or undefined). If a
// required value is missing or malformed we want the server to refuse to
// start with a clear message, instead of failing later in the middle of a
// user's request ("fail fast").
import 'dotenv/config';
import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  // z.coerce turns the string "3000" into the number 3000.
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  MONGO_URI: z
    .string()
    .regex(/^mongodb(\+srv)?:\/\//, 'must start with mongodb:// or mongodb+srv://'),
  REDIS_URL: z.string().regex(/^rediss?:\/\//, 'must start with redis:// or rediss://'),
  LOG_LEVEL: z.enum(['error', 'warn', 'info', 'debug']).default('info'),
});

/**
 * Validate an env-like object and return a typed, frozen config.
 * Exported separately so tests can pass a fake env without touching process.env.
 */
export function loadConfig(env = process.env) {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    // Only print variable NAMES and the problem, never the values:
    // connection strings can contain passwords.
    const problems = result.error.issues
      .map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${problems}`);
  }
  return Object.freeze(result.data);
}

const config = loadConfig();
export default config;
```

**What it does:** reads `process.env` once, checks every variable we need, converts types (e.g. `"3000"` → `3000`), fills defaults, and either returns a frozen config object or **crashes the server at startup** with a clear message.

Line by line:

- `import 'dotenv/config';`: an import with no names. Importing this module **runs** it, and running it reads `.env` and copies each line into `process.env`. It must happen before we read `process.env`, which is why it's the first import. If `.env` doesn't exist (production, tests), it silently does nothing, and the real environment variables are used.
- `import { z } from 'zod';`: `z` is Zod's namespace: `z.string()`, `z.number()`, `z.object()`...
- `const envSchema = z.object({ ... })`: a **schema** = a description of what valid data looks like. Nothing is checked yet; it's just a description.
- `NODE_ENV: z.enum([...]).default('development')`: must be exactly one of three strings. `.default()` = if missing (`undefined`), use this.
- `PORT: z.coerce.number().int().min(1).max(65535).default(3000)`:
  - `process.env` values are **always strings**. `z.coerce.number()` runs `Number("3000")` before checking. `Number("abc")` is `NaN`, which fails.
  - `.int()`: no `3000.5`. `.min(1).max(65535)`: valid TCP port range.
- `MONGO_URI: z.string().regex(/^mongodb(\+srv)?:\/\//, '...')`: no default: **required**. The regex accepts `mongodb://` (normal) and `mongodb+srv://` (Atlas, which uses DNS to find the servers). `\+` escapes the plus, `(...)?` makes it optional, `\/\/` escapes the slashes. The second argument is the error message.
- `REDIS_URL: ...regex(/^rediss?:\/\//...)`: `s?` = optional `s`, so both `redis://` and `rediss://` pass.
- `LOG_LEVEL: z.enum([...]).default('info')`.
- `export function loadConfig(env = process.env)`: wrapped in a function **with the env as a parameter** (default: the real one) so tests can call `loadConfig({ fake values })` without changing `process.env`. This is dependency injection in its smallest form.
- `envSchema.safeParse(env)`: checks the data. `safeParse` **returns** `{ success: true, data }` or `{ success: false, error }`. The other method, `parse`, **throws**. We use `safeParse` to build our own message.
- `result.error.issues.map(...)`: each issue has a `path` (e.g. `['PORT']`) and a `message`. We format them as a bullet list.
- **The comment about values is a security rule:** we print variable **names** and problems, never values. A `MONGO_URI` contains the database password, and startup errors end up in log files that many people can read. (The test file checks this.)
- `throw new Error(...)`: stops everything. `server.js` catches it, logs it and exits with code 1.
- `return Object.freeze(result.data)`: `result.data` is the **parsed** result: coerced numbers, defaults filled in. `Object.freeze` makes it read-only, so no code can do `config.PORT = 5` by accident at runtime.
- `const config = loadConfig(); export default config;`: runs once, the first time any file imports `config.js`. ES modules are cached, so every later import gets the **same** object, without re-validating.

**Alternatives:**

| Option | Trade-off |
|---|---|
| Read `process.env.X` directly where needed | No validation: a missing var fails later, deep in a request, with a confusing error. Types are always strings. |
| `envalid` | Purpose-built for env vars, nice. But it's one more library when we already need Zod for request bodies. |
| `node --env-file=.env` instead of dotenv | Built in since Node 20.6. Works, but then `vitest`, scripts and every tool must be started with the flag too. |

### 4.2 `src/lib/logger.js`: structured JSON logs

**`src/lib/logger.js`**

```js
// Tiny structured logger: one JSON object per line.
//
// JSON logs can be searched and filtered by log tools ("show all errors for
// project X") far more easily than free-form text. We keep our own 20-line
// logger for now so there's no magic; it can be swapped for pino later
// without changing call sites.
import config from '../config/config.js';

const LEVELS = { error: 0, warn: 1, info: 2, debug: 3 };
const threshold = LEVELS[config.LOG_LEVEL];

function write(level, msg, fields = {}) {
  if (config.NODE_ENV === 'test') return; // keep test output clean
  if (LEVELS[level] > threshold) return;
  const line = JSON.stringify({ time: new Date().toISOString(), level, msg, ...fields });
  (level === 'error' ? console.error : console.log)(line);
}

export const logger = {
  error: (msg, fields) => write('error', msg, fields),
  warn: (msg, fields) => write('warn', msg, fields),
  info: (msg, fields) => write('info', msg, fields),
  debug: (msg, fields) => write('debug', msg, fields),
};
```

**What it does:** prints one JSON object per line, e.g.
`{"time":"2026-12-13T10:00:00.000Z","level":"info","msg":"gateway listening","port":3000,"env":"development"}`

Line by line:

- `import config from '../config/config.js'`: the logger needs `LOG_LEVEL` and `NODE_ENV`. Note the `.js` extension: **required** in ES modules in Node (CommonJS let you leave it out).
- `const LEVELS = { error: 0, warn: 1, info: 2, debug: 3 }`: lower number = more important.
- `const threshold = LEVELS[config.LOG_LEVEL]`: e.g. `info` → 2. Computed once, not on every log call.
- `function write(level, msg, fields = {})`: the one function that does the work. `fields` = extra key/values, e.g. `{ port: 3000 }`.
- `if (config.NODE_ENV === 'test') return;`: tests would otherwise print hundreds of log lines between test results.
- `if (LEVELS[level] > threshold) return;`: e.g. `debug` (3) > `info` (2) → skipped. So `LOG_LEVEL=info` shows error, warn and info.
- `JSON.stringify({ time: ..., level, msg, ...fields })`: `new Date().toISOString()` gives UTC time in a standard format. `level, msg` is shorthand for `level: level, msg: msg`. `...fields` spreads the extra fields into the same object.
- `(level === 'error' ? console.error : console.log)(line)`: picks a function, then calls it. Errors go to **stderr**, everything else to **stdout**; hosting platforms colour or filter them differently.
- `export const logger = { error: ..., warn: ..., ... }`: so call sites read naturally: `logger.info('mongo connected')`.

**Why JSON logs instead of `console.log('Mongo connected!')`?** In production, logs from many servers go into one tool (Render's log viewer, Datadog, Grafana Loki). JSON lets you filter: "all lines where `level=error` and `requestId=abc`". Free text can only be searched by words.

**Alternatives:** `pino` (the standard fast JSON logger for Node; we'd switch to it in a bigger project: our call sites `logger.info(msg, fields)` would barely change), `winston` (more features, slower, more config). We wrote 20 lines ourselves so there's no magic to learn.

### 4.3 `src/lib/errors.js`: one error class for expected failures

**`src/lib/errors.js`**

```js
// One error class for every "expected" failure (bad input, invalid key,
// rate limited...). Route code just does: throw new AppError(429, 'rate_limited', '...')
// and the error handler turns it into a consistent JSON response.
export class AppError extends Error {
  /**
   * @param {number} status  HTTP status code to send (4xx / 5xx)
   * @param {string} code    stable machine-readable code clients can switch on
   * @param {string} message human-readable explanation
   */
  constructor(status, code, message) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
  }
}
```

- `export class AppError extends Error`: inherits everything from JavaScript's `Error` (message, stack trace) and adds two fields.
- `constructor(status, code, message)`: three things every error response needs:
  - `status`: the HTTP status, e.g. `404`.
  - `code`: a **stable machine-readable** string, e.g. `not_found`. Client code does `if (err.code === 'rate_limited') wait()`. Messages can change wording; codes never change.
  - `message`: for humans.
- `super(message)`: must be called first in a subclass constructor; it runs `Error`'s constructor, which stores the message and captures the stack trace.
- `this.name = 'AppError'`: shows up in logs and stack traces instead of the generic "Error".

**Why a custom class?** Anywhere in the code (a route, a service, a middleware) we can just `throw new AppError(429, 'rate_limited', '...')`. The error handler recognises it with `instanceof AppError` and knows it's a deliberate, safe-to-show error. Any **other** error is a bug, and gets a generic 500 without leaking internals.

**Alternatives:** `http-errors` package (`createError(404, 'msg')`) does the same; separate classes per error (`NotFoundError`, `RateLimitError`) is common in big codebases but is a lot of boilerplate for what is really just three fields.

### 4.4 `src/config/db.js`: MongoDB connection

**`src/config/db.js`**

```js
// MongoDB connection (via Mongoose).
//
// MongoDB is the gateway's long-term memory: projects, API keys and usage
// logs. Mongoose gives us schemas + validation on top of the raw driver.
import mongoose from 'mongoose';
import { logger } from '../lib/logger.js';

export async function connectMongo(uri) {
  // Fail in 5s instead of the default 30s if Mongo isn't reachable at boot.
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 5000 });
  logger.info('mongo connected');

  // Log connection state changes after startup, but never the URI (it may contain a password).
  mongoose.connection.on('disconnected', () => logger.warn('mongo disconnected'));
  mongoose.connection.on('reconnected', () => logger.info('mongo reconnected'));
}

/** True only when the driver has a live connection (readyState 1 = connected). */
export function isMongoReady() {
  return mongoose.connection.readyState === 1;
}

export async function disconnectMongo() {
  await mongoose.disconnect();
}
```

- `import mongoose from 'mongoose'`: Mongoose keeps **one shared connection** inside the module, so any file that imports `mongoose` (e.g. models) uses it automatically once connected.
- `export async function connectMongo(uri)`: `async` because connecting takes time; `server.js` `await`s it.
- `mongoose.connect(uri, { serverSelectionTimeoutMS: 5000 })`: by default Mongoose keeps trying for **30 seconds** before giving up. If the database is down at startup, we'd rather crash in 5 s with a clear error.
- `logger.info('mongo connected')`: note we log a message, **never the URI** (it contains the password).
- `mongoose.connection.on('disconnected', ...)` / `'reconnected'`: after startup, the driver reconnects automatically if the network blips. These listeners only make it visible in the logs.
- `isMongoReady()`: `readyState` is a number: 0 disconnected, **1 connected**, 2 connecting, 3 disconnecting. Used by `/ready`.
- `disconnectMongo()`: closes the connection pool cleanly at shutdown.

### 4.5 `src/config/redis.js`: Redis connection

**`src/config/redis.js`**

```js
// Redis connection (via ioredis).
//
// Redis keeps data in memory, so reads/writes take ~1 ms. The gateway will use
// it for things that run on EVERY request and must be shared by all server
// instances: rate-limit counters, budget reservations, the response cache.
import Redis from 'ioredis';
import { logger } from '../lib/logger.js';

let client = null;

export function connectRedis(url) {
  if (client) return client;

  client = new Redis(url, {
    // Fail fast: if Redis is down, a command errors after 1 retry instead of
    // making the user's request hang while ioredis keeps retrying.
    maxRetriesPerRequest: 1,
    // Don't queue commands while disconnected; error immediately so the
    // caller can decide what to do (e.g. reject with 503).
    enableOfflineQueue: false,
    connectTimeout: 5000,
  });

  // Without an 'error' listener, a Redis outage emits an unhandled 'error'
  // event and crashes the whole process. Log only the error code: messages
  // can include the host, and URLs can include passwords.
  // ioredis retries every few hundred ms while Redis is down, so we log only
  // the FIRST error of an outage, not one line per retry.
  let healthy = true;
  client.on('error', (err) => {
    if (!healthy) return;
    healthy = false;
    logger.warn('redis unavailable, retrying in background', { code: err.code });
  });
  client.on('ready', () => {
    healthy = true;
    logger.info('redis ready');
  });

  return client;
}

export function getRedis() {
  return client;
}

/** 'ready' is ioredis' state for "connected and accepting commands". */
export function isRedisReady() {
  return client?.status === 'ready';
}

export async function disconnectRedis() {
  if (!client) return;
  await client.quit();
  client = null;
}
```

- `let client = null;`: module-level variable: one client shared by the whole app (a **singleton**).
- `if (client) return client;`: calling `connectRedis` twice returns the same client instead of opening a second connection.
- `new Redis(url, { ... })`: ioredis connects **immediately in the background** (not awaited) and keeps reconnecting forever if Redis goes down.
- `maxRetriesPerRequest: 1`: by default, a command waits through 20 reconnection attempts before failing, so a user's request could hang for many seconds. With 1, it fails fast and our code decides what to do (M5: "fail open or closed").
- `enableOfflineQueue: false`: by default, commands sent while disconnected are **queued** and sent later. For a rate-limit check that's useless (the user is waiting now). With `false`, they fail immediately.
- `connectTimeout: 5000`: give up a single connection attempt after 5 s.
- `client.on('error', ...)`: **critical.** In Node, an `EventEmitter` that emits `'error'` with no listener **crashes the process**. Without this, Redis going down would kill the whole gateway.
- `let healthy = true; ... if (!healthy) return;`: while Redis is down, ioredis retries several times a second and emits an error **each time**. We log only the first one per outage, so logs aren't flooded. `err.code` (e.g. `ECONNREFUSED`) is safe to log; the message may include the host.
- `client.on('ready', ...)`: fires when connected and ready for commands; resets `healthy` so the next outage gets logged again.
- `getRedis()`: lets other files get the client without importing the variable directly.
- `isRedisReady()`: `client?.status === 'ready'`. The `?.` (optional chaining) returns `undefined` instead of crashing if `client` is still `null`.
- `disconnectRedis()`: `quit()` sends Redis a polite `QUIT` command (finishes pending replies first). The alternative `disconnect()` cuts the connection immediately.

**Why does Mongo block startup but Redis doesn't?** (see `server.js`): without Mongo we can't check a single API key, so starting is pointless. Redis only powers limits and budgets; a gateway that starts and reports `redis: down` on `/ready` is more useful (and recovers on its own when Redis comes back).

### 4.6 `src/middleware/requestId.js`: a unique ID per request

**`src/middleware/requestId.js`**

```js
// Gives every request a unique ID and returns it in the X-Request-Id header.
//
// When a client reports "my request failed", they send us this ID and we can
// find every log line for exactly that request. If an upstream proxy already
// set an ID we keep it (only if it looks safe), so one ID follows the request
// across systems.
import { randomUUID } from 'node:crypto';

const SAFE_ID = /^[A-Za-z0-9_-]{8,64}$/;

export function requestId(req, res, next) {
  const incoming = req.get('x-request-id');
  req.id = incoming && SAFE_ID.test(incoming) ? incoming : randomUUID();
  res.set('X-Request-Id', req.id);
  next();
}
```

**What is middleware?** A function `(req, res, next)` that Express runs for each request, in the order you `app.use()` them. It can read/modify `req` and `res`, then either call `next()` (pass to the next one) or send a response (stop the chain).

- `import { randomUUID } from 'node:crypto'`: the `node:` prefix makes it clear it's a built-in module, not an npm package. `randomUUID()` → `'3f2c8a1e-...'` (36 characters, random enough that two are never equal).
- `const SAFE_ID = /^[A-Za-z0-9_-]{8,64}$/`: only letters, digits, `_`, `-`, length 8–64. `^` and `$` anchor the whole string.
- `req.get('x-request-id')`: read a request header (case-insensitive).
- `req.id = incoming && SAFE_ID.test(incoming) ? incoming : randomUUID()`: if a proxy in front of us (e.g. a load balancer) already assigned an ID, keep it so one ID follows the request across systems. **But only if it looks safe**: the ID goes into our logs and responses, and an attacker could send `<script>...` or a 10 MB string.
- `res.set('X-Request-Id', req.id)`: send it back, so the client can include it in a bug report.
- `next()`: continue to the next middleware. Forgetting `next()` makes the request hang forever: the most common Express bug.

**Alternatives:** the `express-request-id` package, or `crypto.randomBytes(8).toString('hex')` (shorter IDs). Our own 8 lines need no dependency.

### 4.7 `src/middleware/errorHandler.js`: one error format for everything

**`src/middleware/errorHandler.js`**

```js
// Last stops in the middleware chain.
//
// Every error response has the same shape, so client apps only need to handle one format:
//   { "error": { "code": "rate_limited", "message": "...", "requestId": "..." } }
import { AppError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';

/** No route matched → 404 in our standard format (instead of Express' HTML page). */
export function notFound(req, res, next) {
  next(new AppError(404, 'not_found', `No route for ${req.method} ${req.path}`));
}

// Express recognises an error handler by its 4 arguments, so `next` must stay
// in the signature even though we don't call it.
export function errorHandler(err, req, res, next) {
  let status = 500;
  let code = 'internal_error';
  let message = 'Something went wrong';

  if (err instanceof AppError) {
    ({ status, code, message } = err);
  } else if (err.type === 'entity.parse.failed') {
    // Thrown by express.json() when the body isn't valid JSON.
    status = 400;
    code = 'invalid_json';
    message = 'Request body is not valid JSON';
  } else if (err.type === 'entity.too.large') {
    status = 413;
    code = 'payload_too_large';
    message = 'Request body is too large';
  }

  if (status >= 500) {
    // Unexpected bug: log details server-side, but never leak stack traces to clients.
    logger.error('unhandled error', { requestId: req.id, name: err.name, stack: err.stack });
  }

  res.status(status).json({ error: { code, message, requestId: req.id } });
}
```

- `notFound(req, res, next)`: registered **after** all routes, so it only runs when no route matched. Instead of Express's default HTML "Cannot GET /x" page, it creates an `AppError(404)` and passes it to `next(err)`.
- **`next(err)` vs `next()`:** calling `next` **with an argument** tells Express "an error happened": it skips all normal middleware and jumps to the next **error handler**.
- `errorHandler(err, req, res, next)`: Express decides a function is an error handler by **counting its parameters**: 4 = error handler. That's why `next` stays even though it's unused. Remove it and Express treats this as normal middleware: errors would never reach it.
- Defaults `500 / internal_error / 'Something went wrong'`: used for anything we don't recognise.
- `if (err instanceof AppError) ({ status, code, message } = err)`: destructuring **into existing variables** needs the surrounding `( )`, otherwise JS reads `{` as the start of a block.
- `err.type === 'entity.parse.failed'`: `express.json()` throws this when the body isn't valid JSON (`{"oops":`). Without this branch, a client's typo would be a 500 "server bug" instead of a 400 "your fault".
- `err.type === 'entity.too.large'`: body larger than the 1 MB limit → 413.
- `if (status >= 500) logger.error(...)`: 4xx errors are the **client's** fault (bad key, bad body): normal, not worth an error log. 5xx means **our** bug: log the stack trace with the request ID.
- `res.status(status).json({ error: { code, message, requestId: req.id } })`: the stack trace is **never** sent to the client (it reveals file paths, library versions: useful to attackers).

**Express 5 note:** in Express 4, an error thrown inside an `async` handler was **not** caught: the request hung, or the process crashed with an unhandled rejection, and everyone wrapped handlers in `asyncHandler(...)` or used `express-async-errors`. Express 5 catches rejected promises and forwards them to the error handler automatically. That's why our handlers can simply `throw`.

### 4.8 `src/routes/health.routes.js`: liveness and readiness

**`src/routes/health.routes.js`**

```js
// Two kinds of health check, a standard pattern in deployments:
//
//   GET /health  → liveness:  "is the process alive?" Always 200 if we can answer.
//                  If this fails, the platform should RESTART the server.
//   GET /ready   → readiness: "can we serve real traffic right now?"
//                  Checks MongoDB and Redis. 503 if either is down, so a load
//                  balancer stops sending traffic here, but no restart is needed:
//                  the databases may come back on their own.
import { Router } from 'express';

/**
 * @param {Record<string, () => boolean>} checks e.g. { mongo: isMongoReady, redis: isRedisReady }
 */
export function healthRouter(checks) {
  const router = Router();

  router.get('/health', (req, res) => {
    res.json({ status: 'ok', uptimeSeconds: Math.round(process.uptime()) });
  });

  router.get('/ready', (req, res) => {
    const results = Object.fromEntries(
      Object.entries(checks).map(([name, check]) => [name, check() ? 'up' : 'down']),
    );
    const allUp = Object.values(results).every((s) => s === 'up');
    res.status(allUp ? 200 : 503).json({ status: allUp ? 'ready' : 'not_ready', checks: results });
  });

  return router;
}
```

- `import { Router } from 'express'`: a `Router` is a mini-app with its own routes, mounted later with `app.use(router)`. It keeps route groups in separate files.
- `export function healthRouter(checks)`: a **factory**: we pass in the check functions instead of importing `isMongoReady` here. Tests pass `{ mongo: () => false }` to simulate a dead database without a real one.
- `/health` (**liveness**): "is the process alive?" If it can answer at all, it's alive: always 200. `process.uptime()` = seconds since start; handy to spot restart loops.
- `/ready` (**readiness**): "can I serve real traffic?" 
  - `Object.entries(checks)` → `[['mongo', fn], ['redis', fn]]`.
  - `.map(([name, check]) => [name, check() ? 'up' : 'down'])` → `[['mongo','up'], ['redis','down']]`.
  - `Object.fromEntries(...)` → `{ mongo: 'up', redis: 'down' }`.
  - `.every((s) => s === 'up')`: true only if all are up.
  - `503 Service Unavailable` if any is down.

**Why two endpoints?** Platforms use them differently. A failing **liveness** check means "restart the process". A failing **readiness** check means "stop sending traffic here for now, but don't restart". If we used one endpoint that checks the database, a database blip would make the platform **restart every server**, which doesn't fix the database and makes everything worse. (Kubernetes calls these `livenessProbe` and `readinessProbe`; Render uses one `healthCheckPath`, we point it at `/ready` in M9.)

### 4.9 `src/app.js`: build the app (but don't start it)

**`src/app.js`**

```js
// Builds the Express app WITHOUT starting a server or connecting to databases.
//
// Keeping "build the app" (app.js) separate from "run the app" (server.js)
// lets tests import the app and send fake requests with supertest, with no
// real port and no real databases. Dependencies like health checks are passed
// in (dependency injection), so tests can swap in fakes.
import express from 'express';
import { requestId } from './middleware/requestId.js';
import { notFound, errorHandler } from './middleware/errorHandler.js';
import { healthRouter } from './routes/health.routes.js';
import { isMongoReady } from './config/db.js';
import { isRedisReady } from './config/redis.js';

export function createApp({ checks = { mongo: isMongoReady, redis: isRedisReady } } = {}) {
  const app = express();

  // Don't advertise "X-Powered-By: Express" to attackers.
  app.disable('x-powered-by');

  // Order matters: middleware runs top to bottom for every request.
  app.use(requestId);
  // Parse JSON bodies, capped at 1 MB so one huge request can't eat all memory.
  app.use(express.json({ limit: '1mb' }));

  app.use(healthRouter(checks));
  // Later milestones mount here: /admin (projects, keys) and /v1 (chat).

  app.use(notFound);
  app.use(errorHandler); // must be last
  return app;
}
```

- `export function createApp({ checks = { ... } } = {})`: two layers of defaults:
  - `= {}` at the end: calling `createApp()` with **no argument** works (destructuring `undefined` would crash).
  - `checks = { mongo: isMongoReady, redis: isRedisReady }`: if no `checks` passed, use the real ones.
- `const app = express()`: a new app object each call, so each test gets a fresh app.
- `app.disable('x-powered-by')`: Express adds `X-Powered-By: Express` to every response by default. Telling attackers which framework you use helps them pick exploits.
- `app.use(requestId)`: **first**, so even errors from later middleware have an ID.
- `app.use(express.json({ limit: '1mb' }))`: reads the body, parses JSON into `req.body`. Default limit is 100 KB; chat prompts can be longer, so 1 MB. Without a limit, one huge request could fill memory.
- `app.use(healthRouter(checks))`: no path prefix, so the routes are `/health` and `/ready`.
- `app.use(notFound)` then `app.use(errorHandler)`: **must be last**: Express runs middleware in registration order, so anything registered after them would never run for unmatched routes.
- `return app`: **no `app.listen()` here.**

**Why separate `app.js` (build) from `server.js` (run)?** Tests import `createApp()` and use Supertest, which passes requests directly to the app in memory: no port, no real databases, no shutdown handling. If `app.js` called `listen()` and connected to Mongo on import, every test file would open a real server and real connections.

### 4.10 `src/server.js`: start, and shut down gracefully

**`src/server.js`**

```js
// Entry point: connect to databases, start listening, and shut down cleanly.
import config from './config/config.js';
import { createApp } from './app.js';
import { connectMongo, disconnectMongo } from './config/db.js';
import { connectRedis, disconnectRedis } from './config/redis.js';
import { logger } from './lib/logger.js';

async function start() {
  // Mongo is required to boot: without it we can't look up API keys at all.
  await connectMongo(config.MONGO_URI);

  // Redis connects in the background and reconnects on its own. If it's down,
  // /ready reports it and Redis-dependent features fail fast with clear errors.
  connectRedis(config.REDIS_URL);

  const app = createApp();
  const server = app.listen(config.PORT, () => {
    logger.info('gateway listening', { port: config.PORT, env: config.NODE_ENV });
  });

  // Graceful shutdown: when the platform stops us (deploy, scale down, Ctrl+C),
  // stop accepting NEW connections, let in-flight requests finish, then close
  // the databases. Killing the process instantly would cut off users mid-answer.
  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('shutting down', { signal });

    // Safety net: if something hangs (e.g. a long stream), exit after 10s anyway.
    const forceExit = setTimeout(() => process.exit(1), 10_000);
    forceExit.unref();

    server.close(async () => {
      await Promise.allSettled([disconnectMongo(), disconnectRedis()]);
      logger.info('shutdown complete');
      process.exit(0);
    });
  }

  process.on('SIGINT', () => shutdown('SIGINT')); // Ctrl+C
  process.on('SIGTERM', () => shutdown('SIGTERM')); // Docker / Render stop
}

start().catch((err) => {
  logger.error('failed to start', { name: err.name, message: err.message });
  process.exit(1);
});
```

- `async function start()`: an async function so we can `await` the database connection.
- `await connectMongo(config.MONGO_URI)`: **blocks** startup until Mongo connects (or throws after 5 s).
- `connectRedis(config.REDIS_URL)`: **not awaited**; ioredis connects in the background.
- `const server = app.listen(config.PORT, () => ...)`: starts the HTTP server. `listen` returns Node's `http.Server`, which we need later to close it.
- **Graceful shutdown**, the part interviewers love:
  - When you press Ctrl+C, the OS sends **SIGINT**. When Docker/Render stop a container (deploys!), they send **SIGTERM**, wait ~10–30 s, then send SIGKILL (instant death).
  - Default Node behaviour on SIGTERM: die **immediately**, cutting off every user mid-answer.
  - `process.on('SIGTERM', () => shutdown('SIGTERM'))`: we take over.
  - `let shuttingDown = false; if (shuttingDown) return;`: pressing Ctrl+C twice shouldn't run shutdown twice.
  - `server.close(callback)`: stops accepting **new** connections, waits for **in-flight** requests to finish, **then** calls the callback.
  - In the callback: `Promise.allSettled([disconnectMongo(), disconnectRedis()])`: close both in parallel. `allSettled` (not `all`) waits for both even if one fails; we're exiting anyway.
  - `process.exit(0)`: exit code 0 = success.
  - `const forceExit = setTimeout(() => process.exit(1), 10_000)`: a safety net: if something hangs (a 2-minute stream), exit after 10 s anyway, with code 1 = failure. `10_000` is just `10000`; the underscore is a readability separator.
  - `forceExit.unref()`: normally a pending timer keeps Node alive. `unref()` says "don't keep the process alive just for me": if everything else finishes first, Node can exit without waiting 10 s.
- `start().catch((err) => { ...; process.exit(1); })`: if startup fails (bad config, no Mongo), log it and exit with 1, so the platform sees a failed start. We log `name` and `message` only.

**Alternatives:** the `http-terminator` or `stoppable` packages also close **idle keep-alive** connections (which `server.close` waits on). Our 10 s force-exit covers that case simply.

---

## 5. Tests

Make the folder `tests/` and add two files.

**`tests/config.test.js`**

```js
import { describe, it, expect } from 'vitest';
import { loadConfig } from '../src/config/config.js';

const valid = {
  MONGO_URI: 'mongodb://localhost:27017/x',
  REDIS_URL: 'redis://localhost:6379',
};

describe('loadConfig', () => {
  it('applies defaults and converts PORT to a number', () => {
    const cfg = loadConfig({ ...valid, PORT: '8080' });
    expect(cfg.PORT).toBe(8080);
    expect(cfg.NODE_ENV).toBe('development');
    expect(cfg.LOG_LEVEL).toBe('info');
  });

  it('accepts TLS redis (rediss://) and Atlas (mongodb+srv://) URLs', () => {
    const cfg = loadConfig({
      MONGO_URI: 'mongodb+srv://u:p@cluster.example.net/db',
      REDIS_URL: 'rediss://default:p@host:6379',
    });
    expect(cfg.REDIS_URL.startsWith('rediss://')).toBe(true);
  });

  it('returns a frozen object so config cannot be changed at runtime', () => {
    expect(Object.isFrozen(loadConfig(valid))).toBe(true);
  });

  it('fails fast when a required variable is missing', () => {
    expect(() => loadConfig({ REDIS_URL: valid.REDIS_URL })).toThrow(/MONGO_URI/);
  });

  it('rejects malformed values', () => {
    expect(() => loadConfig({ ...valid, PORT: 'abc' })).toThrow(/PORT/);
    expect(() => loadConfig({ ...valid, REDIS_URL: 'http://nope' })).toThrow(/REDIS_URL/);
  });

  it('never includes secret values in the error message', () => {
    const secret = 'mongodb-but-wrong://user:SUPERSECRET@host';
    let message = '';
    try {
      loadConfig({ ...valid, MONGO_URI: secret });
    } catch (err) {
      message = err.message;
    }
    expect(message).toMatch(/MONGO_URI/);
    expect(message).not.toMatch(/SUPERSECRET/);
  });
});
```

How a Vitest test file works:

- `describe('name', () => { ... })` groups tests. `it('does X', () => { ... })` is one test. `expect(actual).toBe(expected)` is an assertion: if false, the test fails with a diff.
- `toBe` = strict equality (`===`). `toEqual` = deep equality for objects. `toThrow(/regex/)` = the function throws an error whose message matches.

What each test proves:

1. **Defaults and coercion:** `PORT: '8080'` (string) becomes `8080` (number); missing `NODE_ENV` becomes `development`.
2. **Hosted URLs work:** Atlas (`mongodb+srv://`) and Upstash (`rediss://`) formats pass. Without this test, a too-strict regex would only break at deploy time.
3. **Frozen:** config can't be changed at runtime.
4. **Fail fast:** a missing `MONGO_URI` throws, naming the variable.
5. **Malformed values:** `PORT: 'abc'`, `REDIS_URL: 'http://...'` throw.
6. **Secrets never leak:** the error message must mention `MONGO_URI` but must **not** contain `SUPERSECRET`. A security property written as a test, so nobody breaks it later by "improving" the error message.

**`tests/app.test.js`**

```js
import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';

// Fake health checks: no real Mongo/Redis needed for these tests.
const up = () => true;
const down = () => false;

describe('GET /health (liveness)', () => {
  it('returns 200 even when databases are down', async () => {
    const app = createApp({ checks: { mongo: down, redis: down } });
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
  });
});

describe('GET /ready (readiness)', () => {
  it('returns 200 when every dependency is up', async () => {
    const app = createApp({ checks: { mongo: up, redis: up } });
    const res = await request(app).get('/ready');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ready', checks: { mongo: 'up', redis: 'up' } });
  });

  it('returns 503 and names the failing dependency', async () => {
    const app = createApp({ checks: { mongo: up, redis: down } });
    const res = await request(app).get('/ready');
    expect(res.status).toBe(503);
    expect(res.body.checks.redis).toBe('down');
  });
});

describe('request IDs', () => {
  const app = createApp({ checks: {} });

  it('adds an X-Request-Id to every response', async () => {
    const res = await request(app).get('/health');
    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('keeps a safe incoming ID but replaces an unsafe one', async () => {
    const kept = await request(app).get('/health').set('X-Request-Id', 'abc12345');
    expect(kept.headers['x-request-id']).toBe('abc12345');

    const replaced = await request(app).get('/health').set('X-Request-Id', '<script>');
    expect(replaced.headers['x-request-id']).not.toBe('<script>');
  });
});

describe('error handling', () => {
  const app = createApp({ checks: {} });

  it('returns a JSON 404 in the standard error format', async () => {
    const res = await request(app).get('/nope');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('not_found');
    expect(res.body.error.requestId).toBe(res.headers['x-request-id']);
  });

  it('returns 400 invalid_json for a malformed body', async () => {
    const res = await request(app)
      .post('/health')
      .set('Content-Type', 'application/json')
      .send('{"oops":');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('invalid_json');
  });

  it('does not reveal the framework', async () => {
    const res = await request(app).get('/health');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });
});
```

- `import request from 'supertest'`: `request(app).get('/health')` sends a request **directly into** the Express app, no port. It returns a promise of a response with `.status`, `.body`, `.headers`.
- `const up = () => true; const down = () => false;`: fake health checks, passed through `createApp({ checks })`. This is why we made `createApp` take its dependencies as arguments.
- **Liveness test:** even with both databases "down", `/health` is 200.
- **Readiness tests:** all up → 200 with exact body (`toEqual`); one down → 503 and the failing one is named.
- **Request ID tests:** the response header matches the UUID format (`/^[0-9a-f-]{36}$/`); a safe incoming ID is kept; `<script>` is replaced.
- **Error tests:** unknown route → JSON 404 with our format, and the error's `requestId` equals the header; a broken JSON body → 400 `invalid_json` (not 500); no `X-Powered-By` header.
- `.set('Content-Type', 'application/json').send('{"oops":')`: sends raw broken JSON. (`.send(object)` would send valid JSON.)

Run them:

```bash
npm run test:run
```

Expected: `Test Files 2 passed`, `Tests 14 passed`. No database needed for these: neither file connects.

---

## 6. Run it yourself

```bash
cp .env.example .env            # PowerShell: Copy-Item .env.example .env
docker compose up -d            # start MongoDB and Redis
docker compose ps               # wait until both show (healthy)
npm run dev                     # start the gateway with auto-restart
```

You should see:

```text
{"time":"...","level":"info","msg":"mongo connected"}
{"time":"...","level":"info","msg":"gateway listening","port":3000,"env":"development"}
{"time":"...","level":"info","msg":"redis ready"}
```

In a second terminal:

```bash
curl -i http://localhost:3000/health
# HTTP/1.1 200 OK
# X-Request-Id: 6a1f...
# {"status":"ok","uptimeSeconds":4}

curl -i http://localhost:3000/ready
# 200 {"status":"ready","checks":{"mongo":"up","redis":"up"}}

curl -i http://localhost:3000/nope
# 404 {"error":{"code":"not_found","message":"No route for GET /nope","requestId":"..."}}
```

Experiments that teach you something:

1. `docker compose stop redis`, then `curl /ready` → 503 with `"redis":"down"`, but `/health` still 200. The server log shows **one** `redis unavailable` warning, not hundreds. `docker compose start redis` → `/ready` back to 200 without restarting the gateway.
2. Stop the gateway (Ctrl+C) → logs `shutting down` then `shutdown complete`.
3. `docker compose stop mongo`, then `npm run dev` → after ~5 s: `failed to start` and exit. That's fail-fast.
4. Set `PORT=abc` in `.env` and start → `Invalid environment configuration: - PORT: ...`.

---

## 7. Commits

This milestone was committed in small steps. Use the same messages (the [Conventional Commits](https://www.conventionalcommits.org/) format: `type(scope): summary`):

```text
chore: initialize Node project with core dependencies
feat(config): validate environment variables at startup
feat(db): add fail-fast MongoDB and Redis connections
feat(app): health and readiness checks, request IDs, consistent error format
feat(server): entry point with graceful shutdown
chore: add docker compose for MongoDB/Redis and project README
```

Types used in this repo: `feat` (new feature), `fix` (bug fix), `docs`, `test`, `chore` (setup/tooling), `perf`, `build`, `ci`, `deploy`. Push with `git push origin main`.

**Next:** [Chapter 2 · M1: Projects and API keys](02-M1-projects-and-keys.md)
