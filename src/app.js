// Builds the Express app WITHOUT starting a server or connecting to databases.
//
// Keeping "build the app" (app.js) separate from "run the app" (server.js)
// lets tests import the app and send fake requests with supertest, with no
// real port and no real databases. Dependencies like health checks are passed
// in (dependency injection), so tests can swap in fakes.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import { requestId } from './middleware/requestId.js';
import { notFound, errorHandler } from './middleware/errorHandler.js';
import { healthRouter } from './routes/health.routes.js';
import { adminRouter } from './routes/admin.routes.js';
import { v1Router } from './routes/v1.routes.js';
import config from './config/config.js';
import { isMongoReady } from './config/db.js';
import { isRedisReady, getRedis } from './config/redis.js';
import { createRateLimiter } from './services/rateLimiter.js';
import { createBudgetService } from './services/budget.service.js';
import { createProviders } from './providers/index.js';
import { createProviderRouter } from './providers/router.js';
import { createChaos } from './providers/chaos.js';
import { createUsageRecorder } from './services/usageRecorder.js';
import { UsageLog } from './models/UsageLog.js';
import { configureAuthCache } from './services/authCache.js';

const DASHBOARD_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dashboard/dist');

export function createApp({
  checks = { mongo: isMongoReady, redis: isRedisReady },
  adminKey = config.ADMIN_API_KEY,
  providers = createProviders(),
  usageRecorder = createUsageRecorder({ model: UsageLog }),
  redis = getRedis(),
  rateLimitOptions = { failOpen: config.RATE_LIMIT_FAIL_OPEN, authFailPerMinute: config.AUTH_FAIL_PER_MINUTE },
  trustProxy = config.TRUST_PROXY,
  budgetOptions = { failOpen: config.BUDGET_FAIL_OPEN, defaultMaxTokens: config.BUDGET_DEFAULT_MAX_TOKENS },
  resilience = {
    retries: config.PROVIDER_RETRIES,
    failureThreshold: config.BREAKER_FAILURE_THRESHOLD,
    cooldownMs: config.BREAKER_COOLDOWN_MS,
  },
  chaosEnabled = config.CHAOS_ENABLED,
  corsOrigins = config.CORS_ORIGINS,
  authCacheTtlMs = config.AUTH_CACHE_TTL_MS,
} = {}) {
  const app = express();
  configureAuthCache({ ttlMs: authCacheTtlMs });
  // Behind N proxies, take the client IP from X-Forwarded-For (used for
  // failed-auth throttling). 0 = no proxy: use the socket address.
  app.set('trust proxy', trustProxy);
  const limiter = redis ? createRateLimiter(redis, { prefix: rateLimitOptions.prefix }) : null;
  const budgets = redis ? createBudgetService(redis, { prefix: budgetOptions.prefix }) : null;
  // With chaos enabled, every adapter is wrapped so failures can be injected.
  const chaos = chaosEnabled ? createChaos() : null;
  const router = createProviderRouter({ providers: chaos ? chaos.wrapAll(providers) : providers, ...resilience });
  // server.js flushes this on shutdown.
  app.locals.usageRecorder = usageRecorder;

  // Don't advertise "X-Powered-By: Express" to attackers.
  app.disable('x-powered-by');

  // Order matters: middleware runs top to bottom for every request.
  app.use(requestId);

  // Security headers (M9): HSTS, X-Content-Type-Options: nosniff, frame-ancestors 'none',
  // a Content-Security-Policy for the dashboard (scripts only from our origin), and more.
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'"],
          imgSrc: ["'self'", 'data:'],
          connectSrc: ["'self'"],
          frameAncestors: ["'none'"],
          objectSrc: ["'none'"],
          baseUri: ["'none'"],
          formAction: ["'self'"],
          // HTTPS is enforced by the platform + HSTS; upgrading would break plain-http local runs.
          upgradeInsecureRequests: null,
        },
      },
    }),
  );

  // CORS (M9): only for the listed browser origins. Tokens travel in the
  // Authorization header (never cookies), so credentials mode stays off.
  if (corsOrigins.length) {
    app.use(
      cors({
        origin: corsOrigins,
        methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
        allowedHeaders: ['Authorization', 'Content-Type', 'X-Request-Id'],
        exposedHeaders: ['X-Request-Id', 'Retry-After', 'X-RateLimit-Limit-Requests', 'X-RateLimit-Remaining-Requests',
          'X-RateLimit-Limit-Tokens', 'X-RateLimit-Remaining-Tokens', 'X-Gateway-Provider', 'X-Gateway-Cost-Usd',
          'X-Gateway-Latency-Ms', 'X-Gateway-Fallback-From', 'X-Budget-Remaining-Usd', 'X-Budget-Warning', 'X-Budget-Downgraded-From'],
        maxAge: 600,
      }),
    );
  }
  // Parse JSON bodies, capped at 1 MB so one huge request can't eat all memory.
  app.use(express.json({ limit: '1mb' }));

  app.use(healthRouter(checks));
  app.use('/admin', adminRouter({ adminKey, budgets, router, chaos }));
  app.use('/v1', v1Router({ router, usageRecorder, limiter, rateLimitOptions, budgets, budgetOptions }));

  // The React dashboard (M8), if it has been built (npm run build:dashboard).
  // Static files only: the page asks for the admin token and calls /admin/* itself.
  if (fs.existsSync(path.join(DASHBOARD_DIR, 'index.html'))) {
    app.use(
      '/dashboard',
      express.static(DASHBOARD_DIR, {
        index: 'index.html',
        // Built assets have content hashes in their names, so they can be cached
        // for a long time; index.html must always be revalidated to pick up new builds.
        setHeaders: (res, file) =>
          res.set('Cache-Control', file.endsWith('.html') ? 'no-cache' : 'public, max-age=31536000, immutable'),
      }),
    );
  }

  app.use(notFound);
  app.use(errorHandler); // must be last
  return app;
}
