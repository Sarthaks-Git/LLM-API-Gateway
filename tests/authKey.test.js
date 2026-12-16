import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { ApiKey } from '../src/models/ApiKey.js';
import { requireScope } from '../src/middleware/authKey.js';
import { errorHandler } from '../src/middleware/errorHandler.js';
import { connectTestDb, clearTestDb, disconnectTestDb } from './helpers/db.js';

const ADMIN = process.env.ADMIN_API_KEY;
const app = createApp({ checks: {} });
const admin = (method, url) => request(app)[method](url).set('Authorization', `Bearer ${ADMIN}`);
const me = (key) => request(app).get('/v1/me').set('Authorization', `Bearer ${key}`);

async function setup() {
  const { body: project } = await admin('post', '/admin/projects').send({ name: 'bot' });
  const { body: key } = await admin('post', `/admin/projects/${project.id}/keys`).send({ name: 'dev' });
  return { project, key };
}

beforeAll(connectTestDb);
afterAll(disconnectTestDb);
beforeEach(clearTestDb);

describe('authKey middleware (GET /v1/me)', () => {
  it('200 with a valid key, identifying the project and key', async () => {
    const { project, key } = await setup();
    const res = await me(key.key);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      project: { id: project.id, name: 'bot' },
      key: { id: key.id, name: 'dev', prefix: key.prefix, scopes: ['chat'] },
    });
  });

  it('401 missing_api_key without a header', async () => {
    const res = await request(app).get('/v1/me');
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('missing_api_key');
    expect(res.headers['www-authenticate']).toMatch(/Bearer/);
  });

  it('401 invalid_api_key for junk, unknown, revoked and expired keys alike', async () => {
    const { project, key } = await setup();
    const { body: revoked } = await admin('post', `/admin/projects/${project.id}/keys`).send({ name: 'r' });
    await admin('post', `/admin/keys/${revoked.id}/revoke`);
    const { body: expired } = await admin('post', `/admin/projects/${project.id}/keys`).send({ name: 'e', expiresInDays: 1 });
    await ApiKey.updateOne({ _id: expired.id }, { expiresAt: new Date(Date.now() - 1000) });
    const unknown = 'gwk_' + 'A'.repeat(43);

    for (const k of ['nope', unknown, revoked.key, expired.key]) {
      const res = await me(k);
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('invalid_api_key'); // same answer every time: no hints
    }
    expect((await me(key.key)).status).toBe(200); // the good key still works
  });

  it('401 when the project is disabled, and works again when re-enabled', async () => {
    const { project, key } = await setup();
    await admin('patch', `/admin/projects/${project.id}`).send({ status: 'disabled' });
    expect((await me(key.key)).status).toBe(401);
    await admin('patch', `/admin/projects/${project.id}`).send({ status: 'active' });
    expect((await me(key.key)).status).toBe(200);
  });

  it('records lastUsedAt', async () => {
    const { key } = await setup();
    await me(key.key);
    await new Promise((r) => setTimeout(r, 50)); // the write is fire-and-forget
    const stored = await ApiKey.findById(key.id).lean();
    expect(stored.lastUsedAt).toBeInstanceOf(Date);
  });

  it('the admin token is not an API key, and an API key is not an admin token', async () => {
    const { key } = await setup();
    expect((await me(ADMIN)).status).toBe(401);
    const res = await request(app).get('/admin/projects').set('Authorization', `Bearer ${key.key}`);
    expect(res.status).toBe(401);
  });
});

describe('requireScope', () => {
  const scoped = express();
  scoped.use((req, res, next) => { req.auth = { scopes: ['chat'] }; next(); });
  scoped.get('/chat', requireScope('chat'), (req, res) => res.json({ ok: true }));
  scoped.get('/usage', requireScope('usage:read'), (req, res) => res.json({ ok: true }));
  scoped.use(errorHandler);

  it('allows a held scope and 403s a missing one', async () => {
    expect((await request(scoped).get('/chat')).status).toBe(200);
    const res = await request(scoped).get('/usage');
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('insufficient_scope');
  });
});
