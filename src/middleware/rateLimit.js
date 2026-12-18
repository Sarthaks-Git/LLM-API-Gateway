// Enforces each project's requests-per-minute and tokens-per-minute limits.
//
// Response headers (same names OpenAI uses, so clients can back off politely):
//   X-RateLimit-Limit-Requests / X-RateLimit-Remaining-Requests
//   X-RateLimit-Limit-Tokens   / X-RateLimit-Remaining-Tokens
//   Retry-After: <seconds>      (only on 429)
import { AppError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';

/**
 * @param {ReturnType<import('../services/rateLimiter.js').createRateLimiter> | null} limiter
 * @param {{ failOpen: boolean }} opts
 */
export function rateLimit(limiter, { failOpen }) {
  return async (req, res, next) => {
    if (!limiter) return next(); // no Redis configured (e.g. some tests): limits off

    const { projectId, limits } = req.auth;
    const l = { rpm: limits.requestsPerMinute, tpm: limits.tokensPerMinute };

    let result;
    try {
      result = await limiter.check(projectId, l);
    } catch (err) {
      // Redis is down. Fail OPEN = keep serving without limits (availability);
      // fail CLOSED = refuse everything (strictness). Configurable.
      logger.warn('rate limiter unavailable', { name: err.name, failOpen });
      if (failOpen) return next();
      throw new AppError(503, 'rate_limiter_unavailable', 'Rate limiting is temporarily unavailable');
    }

    res.set('X-RateLimit-Limit-Requests', String(l.rpm));
    res.set('X-RateLimit-Remaining-Requests', String(result.requests.remaining));
    if (result.tokens) {
      res.set('X-RateLimit-Limit-Tokens', String(l.tpm));
      res.set('X-RateLimit-Remaining-Tokens', String(result.tokens.remaining));
    }

    if (!result.allowed) {
      const b = result[result.reason];
      res.set('Retry-After', String(Math.max(1, Math.ceil(b.retryAfterMs / 1000))));
      throw new AppError(429, 'rate_limited', `Rate limit exceeded (${result.reason} per minute)`, {
        limit: result.reason,
        retryAfterMs: b.retryAfterMs,
      });
    }

    // After the response (success, error, stream or disconnect), charge the
    // tokens the request really used against the tokens-per-minute bucket.
    res.once('close', () => {
      const u = res.locals.usage;
      if (!u) return;
      limiter
        .charge(projectId, l, u.promptTokens + u.completionTokens)
        .catch((err) => logger.warn('rate limit charge failed', { name: err.name }));
    });
    next();
  };
}
