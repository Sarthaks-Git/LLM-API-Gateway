// Client-facing API. Every route needs a valid project API key.
import { Router } from 'express';
import { authKey, requireScope } from '../middleware/authKey.js';
import { validate } from '../middleware/validate.js';
import { chatBody } from '../schemas/chat.schemas.js';
import { AppError } from '../lib/errors.js';
import { listModels } from '../providers/catalog.js';
import { runChat, toChatCompletion } from '../services/chat.service.js';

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

export function v1Router({ providers }) {
  const router = Router();
  router.use(authKey);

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

  router.post('/chat', requireScope('chat'), validate({ body: chatBody }), async (req, res) => {
    const body = req.valid.body;
    if (body.stream) {
      throw new AppError(400, 'streaming_not_supported', 'Streaming is not supported yet; omit "stream"');
    }
    const out = await runChat({ providers, body, signal: clientGoneSignal(res), requestId: req.id });
    res.set('X-Gateway-Provider', out.model.provider);
    res.set('X-Gateway-Latency-Ms', String(out.latencyMs));
    res.json(toChatCompletion(out));
  });

  return router;
}
