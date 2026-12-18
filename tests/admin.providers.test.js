import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { ProviderCredential } from '../src/models/ProviderCredential.js';
import { resolveProviderKey, clearProviderKeyCache } from '../src/services/providerKeys.service.js';
import { connectTestDb, clearTestDb, disconnectTestDb } from './helpers/db.js';

const ADMIN = process.env.ADMIN_API_KEY;
const app = createApp({ checks: {} });
const admin = (method, url) => request(app)[method](url).set('Authorization', `Bearer ${ADMIN}`);
const SECRET = 'AIzaSyTEST-not-a-real-key-1234';

beforeAll(connectTestDb);
afterAll(disconnectTestDb);
beforeEach(async () => {
  await clearTestDb();
  clearProviderKeyCache();
});

describe('admin provider keys', () => {
  it('lists providers as unconfigured by default', async () => {
    const res = await admin('get', '/admin/providers');
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([
      { provider: 'gemini', configured: false, source: null },
      { provider: 'groq', configured: false, source: null },
    ]);
  });

  it('stores a key encrypted and only ever shows a masked hint', async () => {
    const res = await admin('put', '/admin/providers/gemini/key').send({ apiKey: SECRET });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ provider: 'gemini', configured: true, source: 'database', hint: '…1234' });
    expect(JSON.stringify(res.body)).not.toContain(SECRET);

    const stored = await ProviderCredential.findOne({ provider: 'gemini' }).lean();
    expect(stored.ciphertext).toMatch(/^v1:/);
    expect(JSON.stringify(stored)).not.toContain(SECRET); // not in plaintext anywhere in the row

    expect(await resolveProviderKey('gemini')).toBe(SECRET); // but the gateway can decrypt it
  });

  it('replaces a key on a second PUT (upsert, one row per provider)', async () => {
    await admin('put', '/admin/providers/gemini/key').send({ apiKey: SECRET });
    await admin('put', '/admin/providers/gemini/key').send({ apiKey: 'second-key-abcdefgh9999' });
    expect(await ProviderCredential.countDocuments()).toBe(1);
    expect(await resolveProviderKey('gemini')).toBe('second-key-abcdefgh9999');
  });

  it('deletes a stored key, and 404s when there is none', async () => {
    await admin('put', '/admin/providers/groq/key').send({ apiKey: SECRET });
    expect((await admin('delete', '/admin/providers/groq/key')).status).toBe(204);
    expect(await resolveProviderKey('groq')).toBeNull();
    const res = await admin('delete', '/admin/providers/groq/key');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('provider_key_not_found');
  });

  it('validates provider name and key', async () => {
    expect((await admin('put', '/admin/providers/openai/key').send({ apiKey: SECRET })).status).toBe(400);
    expect((await admin('put', '/admin/providers/gemini/key').send({ apiKey: 'short' })).status).toBe(400);
  });

  it('requires the admin token', async () => {
    expect((await request(app).get('/admin/providers')).status).toBe(401);
  });
});
