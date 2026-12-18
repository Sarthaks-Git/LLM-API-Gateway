# Security

> Living document: each milestone adds the threats it introduces and how they're handled. Last update: **M8**.

## Principles

1. **Validate at the edge.** Every input (env, headers, bodies, params) is parsed with a schema before use.
2. **Secrets never leave.** Never logged, never echoed in responses, never committed.
3. **Fail safe.** Unknown errors become a generic 500. Missing config stops the boot.
4. **Least information.** No stack traces, framework banners or internal IDs in client responses.

## Threats and mitigations

| # | Threat | Mitigation | Where | Since |
|---|---|---|---|---|
| T1 | Secrets leaked through config error messages | Config errors print the variable name, never the value | `src/config/config.js` | M0 |
| T2 | Secrets leaked in logs | Connection strings and raw driver errors are never logged | `src/config/*.js` | M0 |
| T3 | Stack traces / internals exposed to clients | Generic 500 body. Stack logged server-side only | `src/middleware/errorHandler.js` | M0 |
| T4 | Framework fingerprinting | `x-powered-by` disabled | `src/app.js` | M0 |
| T5 | Memory exhaustion from huge bodies | `express.json({ limit: '1mb' })` → 413 | `src/app.js` | M0 |
| T6 | Log injection through request IDs | Incoming `X-Request-Id` accepted only if it matches `^[A-Za-z0-9_-]{8,64}$` | `src/middleware/requestId.js` | M0 |
| T7 | Committing secrets | `.env*` gitignored. Only `.env.example` is committed | `.gitignore` | M0 |
| T8 | Unauthenticated access to admin/client APIs | Bearer auth on every `/admin/*` (router-level) and `/v1/*` route | `adminAuth.js`, `authKey.js` | M1 |
| T9 | Database leak exposes usable keys | Only the SHA-256 hash + a 12-char prefix are stored. The plaintext is shown once with `Cache-Control: no-store` | `lib/apiKeys.js`, `apiKeys.service.js` | M1 |
| T10 | Guessing keys | 256-bit CSPRNG keys. Format check before any DB work | `lib/apiKeys.js` | M1 |
| T11 | Timing attack on the admin token | `crypto.timingSafeEqual` over SHA-256 digests (also hides the length) | `lib/apiKeys.js` | M1 |
| T12 | Key enumeration through error differences | Identical `401 invalid_api_key` for unknown/revoked/expired/disabled | `apiKeys.service.js` | M1 |
| T13 | Mass assignment | Zod strips unknown fields. Handlers read only `req.valid`. Allow-list serializers on output | `validate.js`, `schemas/`, services | M1 |
| T14 | Weak admin secret | Boot fails if `ADMIN_API_KEY` < 32 chars | `config.js` | M1 |
| T15 | NoSQL injection / CastErrors through ids | ObjectIds validated by regex before any query. Bodies are typed by Zod, so `{"$gt": ""}` is rejected | `schemas/common.js` | M1 |
| T16 | Lost or compromised key | Instant revoke, optional expiry, disable a whole project | admin API | M1 |
| T17 | DB leak exposes provider keys | AES-256-GCM encryption at rest; `ENCRYPTION_KEY` only in env; boot fails unless it's 32 bytes | `lib/crypto.js`, `providerKeys.service.js` | M2 |
| T18 | Tampered ciphertext in DB | GCM auth tag verified on decrypt; tampering throws instead of returning a wrong key | `lib/crypto.js` | M2 |
| T19 | Provider key exposed via API or logs | Admin responses show only `…last4`; key sent in `x-goog-api-key` header, not URL; never logged | admin routes, `gemini.js` | M2 |
| T20 | Upstream error details leaking to clients | Provider errors mapped to fixed codes/messages; upstream text logged server-side only | `providers/errors.js`, `chat.service.js` | M2 |
| T21 | Resource exhaustion from hung providers | Timeout on every provider call (`PROVIDER_TIMEOUT_MS`); call aborted when the client disconnects | `gemini.js`, `v1.routes.js` | M2 |
| T22 | Calling arbitrary/expensive models; prototype tricks | Model catalog allowlist with `Object.hasOwn`; Zod limits on messages, sizes, `max_tokens`, `temperature` | `catalog.js`, `chat.schemas.js` | M2 |
| T23 | Unauthorized use of chat | `requireScope('chat')` on `/v1/chat` | `v1.routes.js` | M2 |
| T24 | Reading another project's usage (IDOR) | `/v1/usage` derives the project from the authenticated key, not from input | `v1.routes.js` | M3 |
| T25 | Memory exhaustion while the DB is down | Usage queue capped at 10,000 rows (drop oldest) | `usageRecorder.js` | M3 |
| T26 | Unbounded log growth / storing data forever | TTL index deletes usage rows after `USAGE_RETENTION_DAYS`; no prompts or answers are stored, only counts | `UsageLog.js` | M3 |
| T28 | Memory exhaustion from slow streaming clients | Backpressure: wait for `'drain'` before pulling more from the provider | `lib/sse.js`, `chatStream.js` | M4 |
| T29 | Paying for abandoned streams / leaked upstream sockets | Client disconnect aborts the provider request (generator `finally`) | `chatStream.js`, `gemini.js` | M4 |
| T30 | Hung streams holding connections | Idle timeout per stream | `gemini.js` | M4 |
| T31 | Internal errors leaking mid-stream | Mid-stream failures send only `{code,message,requestId}`; stacks stay in server logs | `chatStream.js` | M4 |
| T32 | Abuse / runaway clients burning quota and money | Per-project RPM + TPM token buckets, 429 + `Retry-After` | `rateLimit.js`, `tokenBucket.lua` | M5 |
| T33 | Race conditions letting requests past the limit | Atomic Lua script; tested with 100 concurrent requests | `tokenBucket.lua` | M5 |
| T34 | Key scanning / brute force hammering the DB | Failed-auth throttling per IP before the DB lookup | `authKey.js` | M5 |
| T35 | IP spoofing via `X-Forwarded-For` | Only `TRUST_PROXY` hops trusted (default 0) | `app.js`, `config.js` | M5 |
| T36 | Redis outage taking the gateway down | Fail-fast client + fail-open option; throttling never locks users out | `rateLimit.js`, `authKey.js` | M5 |
| T37 | Runaway spend / bill shock | Monthly budgets with atomic reservations; 402, downgrade or warn | `enforceBudget.js`, `budgetReserve.lua` | M6 |
| T38 | Concurrent requests overspending together | Reservations counted in the atomic check; tested with 50 concurrent reservations | `budgetReserve.lua` | M6 |
| T39 | Budget bypass during Redis outages | Fail closed for budgeted projects (configurable) | `enforceBudget.js` | M6 |
| T40 | Downgrading to arbitrary models | `downgradeModel` must be in the catalog | `admin.schemas.js` | M6 |
| T41 | Retry storms amplifying a provider outage | Bounded retries, full jitter, circuit breakers | `resilience.js` | M7 |
| T42 | Fault injection abused in production | Chaos routes only exist with `CHAOS_ENABLED=true` (default false), admin-only, validated input | `app.js`, `admin.routes.js` | M7 |
| T43 | Leaking provider details on failover | Upstream messages logged, never forwarded; client sees only kind-based errors | `errors.js` | M7 |
| T44 | Dashboard token theft | Token only in sessionStorage (per tab), never in URLs or cookies; 401 clears it | `dashboard/src/api.js` | M8 |
| T45 | Expensive dashboard queries | Indexed `$match`, bucket-size range caps (≤ ~1,500 points), top-N limits before `$lookup`; admin-only | `dashboard.service.js`, `schemas/common.js` | M8 |
| T46 | XSS / clickjacking against the dashboard (admin token theft) | Strict CSP (`'self'` only, no inline scripts, `connect-src 'self'`, `frame-ancestors 'none'`), helmet headers | `app.js` | M9 |
| T47 | Other websites' JavaScript calling the API | No CORS by default; exact-origin allow-list, no credentials | `app.js`, `CORS_ORIGINS` | M9 |
| T48 | Container compromise escalating | Non-root user, root-owned code, read-only filesystem, `no-new-privileges` | `Dockerfile`, `docker-compose.yml` | M9 |
| T49 | Secrets baked into the image | `.dockerignore` excludes `.env*`, `.git`; secrets only via platform env vars | `.dockerignore`, `render.yaml` | M9 |
| T50 | Known-vulnerable dependencies shipped | `npm audit --omit=dev --audit-level=high` in CI for server and dashboard | `ci.yml` | M9 |
| T51 | Broken build reaching production | Deploy only after CI passes; traffic only after `/ready` = 200 | `render.yaml` | M9 |
| T52 | Revoked key still accepted (auth cache) | Admin changes clear the cache; TTL 10 s bounds other instances; expiry re-checked on every hit | `authCache.js` | M9 |
| T53 | Memory exhaustion via the auth cache | Only successful lookups cached; capped at 10,000 entries | `authCache.js` | M9 |
| T54 | Database reachable from the internet (free tier) | Generated password, TLS (`mongodb+srv`, `rediss`); static egress IP allow-list on paid plans | `docs/DEPLOY.md` | M9 |
| T27 | Expensive report queries | Range limited to 366 days; queries use the `{projectId, createdAt}` index | `schemas/common.js`, `UsageLog.js` | M3 |

## Known gaps (planned)

- `ENCRYPTION_KEY` rotation tooling (the `v1:` prefix makes it possible): later.
- Admin token rotation without redeploy, and an admin audit log: considered for **M8**.
- Instant cross-instance auth-cache invalidation (Redis pub/sub): later; today bounded by a 10 s TTL.
- Static egress IPs + database IP allow-listing: needs a paid hosting plan.
