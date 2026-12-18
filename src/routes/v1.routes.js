// Client-facing API. Every route needs a valid project API key.
import { Router } from 'express';
import { createAuthKey, requireScope } from '../middleware/authKey.js';
import { rateLimit } from '../middleware/rateLimit.js';
import { enforceBudget } from '../middleware/enforceBudget.js';
import { validate } from '../middleware/validate.js';
import { chatBody } from '../schemas/chat.schemas.js';
import { listModels } from '../providers/catalog.js';
import { runChat, toChatCompletion } from '../services/chat.service.js';
import { trackUsage } from '../middleware/trackUsage.js';
import { handleChatStream } from './chatStream.js';
import { costNanoUsd, nanoToUsd } from '../lib/cost.js';
import { rangeQuery } from '../schemas/common.js';
import { summarizeUsage } from '../services/usage.service.js';
import { budgetReport } from '../services/budget.service.js';

/** An AbortSignal that fires if the client hangs up before we answer. */
function clientGoneSignal(res) {
  const controller = new AbortController();
  // Listen on the RESPONSE: req 'close' also fires once the request body has
  // been fully read, which would abort every request. res 'close' before the
  // response finished means the connection really dropped.
  res.on('close', () => {
    if (!res.writableFinished) controller.abort(new Error('client disconnected'));
  });
  return controller.signal;
}

export function v1Router({ router: providerRouter, usageRecorder, limiter, rateLimitOptions, budgets = null, budgetOptions = {} }) {
  const { providers } = providerRouter;
  const router = Router();
  router.use(createAuthKey({ limiter, authFailPerMinute: rateLimitOptions.authFailPerMinute }));

  // "Who am I?": lets a client check its key works, without spending tokens.
  router.get('/me', (req, res) => {
    const a = req.auth;
    res.json({
      project: { id: a.projectId, name: a.projectName },
      key: { id: a.keyId, name: a.keyName, prefix: a.keyPrefix, scopes: a.scopes },
    });
  });

  // Models a client can ask for (only those whose provider is wired up).
  router.get('/models', (req, res) => {
    res.json({ object: 'list', data: listModels().filter((m) => providers[m.provider]) });
  });

  // A client can see its OWN project's usage (never another project's:
  // the project id comes from the authenticated key, not from the URL).
  router.get('/usage', validate({ query: rangeQuery }), async (req, res) => {
    res.json(await summarizeUsage(req.auth.projectId, req.valid.query));
  });

  router.get('/budget', async (req, res) => {
    res.json(await budgetReport(budgets, req.auth.projectId, req.auth.budget));
  });

  // trackUsage goes BEFORE validation so even rejected requests are logged.
  // Order: log everything → permission → rate limits → validate → budget → run.
  router.post(
    '/chat',
    trackUsage(usageRecorder),
    requireScope('chat'),
    rateLimit(limiter, { failOpen: rateLimitOptions.failOpen }),
    validate({ body: chatBody }),
    enforceBudget(budgets, budgetOptions),
    async (req, res) => {
      const body = req.valid.body;
      const signal = clientGoneSignal(res);
      if (body.stream) return handleChatStream(req, res, { router: providerRouter, body, signal });

      const out = await runChat({
        router: providerRouter,
        body,
        signal,
        requestId: req.id,
        onResolved: (m, requested) => {
          res.locals.model = m.id;
          res.locals.provider = m.provider;
          res.locals.fallbackFrom = m.id !== requested.id ? requested.id : undefined;
        },
      });
      res.locals.usage = out.result.usage; // for the usage tracker
      res.set('X-Gateway-Provider', out.model.provider);
      if (out.model.id !== out.requested.id) res.set('X-Gateway-Fallback-From', out.requested.id);
      res.set('X-Gateway-Cost-Usd', nanoToUsd(costNanoUsd(out.model.price, out.result.usage)).toFixed(9));
      res.set('X-Gateway-Latency-Ms', String(out.latencyMs));
      res.json(toChatCompletion(out));
    },
  );

  return router;
}
