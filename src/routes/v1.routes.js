// Client-facing API. Every route needs a valid project API key.
// M2 adds POST /v1/chat here.
import { Router } from 'express';
import { authKey } from '../middleware/authKey.js';

export function v1Router() {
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

  return router;
}
