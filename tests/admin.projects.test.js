import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { connectTestDb, clearTestDb, disconnectTestDb } from './helpers/db.js';

const ADMIN = process.env.ADMIN_API_KEY;
const app = createApp({ checks: {} });
const admin = (method, url) => request(app)[method](url).set('Authorization', `Bearer ${ADMIN}`);

beforeAll(connectTestDb);
afterAll(disconnectTestDb);
beforeEach(clearTestDb);

describe('/admin/projects', () => {
  it('requires the admin token', async () => {
    const res = await request(app).get('/admin/projects');
    expect(res.status).toBe(401);
  });

  it('creates a project (201) and returns only public fields', async () => {
    const res = await admin('post', '/admin/projects').send({ name: 'support-bot', description: 'FAQ bot', __v: 9 });
    expect(res.status).toBe(201);
    expect(Object.keys(res.body).sort()).toEqual([
      'budget', 'createdAt', 'description', 'id', 'limits', 'name', 'status', 'updatedAt',
    ]);
    expect(res.body).toMatchObject({ name: 'support-bot', status: 'active' });
    // No limits set → the server defaults apply (DEFAULT_RPM=60, DEFAULT_TPM=100000).
    expect(res.body.limits).toEqual({ requestsPerMinute: 60, tokensPerMinute: 100000 });
    expect(res.body.budget).toBeNull(); // no budget unless one is set
  });

  it('sets limits on create, updates one without resetting the other, and null resets to default', async () => {
    const { body: p } = await admin('post', '/admin/projects').send({ name: 'limited', limits: { requestsPerMinute: 10, tokensPerMinute: 5000 } });
    expect(p.limits).toEqual({ requestsPerMinute: 10, tokensPerMinute: 5000 });

    const { body: u1 } = await admin('patch', `/admin/projects/${p.id}`).send({ limits: { tokensPerMinute: 9000 } });
    expect(u1.limits).toEqual({ requestsPerMinute: 10, tokensPerMinute: 9000 });

    const { body: u2 } = await admin('patch', `/admin/projects/${p.id}`).send({ limits: { requestsPerMinute: null } });
    expect(u2.limits).toEqual({ requestsPerMinute: 60, tokensPerMinute: 9000 });
  });

  it('rejects invalid limits', async () => {
    for (const limits of [{ requestsPerMinute: 0 }, { requestsPerMinute: 1.5 }, { rpm: 10 }]) {
      const res = await admin('post', '/admin/projects').send({ name: `bad-${JSON.stringify(limits)}`, limits });
      expect(res.status).toBe(400);
    }
  });

  it('returns 409 for a duplicate name', async () => {
    await admin('post', '/admin/projects').send({ name: 'same' });
    const res = await admin('post', '/admin/projects').send({ name: 'same' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('conflict');
  });

  it('returns 400 for an empty name', async () => {
    const res = await admin('post', '/admin/projects').send({ name: '   ' });
    expect(res.status).toBe(400);
    expect(res.body.error.details[0].field).toBe('body.name');
  });

  it('lists projects newest first, honouring ?limit', async () => {
    for (const name of ['a', 'b', 'c']) await admin('post', '/admin/projects').send({ name });
    const res = await admin('get', '/admin/projects?limit=2');
    expect(res.status).toBe(200);
    expect(res.body.data.map((p) => p.name)).toEqual(['c', 'b']);
  });

  it('gets one project, 404 for an unknown id, 400 for a malformed id', async () => {
    const { body: created } = await admin('post', '/admin/projects').send({ name: 'one' });
    expect((await admin('get', `/admin/projects/${created.id}`)).body.name).toBe('one');
    expect((await admin('get', '/admin/projects/507f1f77bcf86cd799439011')).status).toBe(404);
    expect((await admin('get', '/admin/projects/banana')).status).toBe(400);
  });

  it('updates status with PATCH and validates it', async () => {
    const { body: created } = await admin('post', '/admin/projects').send({ name: 'p' });
    const ok = await admin('patch', `/admin/projects/${created.id}`).send({ status: 'disabled' });
    expect(ok.body.status).toBe('disabled');
    const bad = await admin('patch', `/admin/projects/${created.id}`).send({ status: 'deleted' });
    expect(bad.status).toBe(400);
    const empty = await admin('patch', `/admin/projects/${created.id}`).send({});
    expect(empty.status).toBe(400);
  });
});
