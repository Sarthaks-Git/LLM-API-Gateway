import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { connectTestDb, clearTestDb, disconnectTestDb } from './helpers/db.js';
import { Project } from '../src/models/Project.js';
import { ApiKey } from '../src/models/ApiKey.js';
import { generateApiKey } from '../src/lib/apiKeys.js';

beforeAll(connectTestDb);
afterAll(disconnectTestDb);
beforeEach(clearTestDb);

describe('Project model', () => {
  it('defaults to active and trims the name', async () => {
    const p = await Project.create({ name: '  support-bot  ' });
    expect(p.name).toBe('support-bot');
    expect(p.status).toBe('active');
    expect(p.createdAt).toBeInstanceOf(Date);
  });

  it('rejects duplicate names at the database level', async () => {
    await Project.create({ name: 'dup' });
    await expect(Project.create({ name: 'dup' })).rejects.toMatchObject({ code: 11000 });
  });
});

describe('ApiKey model', () => {
  it('stores hash + prefix with default scopes and no expiry', async () => {
    const project = await Project.create({ name: 'p1' });
    const { prefix, hash } = generateApiKey();
    const k = await ApiKey.create({ projectId: project._id, name: 'dev', prefix, hash });
    expect(k.scopes).toEqual(['chat']);
    expect(k.revokedAt).toBeNull();
    expect(k.expiresAt).toBeNull();
  });

  it('rejects unknown scopes', async () => {
    const project = await Project.create({ name: 'p2' });
    const { prefix, hash } = generateApiKey();
    await expect(
      ApiKey.create({ projectId: project._id, name: 'x', prefix, hash, scopes: ['admin'] }),
    ).rejects.toThrow(/scopes/);
  });
});
