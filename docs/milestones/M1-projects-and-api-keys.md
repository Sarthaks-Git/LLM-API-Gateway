# M1: Projects and API Keys

> **Milestone 1 of 10.** The gateway now knows **who is calling**. An operator (you) uses a master admin token to create **projects** and issue **API keys**. Client apps send their key on every `/v1/*` request, and the `authKey` middleware turns it into `req.auth`, which every later feature (rate limits, budgets, usage logs) relies on.

After reading this you should be able to:

- Explain authentication vs authorization, and 401 vs 403.
- Explain why we store a **hash** of each key, and why SHA-256 (not bcrypt) is right for API keys.
- Explain a timing attack and how a constant-time comparison stops it.
- Trace a `/v1/me` request from header to `req.auth`.
- Explain why the unique index, not an "if exists" check, prevents duplicate project names.

**Contents:** [1. Where we are](#1-where-we-are) · [2. Concepts](#2-concepts) · [3. Architecture](#3-architecture) · [4. Flows](#4-request-flows) · [5. Code walkthrough](#5-code-walkthrough-read-in-this-order) · [6. Decisions](#6-decisions-and-trade-offs) · [7. Failure cases](#7-failure-cases) · [8. Run it yourself](#8-run-it-yourself) · [9. Interview Q&A](#9-interview-qa) · [10. Glossary](#10-glossary-and-recap)

---

## 1. Where we are

M0 gave us a pipeline with nothing to protect. M1 adds two doors:

| Door | Who uses it | Credential | Guards |
|---|---|---|---|
| `/admin/*` | The operator (you, later the dashboard) | `ADMIN_API_KEY` from the server env | Create/list/update projects, issue/list/revoke keys |
| `/v1/*` | Client apps (support bot, DevTrack…) | A project API key `gwk_…` | `/v1/me` now, `/v1/chat` in M2 |

```mermaid
flowchart LR
  Op[Operator] -->|Bearer ADMIN_API_KEY| AD["/admin/*"]
  App[Client app] -->|Bearer gwk_...| V1["/v1/*"]
  AD --> S[(MongoDB<br/>projects · apikeys)]
  V1 -->|lookup by SHA-256 hash| S
  classDef new fill:#ffe8d9,stroke:#d9480f,color:#000;
  class AD,V1 new
```

```mermaid
erDiagram
  PROJECT ||--o{ API_KEY : has
  PROJECT {
    ObjectId _id
    string name "unique"
    string description
    string status "active or disabled"
    date createdAt
  }
  API_KEY {
    ObjectId _id
    ObjectId projectId "indexed with createdAt"
    string name
    string prefix "gwk_AbC12345 (display only)"
    string hash "SHA-256, unique"
    array scopes "e.g. chat"
    date expiresAt "null = never"
    date revokedAt "null = active"
    date lastUsedAt
  }
```

## 2. Concepts

### 2.1 Authentication vs authorization (and 401 vs 403)

- **Authentication (authn):** *Who are you?* We check the API key and find the project.
- **Authorization (authz):** *Are you allowed to do this?* We check the key's **scopes**.

| Status | Meaning | Our codes |
|---|---|---|
| **401 Unauthorized** (really "unauthenticated") | We don't know who you are: no credential, or a bad one. Retrying with a good credential can fix it. | `missing_api_key`, `invalid_api_key`, `unauthorized` (admin) |
| **403 Forbidden** | We know who you are, but you may not do this. A new credential for the same identity won't help. | `insufficient_scope` |

A 401 should carry a `WWW-Authenticate` header telling the client which scheme to use. Ours is `Bearer realm="api"`.

▶ Drewity, "Authentication vs Authorization Explained Simply": https://www.youtube.com/watch?v=8mJTmya_O_8
▶ NimblePros, "401 Unauthorized vs 403 Forbidden": https://www.youtube.com/watch?v=TFAWOf0W6vg
▶ Hindi: AndroJavaTech4U, "Authentication and Authorization in Hindi" (the concept part is general; the code is Spring): https://www.youtube.com/watch?v=zUhx5GbroQQ

### 2.2 API keys vs sessions vs JWT

| Method | How it works | Good for |
|---|---|---|
| Session cookie | Server stores a session, browser sends a cookie | Humans logged into a website |
| JWT | Signed token with claims, verified without a DB lookup | Short-lived user tokens across services |
| **API key** | Long random secret, looked up on each request | **Machine-to-machine**: a backend calling an API (Stripe, OpenAI, Gemini all use these) |

Our callers are **servers**, not humans in browsers, so API keys are the industry-standard fit. They're also easy to revoke instantly, which is hard with JWTs (a JWT stays valid until it expires).

We send keys as `Authorization: Bearer <key>` (RFC 6750), the same as OpenAI's API, so existing client libraries work with only a base-URL change.

▶ ByteMonk, "API Authentication: JWT, OAuth2, and More": https://www.youtube.com/watch?v=xJA8tP74KD0
▶ Updraft AI, "Every API Authentication Method Explained (JWT, OAuth2, Sessions, API Keys)": https://www.youtube.com/watch?v=NjdHwYizuNo

### 2.3 Hashing vs encryption vs encoding

| | Reversible? | Needs a key? | Example | Used here for |
|---|---|---|---|---|
| Encoding | Yes, by anyone | No | base64url | Turning random bytes into key text |
| Encryption | Yes, with the key | Yes | AES-256-GCM | Provider keys at rest (M2) |
| **Hashing** | **No** (one-way) | No | SHA-256 | **Storing API keys** |

A hash function turns any input into a fixed-size fingerprint (SHA-256 → 64 hex characters). The same input always gives the same output (so we can **look the key up by its hash**), but you can't run it backwards. If our database leaks, the attacker gets hashes, not working keys.

▶ Ryan Cox, "Hashing vs. Encryption vs. Encoding - In Plain English": https://www.youtube.com/watch?v=kAqAgaLf8bA
▶ learnmeabitcoin, "How Does SHA-256 Work?" (deep dive, optional): https://www.youtube.com/watch?v=f9EbD6iY9zI

### 2.4 Entropy, and why SHA-256 (not bcrypt) is right for API keys

For **passwords** you must use a slow, salted hash (bcrypt, scrypt, Argon2). Humans pick guessable passwords, so an attacker with a leaked hash tries billions of guesses per second, and slowness is the defence.

An **API key** is different. It is 32 bytes from a **cryptographically secure random generator** (`crypto.randomBytes`), which means **256 bits of entropy** (2²⁵⁶ possible keys). Even at a trillion guesses per second, guessing one takes far longer than the age of the universe. There's nothing to "guess", so slowness adds no protection, only latency on every request.

| | Password | Our API key |
|---|---|---|
| Chosen by | A human (low entropy) | `randomBytes(32)` (256 bits) |
| Right hash | bcrypt/Argon2 (slow + salted) | SHA-256 (fast) |
| Salt needed? | Yes, so equal passwords don't share hashes | No: keys are never equal |
| Lookup | Find the user by email, then compare | **Find the key by its hash** (one indexed query) |

The last row matters too: bcrypt uses a random salt, so the same key hashes differently each time and **you can't search by it**. You would have to bcrypt-compare against every key in the database.

▶ PawelCodeStuff, "Why Good Password Hashing is Intentionally Slow": https://www.youtube.com/watch?v=lLDZ9O8E62Y
▶ TheCodeForge, "Why Hashed Passwords Still Get Cracked (Password Salting Explained)": https://www.youtube.com/watch?v=hnzZnvgZ27Q

### 2.5 Key format and prefix

```
gwk_ q3V9xT0b  Lr8...rest of 43 base64url chars
└┬┘ └──┬───┘
 │   prefix (first 12 chars incl. "gwk_") is stored and shown in the dashboard
 └ type marker: grep-able, so secret scanners (and you) can spot a leaked key
```

- **`gwk_` marker:** GitHub, Stripe (`sk_live_`) and OpenAI (`sk-`) do the same. Leaked keys are recognisable, and `looksLikeApiKey()` rejects junk without touching the DB.
- **Prefix:** lets humans tell keys apart ("revoke the `gwk_q3V9xT0b` one") without the secret being stored or shown. 8 random chars out of 43 leaves 210 secret bits, still far beyond guessable.
- **Shown once:** the plaintext exists only in the 201 response (sent with `Cache-Control: no-store`). If it's lost, issue a new key and revoke the old one.

### 2.6 Timing attacks and constant-time comparison

`a === b` on strings stops at the **first differing character**. A wrong guess that shares the first 10 characters takes slightly longer to reject than one that's wrong at character 1. With enough measurements, an attacker can recover a secret one character at a time.

`crypto.timingSafeEqual(a, b)` always compares **every byte**, so the time doesn't depend on where the difference is. It requires equal-length buffers, so `safeEqual()` first SHA-256-hashes both sides (always 32 bytes). That also hides the real token's length.

Where it matters: the **admin token**, which is compared directly. API keys aren't compared as strings at all. We hash them and look them up, so the comparison happens inside MongoDB's index on a value the attacker can't predict.

▶ Joe Grand, "Side Channel Timing Attack Demonstration": https://www.youtube.com/watch?v=2-zQp26nbY8
▶ Ekoparty 2014, Paul McMillan, "Practical String Comparison Timing Attacks" (talk): https://www.youtube.com/watch?v=DLJNryfRSA4

### 2.7 Indexes and unique constraints (and the race they prevent)

An **index** is a sorted lookup structure (a B-tree). Finding a key by `hash` with an index is O(log n), one quick hop, instead of scanning every document.

A **unique index** also makes MongoDB **reject** a second document with the same value (error code `11000`). Why not just check first?

```mermaid
sequenceDiagram
  participant A as Request A
  participant B as Request B
  participant DB as MongoDB
  A->>DB: find name "bot"? → none
  B->>DB: find name "bot"? → none
  A->>DB: insert "bot" ✓
  B->>DB: insert "bot" ✓  ← duplicate! (check-then-act race)
```

With a unique index, the second insert fails **atomically inside the database**, and we translate error 11000 into **409 Conflict**. Rule: *let the database enforce invariants, then translate its errors.*

Our indexes: `projects.name` (unique), `apikeys.hash` (unique, for auth lookups), `apikeys {projectId, createdAt}` (the admin list query).

▶ Miss Xing, "MongoDB - Indexes: Unique Indexes": https://www.youtube.com/watch?v=NwVfABE6EKE
▶ Hindi: Neeraj Garg, "MongoDB Indexes (TTL, Unique, Sparse, Partial, Hidden)": https://www.youtube.com/watch?v=N4ySifaYZiY

### 2.8 Validation at the edge and mass assignment

Each route declares Zod schemas for `params`, `query` and `body`. The `validate()` middleware parses them and puts the **cleaned** values in `req.valid`. Handlers never read raw `req.body`.

That blocks **mass assignment** (OWASP API Top 10): if a handler did `Project.create(req.body)`, a client could send `{"name":"x","status":"active","hash":"..."}` and set fields it shouldn't. Zod objects **strip unknown keys**, so only allow-listed fields ever reach the database. On the way out, `toPublicProject()` / `toPublicKey()` are explicit allow-lists too, which is why the `hash` field can never leak in a response.

Invalid input returns **400 `validation_error`** with `details: [{ field: "body.name", message }]`, every bad field at once.

▶ The Cyber Expert, "API6 - Mass Assignment | crAPI": https://www.youtube.com/watch?v=OTqzAJbjvp0
▶ EasyLearn, "Mastering Mongoose Schema Validation & Error Handling in Express JS": https://www.youtube.com/watch?v=o1TA7pPCKYQ

### 2.9 Layers: routes → services → models

```mermaid
flowchart LR
  R["routes/*.routes.js<br/>HTTP: validate, status codes"] --> S["services/*.service.js<br/>business rules, throws AppError"] --> M["models/*.js<br/>schema + indexes"] --> DB[(MongoDB)]
  MW["middleware/<br/>adminAuth · authKey · validate"] -.-> R
```

- **Routes** know HTTP (status codes, headers) and nothing about business rules.
- **Services** know the rules ("can't issue keys for a disabled project") and nothing about `req`/`res`. They're reusable: the dashboard (M8) will call the same functions.
- **Models** know the data shape and the database constraints.

▶ Sriniously, "What are controllers, services, repositories, middlewares and request context?": https://www.youtube.com/watch?v=hyc-7w3pee8

### 2.10 Idempotency and soft revocation

An operation is **idempotent** if doing it twice has the same effect as doing it once. `POST /admin/keys/:id/revoke` is idempotent: a second call returns the key unchanged, with the original `revokedAt`. That's done atomically with a filtered update:

```js
ApiKey.updateOne({ _id: keyId, revokedAt: null }, { $set: { revokedAt: new Date() } });
```

If the key is already revoked, the filter matches nothing and nothing changes. A network retry can never "re-revoke" it with a new timestamp.

We **revoke instead of delete** (soft revocation): the record stays for audit ("which key made these requests last month?") and usage logs in M3 can still point to it.

▶ Software Developer Diaries, "Idempotency in APIs: you should be aware of this!": https://www.youtube.com/watch?v=t99NvIazD68
▶ Alex Hyett, "Idempotency - What it is and How to Implement it": https://www.youtube.com/watch?v=XAccGbtl3Z8

## 3. Architecture

```mermaid
flowchart TB
  app[app.js] --> health[routes/health]
  app --> admin[routes/admin.routes.js]:::new
  app --> v1[routes/v1.routes.js]:::new
  admin --> adminAuth[middleware/adminAuth.js]:::new
  admin --> validate[middleware/validate.js]:::new
  v1 --> authKey[middleware/authKey.js]:::new
  admin --> ps[services/projects.service.js]:::new
  admin --> ks[services/apiKeys.service.js]:::new
  authKey --> ks
  ps --> P[models/Project.js]:::new
  ks --> K[models/ApiKey.js]:::new
  ks --> lib[lib/apiKeys.js<br/>generate · hash · safeEqual]:::new
  adminAuth --> lib
  classDef new fill:#ffe8d9,stroke:#d9480f,color:#000;
```
*Orange = new in M1.*

Pipeline after M1:

```mermaid
flowchart LR
  A[requestId] --> B[express.json] --> C[health] --> D["/admin → adminAuth → validate → handler"] --> E["/v1 → authKey → handler"] --> F[notFound] --> G[errorHandler]
```

## 4. Request flows

### 4.1 Issuing a key

```mermaid
sequenceDiagram
  participant Op as Operator
  participant R as admin route
  participant S as apiKeys.service
  participant DB as MongoDB
  Op->>R: POST /admin/projects/:id/keys {name}<br/>Authorization: Bearer ADMIN
  R->>R: adminAuth (constant-time) → validate (Zod)
  R->>S: createKey(projectId, body)
  S->>DB: find project (404 if missing, 409 if disabled)
  S->>S: randomBytes(32) → "gwk_..." → SHA-256
  S->>DB: insert {prefix, hash, scopes, expiresAt}
  S-->>R: public key + plaintext
  R-->>Op: 201 + Cache-Control: no-store (only time the key is ever shown)
```

### 4.2 Authenticating a client request

```mermaid
sequenceDiagram
  participant C as Client app
  participant A as authKey
  participant S as authenticateKey
  participant DB as MongoDB
  C->>A: GET /v1/me, Authorization: Bearer gwk_...
  A->>A: no header? → 401 missing_api_key
  A->>S: authenticateKey(token)
  S->>S: format check (junk → 401, no DB hit)
  S->>DB: findOne({hash: sha256(token)}) (unique index)
  S->>S: revoked? expired? → 401 invalid_api_key
  S->>DB: find project → disabled? → 401 invalid_api_key
  S--)DB: lastUsedAt (fire-and-forget, ≤1 write/min)
  A->>A: req.auth = {keyId, projectId, scopes, ...}
  A-->>C: 200 {project, key}
```

## 5. Code walkthrough (read in this order)

### ① `src/lib/apiKeys.js`: the crypto helpers

```js
export function generateApiKey() {
  const key = KEY_PREFIX + randomBytes(32).toString('base64url'); // 256 bits → 43 chars
  return { key, prefix: key.slice(0, 12), hash: hashApiKey(key) };
}
export function hashApiKey(key) { return createHash('sha256').update(key, 'utf8').digest('hex'); }
export function safeEqual(a, b) {
  const ha = createHash('sha256').update(String(a)).digest(); // both 32 bytes
  const hb = createHash('sha256').update(String(b)).digest();
  return timingSafeEqual(ha, hb);
}
```

- `randomBytes` uses the OS's CSPRNG. **Never** use `Math.random()` for secrets: it's predictable.
- `base64url` (not `base64`) avoids `+ / =`, which break in URLs and headers.

### ② `src/models/Project.js` and `src/models/ApiKey.js`

Key lines: `name: { ..., unique: true }`, `hash: { ..., unique: true }`, `scopes: [{ enum: SCOPES }]`, `revokedAt: null`, and `apiKeySchema.index({ projectId: 1, createdAt: -1 })`. `timestamps: true` adds `createdAt`/`updatedAt`. Status (`active/revoked/expired`) is **derived** by `keyStatus()`, not stored, so it can never go stale when `expiresAt` passes.

### ③ `src/middleware/validate.js` + `src/schemas/*`

```js
export function validate(schemas) {
  return (req, res, next) => {
    req.valid = {};
    for (const part of ['params', 'query', 'body']) {
      const result = schemas[part]?.safeParse(req[part] ?? {});
      // success → req.valid[part] = result.data; failure → collect {field, message}
    }
    if (issues.length) return next(new AppError(400, 'validation_error', 'Request is invalid', issues));
    next();
  };
}
```

`objectId` validation turns `/projects/banana` into a 400 instead of a Mongoose `CastError` (which would be a 500). `listQuery` coerces `?limit=20` (a string) into a number between 1 and 100.

### ④ `src/middleware/adminAuth.js`

A factory, `adminAuth(adminKey)`, so tests inject their own token. It reads the bearer token, runs `safeEqual`, and on failure sets `WWW-Authenticate` and returns 401. It's mounted with `router.use()` on the admin router, so **every** admin route is protected, including ones added later.

### ⑤ `src/services/projects.service.js`

```js
const project = await Project.create(data).catch(rethrowDuplicate); // 11000 → 409 conflict
```

`toPublicProject()` is the only output shape. `findByIdAndUpdate(..., { returnDocument: 'after', runValidators: true })` returns the updated doc and applies schema rules (enum, maxlength) to updates too. They're off by default for updates in Mongoose.

### ⑥ `src/services/apiKeys.service.js`

- `createKey`: checks the project exists and is active, then generates and stores the hash. It returns the public fields **plus** `key` once.
- `revokeKey`: the atomic filtered update (§2.10).
- `authenticateKey`: format check → lookup by hash → status checks → project check. **Every failure returns the same `invalid_api_key`**, so an attacker can't tell "doesn't exist" from "revoked" from "expired" (no user enumeration).
- `touchLastUsed`: skips the write if it was updated less than 60 s ago, and its errors are logged but never thrown, so analytics can never break a request.

### ⑦ `src/middleware/authKey.js`

An `async` middleware. In Express 5 a `throw` inside it goes straight to the error handler. It sets `req.auth`. `requireScope('chat')` is a tiny guard returning 403 `insufficient_scope`. M2's `/v1/chat` will use it.

### ⑧ `src/routes/admin.routes.js`, `src/routes/v1.routes.js`, `src/app.js`

| Method | Path | Result |
|---|---|---|
| POST | `/admin/projects` | 201 project · 400 · 409 duplicate |
| GET | `/admin/projects?limit=` | 200 `{data: [...]}` newest first |
| GET | `/admin/projects/:id` | 200 · 404 |
| PATCH | `/admin/projects/:id` | 200 · 400 · 404 · 409 (name/description/status) |
| POST | `/admin/projects/:id/keys` | 201 **with plaintext key** · 404 · 409 disabled |
| GET | `/admin/projects/:id/keys` | 200 list (no key, no hash) |
| POST | `/admin/keys/:id/revoke` | 200 (idempotent) · 404 |
| GET | `/v1/me` | 200 `{project, key}` · 401 |

`createApp({ checks, adminKey })` now also injects the admin key.

### ⑨ Tests (54 total, all passing)

| File | Proves |
|---|---|
| `apiKeys.test.js` | key format, uniqueness of 1,000 keys, hash ≠ key, `safeEqual` on unequal lengths |
| `models.test.js` | defaults, trimming, DB-level duplicate rejection, scope enum |
| `validate.test.js` | coercion, defaults, every bad field listed, unknown fields stripped |
| `adminAuth.test.js` | correct token passes, 4 kinds of bad token → 401 + `WWW-Authenticate` |
| `admin.projects.test.js` | CRUD, 409, 400, 404, pagination order, PATCH validation |
| `admin.keys.test.js` | plaintext once + `no-store`, only the hash stored, expiry, revoke idempotency |
| `authKey.test.js` | valid → 200, junk/unknown/revoked/expired → the same 401, disabled project, `lastUsedAt`, admin token ≠ API key, 403 scope |

Integration tests use the real local MongoDB (database `llm_gateway_test`, dropped before and after each file), with files run one at a time (`fileParallelism: false`).

## 6. Decisions and trade-offs

| Decision | Alternatives | Why |
|---|---|---|
| API keys for clients | JWT, OAuth2 client credentials | Callers are servers. Keys are the industry norm for LLM APIs, revocable instantly, and simple. |
| Store SHA-256 hash only | Store plaintext; encrypt; bcrypt | Leak-safe. A 256-bit random key doesn't need slow hashing, and a deterministic hash allows an indexed lookup. |
| `gwk_` type marker + 12-char display prefix | Opaque random string | Recognisable when leaked. Humans can identify keys without seeing them. |
| Single admin token from env | Admin users + passwords + sessions | One operator, no UI yet. Small attack surface. M8 can add more if needed. |
| Same 401 for every bad-key reason | Distinct "revoked"/"expired" errors | Don't help attackers enumerate keys. The admin API shows the real status. |
| Revoke (soft) instead of delete | Hard delete | Audit trail, and usage logs keep a valid reference. |
| Derived `status` | Stored status field | It can't go stale when `expiresAt` passes. |
| Unique index + translate 11000 | "Find, then insert" | Race-proof. |
| `lastUsedAt` throttled, fire-and-forget | Update on every request | Avoids a DB write per request. Analytics must never fail a request. |
| Real MongoDB in tests | mongodb-memory-server, mocks | Tests the real indexes and errors. CI will run a Mongo service container (M9). |

## 7. Failure cases

| What happens | Result |
|---|---|
| No `Authorization` header on `/v1/*` | 401 `missing_api_key` + `WWW-Authenticate` |
| Junk, unknown, revoked or expired key | 401 `invalid_api_key` (identical for all) |
| Valid key, project disabled | 401 `invalid_api_key`. Re-enabling the project restores access with no new keys needed |
| Key without the required scope | 403 `insufficient_scope` |
| Wrong/missing admin token | 401 `unauthorized` |
| Duplicate project name (even two requests at once) | 409 `conflict` |
| Malformed id, bad body or bad `limit` | 400 `validation_error` with `details` |
| Unknown project/key id | 404 `project_not_found` / `key_not_found` |
| `lastUsedAt` write fails | Logged as a warning. The request still succeeds |
| `ADMIN_API_KEY` missing or < 32 chars | Server refuses to start |

## 8. Run it yourself

Add `ADMIN_API_KEY` to your `.env` (see `.env.example`), then `npm run dev`. In Git Bash:

```bash
ADMIN=$(grep ^ADMIN_API_KEY .env | cut -d= -f2)
J='Content-Type: application/json'

# 1. create a project
curl -s -X POST localhost:3000/admin/projects -H "Authorization: Bearer $ADMIN" -H "$J" -d '{"name":"support-bot"}'
#    → copy the "id"
PID=<paste id>

# 2. issue a key (copy "key", it's shown only once)
curl -s -X POST localhost:3000/admin/projects/$PID/keys -H "Authorization: Bearer $ADMIN" -H "$J" -d '{"name":"dev"}'
KEY=<paste key>

# 3. use it
curl -s localhost:3000/v1/me -H "Authorization: Bearer $KEY"
```

| # | Try | Expect |
|---|---|---|
| 1 | Step 3 above | 200 with your project and key prefix |
| 2 | `curl -i localhost:3000/v1/me` | 401 `missing_api_key` + `WWW-Authenticate` |
| 3 | Change one character of `$KEY` | 401 `invalid_api_key` |
| 4 | `curl localhost:3000/admin/projects` (no token) | 401 `unauthorized` |
| 5 | Create `support-bot` again | 409 `conflict` |
| 6 | `curl -s -X POST .../admin/projects -H ... -d '{"name":""}'` | 400 with `details[0].field = "body.name"` |
| 7 | `mongosh llm_gateway --eval 'db.apikeys.find().pretty()'` | Only `prefix` + `hash`, no plaintext key anywhere |
| 8 | PATCH the project `{"status":"disabled"}`, then step 3 | 401. Set it back to `active` → 200 |
| 9 | `POST /admin/keys/<keyId>/revoke` twice | The same `revokedAt` both times. Step 3 → 401 |
| 10 | `npm run test:run` | 54 passed |

## 9. Interview Q&A

**Q1. How do you store API keys securely?**
I generate 32 random bytes with a CSPRNG, prefix them with `gwk_`, and show the key once. I store only its SHA-256 hash and a short display prefix. On each request I hash the presented key and look it up through a unique index. A database leak exposes only hashes.

**Q2. Why SHA-256 and not bcrypt?**
bcrypt is for low-entropy secrets like passwords, where slowness stops guessing. My keys have 256 bits of entropy, so guessing is already impossible and slowness only adds latency. bcrypt is also salted, so I couldn't look a key up by its hash. I'd have to compare against every key.

**Q3. 401 vs 403?**
401: I can't authenticate you (missing or invalid key), and a valid credential would fix it. 403: I know who you are but you're not allowed (missing scope). I return the same 401 for unknown, revoked and expired keys so attackers can't enumerate them.

**Q4. What's a timing attack and how do you prevent it?**
Normal string comparison exits at the first mismatch, so response time leaks how many leading characters were right. For the admin token I use `crypto.timingSafeEqual` on SHA-256 digests of both values. The digests are always 32 bytes, which also hides the token's length. API keys are looked up by hash, never string-compared.

**Q5. How do you prevent duplicate project names under concurrency?**
A unique index. Checking first and then inserting is a race: two requests can both see "no duplicate". The database enforces uniqueness atomically, and I map error 11000 to 409.

**Q6. How do you stop clients setting fields they shouldn't?**
Zod schemas per route strip unknown fields (mass assignment protection), and handlers only read `req.valid`. Responses go through explicit allow-list serializers, so internal fields like the hash never leak.

**Q7. How does revocation work, and why not delete?**
An atomic `updateOne({_id, revokedAt: null}, {$set: {revokedAt: now}})`. That's idempotent, so a retry doesn't change the timestamp. Keeping the record preserves the audit trail and keeps usage logs' references valid.

**Q8. Updating `lastUsedAt` on every request: any concern?**
Yes. That's a DB write on the hot path. I throttle it to once a minute per key and do it fire-and-forget with logged errors, so it never slows down or fails a request.

**Q9. How do you test auth?**
Integration tests against a real test MongoDB through Supertest cover valid, missing, junk, unknown, revoked and expired keys, disabled projects, scope checks, and confirm the plaintext key never appears in the database.

**Q10. What would you add for a bigger system?**
Brute-force limiting on failed auth (M5 with Redis), caching key lookups briefly in Redis to save a DB hit per request, key rotation with overlapping validity, per-key rate limits and budgets (M5/M6), and an audit log of admin actions.

## 10. Glossary and recap

| Term | Meaning |
|---|---|
| Authentication / authorization | Who are you? / What may you do? |
| API key | Long random secret identifying a calling application |
| Bearer token | `Authorization: Bearer <token>`: whoever holds it is allowed in |
| Hash function | One-way, deterministic fingerprint of data (SHA-256 → 256 bits) |
| Entropy | Unpredictability, in bits. 256 bits = 2²⁵⁶ possibilities |
| CSPRNG | Cryptographically secure random number generator (`crypto.randomBytes`) |
| Salt | Random value mixed into a password hash so equal passwords hash differently |
| Timing attack | Inferring secrets from how long operations take |
| Constant-time compare | A comparison whose duration doesn't depend on the data |
| Unique index | Index that also forbids duplicate values (MongoDB error 11000) |
| Race condition | The outcome depends on the timing of concurrent operations |
| Mass assignment | A client setting fields it shouldn't by sending extra properties |
| Idempotent | Doing it twice = doing it once |
| Soft delete / revoke | Mark inactive instead of deleting, keeping history |
| Scope | A named permission attached to a key (`chat`) |
| User enumeration | Learning which accounts or keys exist from differing error responses |

**Recap checklist: can you…**

- [ ] Explain why the database stores `hash` and `prefix` but never the key?
- [ ] Argue SHA-256 vs bcrypt for API keys in two sentences?
- [ ] Draw the authKey flow (§4.2) from memory?
- [ ] Say why all invalid-key cases return the same error?
- [ ] Explain the check-then-insert race and how the unique index fixes it?
- [ ] Explain how `revokeKey` stays idempotent?
- [ ] Run all 10 experiments in §8?

**Next: M2, provider adapters and `POST /v1/chat`.** We'll call a real LLM (Gemini) behind an adapter interface, with a mock provider for tests and provider keys encrypted at rest.
