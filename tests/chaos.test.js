import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { createChaos } from '../src/providers/chaos.js';
import { createMockProvider } from '../src/providers/mock.js';
import { connectTestDb, clearTestDb, disconnectTestDb } from './helpers/db.js';

const ADMIN = process.env.ADMIN_API_KEY;
const providers = () => ({ mock: createMockProvider(), 'mock-backup': createMockProvider({ name: 'mock-backup' }) });
const resilience = { retries: 0, retryBaseMs: 1, failureThreshold: 3, cooldownMs: 60_000 };

describe('chaos wrapper', () => {
  const req = { messages: [{ role: 'user', content: 'hi' }] };

  it('injects failures at the configured rate', async () => {
    let r = 0;
    const chaos = createChaos({ random: () => [0.1, 0.9][r++ % 2] }); // alternately below/above 0.5
    const { mock } = chaos.wrapAll({ mock: createMockProvider() });
    chaos.set('mock', { failRate: 0.5, failKind: 'timeout' });
    await expect(mock.chat(req)).rejects.toMatchObject({ kind: 'timeout', provider: 'mock' });
    await expect(mock.chat(req)).resolves.toMatchObject({ finishReason: 'stop' });
  });

  it('adds latency, and clearing restores normal behaviour', async () => {
    const chaos = createChaos();
    const { mock } = chaos.wrapAll({ mock: createMockProvider() });
    chaos.set('mock', { failRate: 0, latencyMs: 60 });
    const t0 = performance.now();
    await mock.chat(req);
    expect(performance.now() - t0).toBeGreaterThanOrEqual(55);
    chaos.clear();
    await expect(mock.chat(req)).resolves.toBeTruthy();
    expect(chaos.list()).toEqual([]);
  });
});

describe('/admin/chaos', () => {
  const app = createApp({ checks: {}, providers: providers(), resilience, chaosEnabled: true });
  const admin = (m, url) => request(app)[m](url).set('Authorization', `Bearer ${ADMIN}`);
  let key;

  beforeAll(connectTestDb);
  afterAll(disconnectTestDb);
  beforeEach(async () => {
    await clearTestDb();
    await admin('delete', '/admin/chaos');
    const { body: project } = await admin('post', '/admin/projects').send({ name: 'bot' });
    ({ body: { key } } = await admin('post', `/admin/projects/${project.id}/keys`).send({ name: 'k' }));
  });

  it('breaking the primary provider makes traffic fail over (the demo)', async () => {
    const set = await admin('put', '/admin/chaos/mock').send({ failRate: 1 });
    expect(set.body.data).toEqual([{ provider: 'mock', failRate: 1, failKind: 'unavailable', latencyMs: 0 }]);

    const res = await request(app).post('/v1/chat').set('Authorization', `Bearer ${key}`)
      .send({ model: 'mock-1', messages: [{ role: 'user', content: 'hi' }] });
    expect(res.status).toBe(200);
    expect(res.body.model).toBe('mock-2');
  });

  it('validates input and unknown providers', async () => {
    expect((await admin('put', '/admin/chaos/mock').send({ failRate: 2 })).status).toBe(400);
    expect((await admin('put', '/admin/chaos/nope').send({})).status).toBe(404);
  });

  it('does not exist unless CHAOS_ENABLED', async () => {
    const off = createApp({ checks: {}, providers: providers(), chaosEnabled: false });
    const res = await request(off).put('/admin/chaos/mock').set('Authorization', `Bearer ${ADMIN}`).send({});
    expect(res.status).toBe(404);
  });
});
