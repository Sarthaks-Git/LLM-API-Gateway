import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { createMockProvider } from '../src/providers/mock.js';

const base = { checks: {}, providers: { mock: createMockProvider() } };

describe('security headers (helmet)', () => {
  it('sets HSTS, nosniff, frame protection and a strict CSP; hides X-Powered-By', async () => {
    const res = await request(createApp(base)).get('/health');
    expect(res.headers['strict-transport-security']).toMatch(/max-age=\d+/);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-security-policy']).toContain("default-src 'self'");
    expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(res.headers['content-security-policy']).toContain("script-src 'self'");
    expect(res.headers['content-security-policy']).not.toContain('upgrade-insecure-requests');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });
});

describe('CORS', () => {
  it('sends no CORS headers when no origins are configured', async () => {
    const res = await request(createApp({ ...base, corsOrigins: [] })).get('/health').set('Origin', 'https://evil.example');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('allows only listed origins, and answers preflight requests', async () => {
    const app = createApp({ ...base, corsOrigins: ['https://app.example.com'] });

    const ok = await request(app).get('/health').set('Origin', 'https://app.example.com');
    expect(ok.headers['access-control-allow-origin']).toBe('https://app.example.com');
    expect(ok.headers['access-control-expose-headers']).toContain('Retry-After');
    expect(ok.headers['access-control-allow-credentials']).toBeUndefined();

    const bad = await request(app).get('/health').set('Origin', 'https://evil.example');
    expect(bad.headers['access-control-allow-origin']).toBeUndefined();

    const pre = await request(app)
      .options('/v1/chat')
      .set('Origin', 'https://app.example.com')
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'authorization,content-type');
    expect(pre.status).toBe(204);
    expect(pre.headers['access-control-allow-headers']).toMatch(/Authorization/i);
  });
});
