# Workflows

## 1. Local setup

```bash
git clone https://github.com/Sarthaks-Git/LLM-API-Gateway.git
cd LLM-API-Gateway
npm install
cp .env.example .env        # then fill in the values (see comments in the file)
docker compose up -d        # MongoDB + Redis (or run them locally)
npm run dev                 # http://localhost:3000, restarts on save
```

## 2. Day-to-day development loop

```mermaid
flowchart LR
  A[Pick the next slice] --> B[Write code + tests] --> C{npm run test:run green?}
  C -- no --> B
  C -- yes --> D[Commit: one achievement] --> E[Push] --> A
```

- **One commit = one achievement** (a model, a service, a route, its tests, a doc). Small commits make the history readable and reverts safe.
- **Commit message style** ([Conventional Commits](https://www.conventionalcommits.org/)): `feat(auth): ...`, `fix(redis): ...`, `test: ...`, `docs: ...`, `chore: ...`, `refactor: ...`.
- Never commit `.env` or real keys. `.env.example` documents every variable.

## 3. Tests

| Command | What it does |
|---|---|
| `npm test` | Watch mode |
| `npm run test:run` | Run once (what CI runs) |

Tests use their own environment from `vitest.config.js` (database `llm_gateway_test`, Redis DB 1), so your real `.env` data is never touched.

## 4. Milestone workflow

1. Build the milestone in slices (commit + push each one).
2. Update `docs/ARCHITECTURE.md`, `docs/DECISIONS.md`, `docs/SECURITY.md` and `docs/PROGRESS.md`.
3. Write `docs/milestones/M<n>-<name>.md` (concepts, flow, code walkthrough, Q&A).
4. Tick the milestone in `README.md`.

## 5. Useful commands

```bash
docker compose ps                 # are Mongo/Redis healthy?
docker compose stop redis         # simulate a Redis outage
curl localhost:3000/ready         # readiness
mongosh llm_gateway               # inspect data
redis-cli -n 0 keys '*'           # inspect Redis keys (dev only, never in prod)
```

## 6. Run the whole stack in Docker

```bash
docker compose --profile full up -d --build   # gateway + MongoDB + Redis, http://localhost:3000
docker compose logs -f api        # gateway logs
docker compose --profile full down   # stop (data stays in the mongo-data volume)
```

## 7. CI

Every push and PR runs `.github/workflows/ci.yml`: tests on Node 22 and 24 (real MongoDB + Redis), `npm audit` and a Docker build. Render deploys `main` only when it is green. Check runs with `gh run list`.

## 8. Load tests

See [LOAD-TESTING.md](LOAD-TESTING.md). In short: start the stack, then run `grafana/k6` in Docker against `http://api:3000` with your `ADMIN_API_KEY`.

## 9. Deploy and runbook

Deploy: [DEPLOY.md](DEPLOY.md).

| Situation | Action |
|---|---|
| Revoke a leaked client key | `POST /admin/keys/:id/revoke`: effective immediately on that instance, ≤ 10 s on others |
| A provider is down | Nothing: breaker opens, failover serves fallbacks. Watch `/admin/providers/health` |
| Rotate a provider key | `PUT /admin/providers/:provider/key`, no redeploy |
| Deploy didn't go live | Render logs → `/ready` output: which of mongo/redis is down |
| Bad deploy | Render → Deploys → roll back to the previous one |
