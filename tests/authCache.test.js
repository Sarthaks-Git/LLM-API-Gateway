import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { ApiKey } from '../src/models/ApiKey.js';
import { configureAuthCache, getCachedAuth, invalidateAuthCache, setCachedAuth } from '../src/services/authCache.js';
import { connectTestDb, clearTestDb, disconnectTestDb } from './helpers/db.js';

const ADMIN = process.env.ADMIN_API_KEY;
const TTL = 10_000;
const app = createApp({ checks: {}, authCacheTtlMs: TTL });
const admin = (method, url) => request(app)[method](url).set('Authorization', `Bearer ${ADMIN}`);
const me = (key) => request(app).get('/v1/me').set('Authorization', `Bearer ${key}`);

async function setup(keyBody = {}) {
  const { body: project } = await admin('post', '/admin/projects').send({ name: 'bot' });
  const { body: key } = await admin('post', `/admin/projects/${project.id}/keys`).send({ name: 'dev', ...keyBody });
  return { project, key };
}

beforeAll(connectTestDb);
afterAll(async () => {
  configureAuthCache({ ttlMs: 0 }); // leave the module as other test files expect it
  await disconnectTestDb();
});
beforeEach(async () => {
  await clearTestDb();
  invalidateAuthCache();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('auth cache (unit)', () => {
  it('returns a value until its TTL passes, then forgets it', () => {
    configureAuthCache({ ttlMs: 1000 });
    setCachedAuth('h', { ok: 1 }, 0);
    expect(getCachedAuth('h', 999)).toEqual({ ok: 1 });
    expect(getCachedAuth('h', 1000)).toBeNull();
    configureAuthCache({ ttlMs: TTL });
  });

  it('is a no-op when the TTL is 0', () => {
    configureAuthCache({ ttlMs: 0 });
    setCachedAuth('h', { ok: 1 });
    expect(getCachedAuth('h')).toBeNull();
    configureAuthCache({ ttlMs: TTL });
  });
});

describe('auth cache (through the API)', () => {
  it('serves repeat requests from memory instead of MongoDB', async () => {
    const { key } = await setup();
    const findOne = vi.spyOn(ApiKey, 'findOne');
    for (let i = 0; i < 5; i++) expect((await me(key.key)).status).toBe(200);
    expect(findOne).toHaveBeenCalledTimes(1);
  });

  it('a key revoked through the admin API stops working immediately', async () => {
    const { key } = await setup();
    expect((await me(key.key)).status).toBe(200); // now cached
    await admin('post', `/admin/keys/${key.id}/revoke`);
    expect((await me(key.key)).status).toBe(401);
  });

  it('disabling the project through the admin API takes effect immediately', async () => {
    const { project, key } = await setup();
    expect((await me(key.key)).status).toBe(200);
    await admin('patch', `/admin/projects/${project.id}`).send({ status: 'disabled' });
    expect((await me(key.key)).status).toBe(401);
  });

  it('a key that expires while cached is rejected (expiry is re-checked on every hit)', async () => {
    const { key } = await setup({ expiresInDays: 1 });
    expect((await me(key.key)).status).toBe(200);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 2 * 24 * 60 * 60 * 1000);
    expect((await me(key.key)).status).toBe(401);
  });

  it('a change made elsewhere (another instance) is picked up once the TTL passes', async () => {
    const { key } = await setup();
    expect((await me(key.key)).status).toBe(200);
    // Simulate another gateway instance revoking the key: the DB changes, our cache doesn't know.
    await ApiKey.updateOne({ _id: key.id }, { revokedAt: new Date() });
    expect((await me(key.key)).status).toBe(200); // stale, within the TTL: the documented trade-off
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + TTL + 1);
    expect((await me(key.key)).status).toBe(401);
  });
});
