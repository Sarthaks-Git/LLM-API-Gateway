# Security

> Living document: each milestone adds the threats it introduces and how they're handled. Last update: **M0**.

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

## Known gaps (planned)

- Client authentication: **M1**.
- Brute-force / abuse limiting: **M5**.
- Security headers (helmet), CORS policy, `npm audit` in CI: **M9**.
