import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { ApiKey } from '../src/models/ApiKey.js';
import { hashApiKey } from '../src/lib/apiKeys.js';
import { connectTestDb, clearTestDb, disconnectTestDb } from './helpers/db.js';

const ADMIN = process.env.ADMIN_API_KEY;
const app = createApp({ checks: {} });
const admin = (method, url) => request(app)[method](url).set('Authorization', `Bearer ${ADMIN}`);

async function newProject(name = 'p') {
  return (await admin('post', '/admin/projects').send({ name })).body;
}

beforeAll(connectTestDb);
afterAll(disconnectTestDb);
beforeEach(clearTestDb);

describe('POST /admin/projects/:id/keys', () => {
  it('returns the plaintext key once, with no-store caching', async () => {
    const project = await newProject();
    const res = await admin('post', `/admin/projects/${project.id}/keys`).send({ name: 'dev' });
    expect(res.status).toBe(201);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.key).toMatch(/^gwk_/);
    expect(res.body).toMatchObject({ name: 'dev', status: 'active', scopes: ['chat'], prefix: res.body.key.slice(0, 12) });
    expect(res.body.hash).toBeUndefined();
  });

  it('stores only the hash, never the plaintext', async () => {
    const project = await newProject();
    const { body } = await admin('post', `/admin/projects/${project.id}/keys`).send({ name: 'dev' });
    const stored = await ApiKey.findById(body.id).lean();
    expect(stored.hash).toBe(hashApiKey(body.key));
    expect(JSON.stringify(stored)).not.toContain(body.key);
  });

  it('sets expiresAt from expiresInDays', async () => {
    const project = await newProject();
    const { body } = await admin('post', `/admin/projects/${project.id}/keys`).send({ name: 'tmp', expiresInDays: 7 });
    const days = (new Date(body.expiresAt) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(6.99);
    expect(days).toBeLessThanOrEqual(7);
  });

  it('404s for an unknown project and 409s for a disabled one', async () => {
    expect((await admin('post', '/admin/projects/507f1f77bcf86cd799439011/keys').send({ name: 'x' })).status).toBe(404);
    const project = await newProject();
    await admin('patch', `/admin/projects/${project.id}`).send({ status: 'disabled' });
    const res = await admin('post', `/admin/projects/${project.id}/keys`).send({ name: 'x' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('project_disabled');
  });
});

describe('listing and revoking keys', () => {
  it('lists keys without the plaintext or hash', async () => {
    const project = await newProject();
    await admin('post', `/admin/projects/${project.id}/keys`).send({ name: 'a' });
    await admin('post', `/admin/projects/${project.id}/keys`).send({ name: 'b' });
    const res = await admin('get', `/admin/projects/${project.id}/keys`);
    expect(res.body.data.map((k) => k.name)).toEqual(['b', 'a']);
    for (const k of res.body.data) {
      expect(k.key).toBeUndefined();
      expect(k.hash).toBeUndefined();
    }
  });

  it('revokes idempotently (second revoke keeps the first timestamp)', async () => {
    const project = await newProject();
    const { body: key } = await admin('post', `/admin/projects/${project.id}/keys`).send({ name: 'a' });
    const first = await admin('post', `/admin/keys/${key.id}/revoke`);
    expect(first.body.status).toBe('revoked');
    const second = await admin('post', `/admin/keys/${key.id}/revoke`);
    expect(second.body.revokedAt).toBe(first.body.revokedAt);
  });

  it('404s when revoking an unknown key', async () => {
    const res = await admin('post', '/admin/keys/507f1f77bcf86cd799439011/revoke');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('key_not_found');
  });
});
