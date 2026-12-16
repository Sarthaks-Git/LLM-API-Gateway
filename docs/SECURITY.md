# Security

> Living document: each milestone adds the threats it introduces and how they're handled. Last update: **M1**.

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

## Known gaps (planned)

- Brute-force / abuse limiting (failed-auth throttling per IP): **M5**.
- Admin token rotation without redeploy, and an admin audit log: considered for **M8**.
- Security headers (helmet), CORS policy, `npm audit` in CI: **M9**.
