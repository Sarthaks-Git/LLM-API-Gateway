// Authenticates client apps on /v1/* with their project API key.
//
//   Authorization: Bearer gwk_...
//
// 401 = "who are you?": the key is missing or invalid.
// 403 = "I know who you are, but you can't do this": the key lacks a scope.
import { AppError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { getBearerToken } from '../lib/bearer.js';
import { authenticateKey, isCachedKey } from '../services/apiKeys.service.js';
import { effectiveLimits, publicBudget } from '../services/projects.service.js';

/**
 * Builds the auth middleware. With a rate limiter it also THROTTLES FAILED
 * ATTEMPTS per client IP: after `authFailPerMinute` wrong keys, that IP gets
 * 429 before we even look at the database. Brute-forcing a 256-bit key is
 * hopeless anyway, but this stops scanners from hammering Mongo.
 */
export function createAuthKey({ limiter = null, authFailPerMinute = 30 } = {}) {
  const failKey = (req) => `authfail:${req.ip}`;

  async function throttled(req, res) {
    if (!limiter) return false;
    try {
      const r = await limiter.peek(failKey(req), authFailPerMinute);
      if (r.allowed) return false;
      res.set('Retry-After', String(Math.max(1, Math.ceil(r.retryAfterMs / 1000))));
      return true;
    } catch {
      return false; // Redis down: don't lock everyone out over a defence-in-depth check
    }
  }

  function recordFailure(req) {
    limiter?.take(failKey(req), authFailPerMinute).catch((err) => logger.warn('auth-fail counter failed', { name: err.name }));
  }

  return async function authKey(req, res, next) {
    // A key that authenticated moments ago (auth cache hit) skips the Redis
    // round trip of the failed-attempt check: that check exists to protect
    // the database from guessing, and a cache hit doesn't touch the database.
    if (!isCachedKey(getBearerToken(req)) && (await throttled(req, res))) {
      throw new AppError(429, 'too_many_auth_failures', 'Too many invalid API key attempts; try again later');
    }
    try {
      await authenticate(req, res);
    } catch (err) {
      if (err instanceof AppError && err.status === 401) recordFailure(req);
      throw err;
    }
    next();
  };
}

async function authenticate(req, res) {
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
      budget: publicBudget(project),
    };
  } catch (err) {
    if (err instanceof AppError && err.status === 401) {
      res.set('WWW-Authenticate', 'Bearer realm="api", error="invalid_token"');
    }
    throw err;
  }
}

/** Auth without failure throttling (no Redis). */
export const authKey = createAuthKey();

/** Route guard: requireScope('chat') → 403 unless the key has that scope. */
export function requireScope(scope) {
  return (req, res, next) => {
    if (!req.auth?.scopes?.includes(scope)) {
      return next(new AppError(403, 'insufficient_scope', `This API key lacks the "${scope}" scope`));
    }
    next();
  };
}
