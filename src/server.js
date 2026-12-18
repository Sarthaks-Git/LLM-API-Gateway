// Entry point: connect to databases, start listening, and shut down cleanly.
import config from './config/config.js';
import { createApp } from './app.js';
import { connectMongo, disconnectMongo } from './config/db.js';
import { connectRedis, disconnectRedis } from './config/redis.js';
import { logger } from './lib/logger.js';

async function start() {
  // Mongo is required to boot: without it we can't look up API keys at all.
  await connectMongo(config.MONGO_URI);

  // Redis connects in the background and reconnects on its own. If it's down,
  // /ready reports it and Redis-dependent features fail fast with clear errors.
  connectRedis(config.REDIS_URL);

  const app = createApp();
  const server = app.listen(config.PORT, () => {
    logger.info('gateway listening', { port: config.PORT, env: config.NODE_ENV });
  });

  // Graceful shutdown: when the platform stops us (deploy, scale down, Ctrl+C),
  // stop accepting NEW connections, let in-flight requests finish, then close
  // the databases. Killing the process instantly would cut off users mid-answer.
  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('shutting down', { signal });

    // Safety net: if something hangs (e.g. a long stream), exit after 10s anyway.
    const forceExit = setTimeout(() => process.exit(1), 10_000);
    forceExit.unref();

    server.close(async () => {
      // Write buffered usage rows BEFORE closing Mongo.
      await app.locals.usageRecorder.stop().catch(() => {});
      await Promise.allSettled([disconnectMongo(), disconnectRedis()]);
      logger.info('shutdown complete');
      process.exit(0);
    });
  }

  process.on('SIGINT', () => shutdown('SIGINT')); // Ctrl+C
  process.on('SIGTERM', () => shutdown('SIGTERM')); // Docker / Render stop
}

start().catch((err) => {
  logger.error('failed to start', { name: err.name, message: err.message });
  process.exit(1);
});
