# Progress

| Milestone | Status | Date | Guide |
|---|---|---|---|
| M0 Project skeleton | ✅ Done | 2026-12-13 | [M0](milestones/M0-project-skeleton.md) |
| M1 Projects + API keys | ✅ Done | 2026-12-16 | [M1](milestones/M1-projects-and-api-keys.md) |
| M2 Provider adapters + `POST /v1/chat` | ⏳ Planned | | |
| M3 Usage + cost logging | ⏳ Planned | | |
| M4 SSE streaming | ⏳ Planned | | |
| M5 Redis rate limits | ⏳ Planned | | |
| M6 Budgets | ⏳ Planned | | |
| M7 Groq, retries, circuit breaker, failover | ⏳ Planned | | |
| M8 Dashboard | ⏳ Planned | | |
| M9 Production: Docker, CI, deploy, load tests | ⏳ Planned | | |
| M10 Caching (optional) | ⏳ Planned | | |

## Log

### 2026-12-13: M0
- Express 5 skeleton, Zod config, Mongo + Redis fail-fast connections, `/health` + `/ready`, request IDs, error envelope, graceful shutdown, Docker Compose, 14 tests.

### 2026-12-16: M1
- Converted the M0 guide to Markdown. Added the architecture, decisions, workflows, security and progress docs.
- `ADMIN_API_KEY` config. Key helpers (generate, SHA-256 hash, constant-time compare).
- `Project` and `ApiKey` models with unique indexes.
- Zod `validate` middleware. Error envelope gains `details`.
- Admin auth. Project CRUD. Issue/list/revoke keys (plaintext shown once).
- `authKey` middleware, `requireScope`, `GET /v1/me`.
- 54 tests. Live smoke test passed (create → issue → use → revoke → 401).
- **Next (M2):** provider adapter interface, mock + Gemini, `POST /v1/chat`, provider keys encrypted with AES-256-GCM.
