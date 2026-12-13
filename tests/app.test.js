import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';

// Fake health checks: no real Mongo/Redis needed for these tests.
const up = () => true;
const down = () => false;

describe('GET /health (liveness)', () => {
  it('returns 200 even when databases are down', async () => {
    const app = createApp({ checks: { mongo: down, redis: down } });
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
  });
});

describe('GET /ready (readiness)', () => {
  it('returns 200 when every dependency is up', async () => {
    const app = createApp({ checks: { mongo: up, redis: up } });
    const res = await request(app).get('/ready');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ready', checks: { mongo: 'up', redis: 'up' } });
  });

  it('returns 503 and names the failing dependency', async () => {
    const app = createApp({ checks: { mongo: up, redis: down } });
    const res = await request(app).get('/ready');
    expect(res.status).toBe(503);
    expect(res.body.checks.redis).toBe('down');
  });
});

describe('request IDs', () => {
  const app = createApp({ checks: {} });

  it('adds an X-Request-Id to every response', async () => {
    const res = await request(app).get('/health');
    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('keeps a safe incoming ID but replaces an unsafe one', async () => {
    const kept = await request(app).get('/health').set('X-Request-Id', 'abc12345');
    expect(kept.headers['x-request-id']).toBe('abc12345');

    const replaced = await request(app).get('/health').set('X-Request-Id', '<script>');
    expect(replaced.headers['x-request-id']).not.toBe('<script>');
  });
});

describe('error handling', () => {
  const app = createApp({ checks: {} });

  it('returns a JSON 404 in the standard error format', async () => {
    const res = await request(app).get('/nope');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('not_found');
    expect(res.body.error.requestId).toBe(res.headers['x-request-id']);
  });

  it('returns 400 invalid_json for a malformed body', async () => {
    const res = await request(app)
      .post('/health')
      .set('Content-Type', 'application/json')
      .send('{"oops":');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('invalid_json');
  });

  it('does not reveal the framework', async () => {
    const res = await request(app).get('/health');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });
});
