// Authenticates client apps on /v1/* with their project API key.
//
//   Authorization: Bearer gwk_...
//
// 401 = "who are you?": the key is missing or invalid.
// 403 = "I know who you are, but you can't do this": the key lacks a scope.
import { AppError } from '../lib/errors.js';
import { getBearerToken } from '../lib/bearer.js';
import { authenticateKey } from '../services/apiKeys.service.js';
import { effectiveLimits } from '../services/projects.service.js';

export async function authKey(req, res, next) {
  const token = getBearerToken(req);
  if (!token) {
    res.set('WWW-Authenticate', 'Bearer realm="api"');
    throw new AppError(401, 'missing_api_key', 'Send your API key as "Authorization: Bearer <key>"');
  }
  try {
    const { key, project } = await authenticateKey(token);
    // Everything later in the pipeline (rate limits, budgets, usage logs)
    // reads the caller's identity from here.
    req.auth = {
      keyId: String(key._id),
      keyName: key.name,
      keyPrefix: key.prefix,
      scopes: key.scopes,
      projectId: String(project._id),
      projectName: project.name,
      limits: effectiveLimits(project),
    };
  } catch (err) {
    if (err instanceof AppError && err.status === 401) {
      res.set('WWW-Authenticate', 'Bearer realm="api", error="invalid_token"');
    }
    throw err;
  }
  next();
}

/** Route guard: requireScope('chat') → 403 unless the key has that scope. */
export function requireScope(scope) {
  return (req, res, next) => {
    if (!req.auth?.scopes?.includes(scope)) {
      return next(new AppError(403, 'insufficient_scope', `This API key lacks the "${scope}" scope`));
    }
    next();
  };
}
