// Real Redis for rate-limit tests. Each test file gets its own random key
// prefix under "test:", and cleanup deletes ONLY those keys (never FLUSHDB),
// so a developer's own Redis data is never touched.
import Redis from 'ioredis';
import crypto from 'node:crypto';

export function connectTestRedis() {
  const redis = new Redis(process.env.REDIS_URL, { maxRetriesPerRequest: 1 });
  const prefix = `test:${crypto.randomBytes(4).toString('hex')}:`;
  return { redis, prefix };
}

export async function clearTestRedis(redis, prefix) {
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', `${prefix}*`, 'COUNT', 200);
    if (keys.length) await redis.del(...keys);
    cursor = next;
  } while (cursor !== '0');
}
