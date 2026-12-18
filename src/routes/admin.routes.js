// Operator API: manage projects and their API keys.
// Every route here requires the admin token (router-level middleware).
import { Router } from 'express';
import { adminAuth } from '../middleware/adminAuth.js';
import { validate } from '../middleware/validate.js';
import { idParams, listQuery, rangeQuery, usageLogsQuery, dashboardQuery } from '../schemas/common.js';
import {
  createProjectBody,
  updateProjectBody,
  createKeyBody,
  providerParams,
  setProviderKeyBody,
  chaosParams,
  chaosBody,
} from '../schemas/admin.schemas.js';
import * as projects from '../services/projects.service.js';
import * as keys from '../services/apiKeys.service.js';
import * as providerKeys from '../services/providerKeys.service.js';
import * as usage from '../services/usage.service.js';
import * as dashboard from '../services/dashboard.service.js';
import { budgetReport } from '../services/budget.service.js';
import { AppError } from '../lib/errors.js';

export function adminRouter({ adminKey, budgets = null, router: providerRouter = null, chaos = null }) {
  const router = Router();
  router.use(adminAuth(adminKey));

  router.post('/projects', validate({ body: createProjectBody }), async (req, res) => {
    res.status(201).json(await projects.createProject(req.valid.body));
  });

  router.get('/projects', validate({ query: listQuery }), async (req, res) => {
    res.json({ data: await projects.listProjects(req.valid.query) });
  });

  router.get('/projects/:id', validate({ params: idParams }), async (req, res) => {
    res.json(await projects.getProject(req.valid.params.id));
  });

  router.patch(
    '/projects/:id',
    validate({ params: idParams, body: updateProjectBody }),
    async (req, res) => {
      res.json(await projects.updateProject(req.valid.params.id, req.valid.body));
    },
  );

  // ---- API keys ----

  router.post(
    '/projects/:id/keys',
    validate({ params: idParams, body: createKeyBody }),
    async (req, res) => {
      const created = await keys.createKey(req.valid.params.id, req.valid.body);
      // The plaintext key is in this response and nowhere else, ever.
      // no-store stops proxies and browsers from caching it.
      res.set('Cache-Control', 'no-store');
      res.status(201).json(created);
    },
  );

  router.get(
    '/projects/:id/keys',
    validate({ params: idParams, query: listQuery }),
    async (req, res) => {
      res.json({ data: await keys.listKeys(req.valid.params.id, req.valid.query) });
    },
  );

  router.post('/keys/:id/revoke', validate({ params: idParams }), async (req, res) => {
    res.json(await keys.revokeKey(req.valid.params.id));
  });

  // ---- dashboard (M8): gateway-wide analytics, optional ?projectId= ----

  router.get('/dashboard/overview', validate({ query: dashboardQuery }), async (req, res) => {
    res.json(await dashboard.overview(req.valid.query));
  });

  router.get('/dashboard/timeseries', validate({ query: dashboardQuery }), async (req, res) => {
    res.json(await dashboard.timeseries(req.valid.query));
  });

  // ---- usage ----

  router.get('/projects/:id/usage', validate({ params: idParams, query: rangeQuery }), async (req, res) => {
    res.json(await usage.summarizeUsage(req.valid.params.id, req.valid.query));
  });

  router.get(
    '/projects/:id/usage/logs',
    validate({ params: idParams, query: usageLogsQuery }),
    async (req, res) => {
      res.json({ data: await usage.listUsageLogs(req.valid.params.id, req.valid.query) });
    },
  );

  router.get('/projects/:id/budget', validate({ params: idParams }), async (req, res) => {
    const project = await projects.getProjectOrThrow(req.valid.params.id);
    res.json(await budgetReport(budgets, req.valid.params.id, projects.publicBudget(project)));
  });

  // ---- provider keys (the gateway's own Gemini/Groq keys) ----
  // Responses only ever contain a masked hint ("…a1B2"), never the key.

  // Circuit-breaker state per provider (M7).
  router.get('/providers/health', (req, res) => {
    res.json({ data: providerRouter?.health() ?? [] });
  });

  router.get('/providers', async (req, res) => {
    res.json({ data: await providerKeys.listProviderKeys() });
  });

  router.put(
    '/providers/:provider/key',
    validate({ params: providerParams, body: setProviderKeyBody }),
    async (req, res) => {
      res.json(await providerKeys.setProviderKey(req.valid.params.provider, req.valid.body.apiKey));
    },
  );

  router.delete('/providers/:provider/key', validate({ params: providerParams }), async (req, res) => {
    const removed = await providerKeys.deleteProviderKey(req.valid.params.provider);
    if (!removed) throw new AppError(404, 'provider_key_not_found', 'No stored key for this provider');
    res.status(204).end();
  });

  // ---- chaos switch (only exists when CHAOS_ENABLED=true) ----
  if (chaos) {
    router.get('/chaos', (req, res) => res.json({ data: chaos.list() }));

    router.put('/chaos/:provider', validate({ params: chaosParams, body: chaosBody }), (req, res) => {
      const { provider } = req.valid.params;
      if (!providerRouter?.providers[provider]) throw new AppError(404, 'provider_not_found', 'Unknown provider');
      chaos.set(provider, req.valid.body);
      res.json({ data: chaos.list() });
    });

    router.delete('/chaos', (req, res) => {
      chaos.clear();
      res.status(204).end();
    });
  }

  return router;
}
