// Redis connection (via ioredis).
//
// Redis keeps data in memory, so reads/writes take ~1 ms. The gateway will use
// it for things that run on EVERY request and must be shared by all server
// instances: rate-limit counters, budget reservations, the response cache.
import Redis from 'ioredis';
import { logger } from '../lib/logger.js';

let client = null;

export function connectRedis(url) {
  if (client) return client;

  client = new Redis(url, {
    // Fail fast: if Redis is down, a command errors after 1 retry instead of
    // making the user's request hang while ioredis keeps retrying.
    maxRetriesPerRequest: 1,
    // Don't queue commands while disconnected; error immediately so the
    // caller can decide what to do (e.g. reject with 503).
    enableOfflineQueue: false,
    connectTimeout: 5000,
  });

  // Without an 'error' listener, a Redis outage emits an unhandled 'error'
  // event and crashes the whole process. Log only the error code: messages
  // can include the host, and URLs can include passwords.
  // ioredis retries every few hundred ms while Redis is down, so we log only
  // the FIRST error of an outage, not one line per retry.
  let healthy = true;
  client.on('error', (err) => {
    if (!healthy) return;
    healthy = false;
    logger.warn('redis unavailable, retrying in background', { code: err.code });
  });
  client.on('ready', () => {
    healthy = true;
    logger.info('redis ready');
  });

  return client;
}

export function getRedis() {
  return client;
}

/** 'ready' is ioredis' state for "connected and accepting commands". */
export function isRedisReady() {
  return client?.status === 'ready';
}

export async function disconnectRedis() {
  if (!client) return;
  await client.quit();
  client = null;
}
