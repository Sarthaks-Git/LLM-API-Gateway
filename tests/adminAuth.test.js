import { describe, it, expect } from 'vitest';
import express from 'express';
import request from 'supertest';
import { adminAuth } from '../src/middleware/adminAuth.js';
import { errorHandler } from '../src/middleware/errorHandler.js';

const ADMIN = 'x'.repeat(40);
const app = express();
app.get('/admin/ping', adminAuth(ADMIN), (req, res) => res.json({ ok: true }));
app.use(errorHandler);

describe('adminAuth', () => {
  it('allows the correct bearer token (scheme is case-insensitive)', async () => {
    const res = await request(app).get('/admin/ping').set('Authorization', `bearer ${ADMIN}`);
    expect(res.status).toBe(200);
  });

  it.each([
    ['no header', undefined],
    ['wrong token', 'Bearer nope'],
    ['wrong scheme', `Basic ${ADMIN}`],
    ['token with a prefix of the real one', `Bearer ${ADMIN.slice(0, 20)}`],
  ])('rejects %s with 401 + WWW-Authenticate', async (_label, header) => {
    const req = request(app).get('/admin/ping');
    if (header) req.set('Authorization', header);
    const res = await req;
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('unauthorized');
    expect(res.headers['www-authenticate']).toMatch(/^Bearer/);
  });
});
