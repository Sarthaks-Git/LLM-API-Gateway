// Builds the Express app WITHOUT starting a server or connecting to databases.
//
// Keeping "build the app" (app.js) separate from "run the app" (server.js)
// lets tests import the app and send fake requests with supertest, with no
// real port and no real databases. Dependencies like health checks are passed
// in (dependency injection), so tests can swap in fakes.
import express from 'express';
import { requestId } from './middleware/requestId.js';
import { notFound, errorHandler } from './middleware/errorHandler.js';
import { healthRouter } from './routes/health.routes.js';
import { adminRouter } from './routes/admin.routes.js';
import { v1Router } from './routes/v1.routes.js';
import config from './config/config.js';
import { isMongoReady } from './config/db.js';
import { isRedisReady } from './config/redis.js';
import { createProviders } from './providers/index.js';
import { createUsageRecorder } from './services/usageRecorder.js';
import { UsageLog } from './models/UsageLog.js';

export function createApp({
  checks = { mongo: isMongoReady, redis: isRedisReady },
  adminKey = config.ADMIN_API_KEY,
  providers = createProviders(),
  usageRecorder = createUsageRecorder({ model: UsageLog }),
} = {}) {
  const app = express();
  // server.js flushes this on shutdown.
  app.locals.usageRecorder = usageRecorder;

  // Don't advertise "X-Powered-By: Express" to attackers.
  app.disable('x-powered-by');

  // Order matters: middleware runs top to bottom for every request.
  app.use(requestId);
  // Parse JSON bodies, capped at 1 MB so one huge request can't eat all memory.
  app.use(express.json({ limit: '1mb' }));

  app.use(healthRouter(checks));
  app.use('/admin', adminRouter({ adminKey }));
  app.use('/v1', v1Router({ providers, usageRecorder }));

  app.use(notFound);
  app.use(errorHandler); // must be last
  return app;
}
