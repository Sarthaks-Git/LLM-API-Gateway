import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import mongoose from 'mongoose';
import { createBudgetService, monthOf } from '../src/services/budget.service.js';
import { UsageLog } from '../src/models/UsageLog.js';
import { connectTestDb, clearTestDb, disconnectTestDb } from './helpers/db.js';
import { connectTestRedis, clearTestRedis } from './helpers/redis.js';

const { redis, prefix } = connectTestRedis();
const budgets = createBudgetService(redis, { prefix });
const pid = () => String(new mongoose.Types.ObjectId());

beforeAll(connectTestDb);
afterAll(async () => {
  await clearTestRedis(redis, prefix);
  redis.disconnect();
  await disconnectTestDb();
});
beforeEach(async () => {
  await clearTestDb();
  await clearTestRedis(redis, prefix);
});

describe('budget reserve → settle', () => {
  it('allows while spent + reserved + estimate fits, then refuses', async () => {
    const p = pid();
    const a = await budgets.reserve(p, { limitNano: 100, estimateNano: 60 });
    expect(a).toMatchObject({ allowed: true, spentNano: 0, reservedNano: 60, month: monthOf() });
    const b = await budgets.reserve(p, { limitNano: 100, estimateNano: 60 }); // 60 reserved + 60 > 100
    expect(b.allowed).toBe(false);
  });

  it('settle releases the reservation and records the actual cost', async () => {
    const p = pid();
    const r = await budgets.reserve(p, { limitNano: 100, estimateNano: 60 });
    await budgets.settle(p, r.month, { estimateNano: 60, actualNano: 25 });
    expect(await budgets.status(p)).toMatchObject({ spentNano: 25, reservedNano: 0 });
    // Now 25 spent: a 60 estimate fits again (25 + 60 <= 100)
    expect((await budgets.reserve(p, { limitNano: 100, estimateNano: 60 })).allowed).toBe(true);
  });

  it('is atomic: 50 concurrent reservations of 10 against a limit of 100 → exactly 10 allowed', async () => {
    const p = pid();
    const results = await Promise.all(Array.from({ length: 50 }, () => budgets.reserve(p, { limitNano: 100, estimateNano: 10 })));
    expect(results.filter((r) => r.allowed)).toHaveLength(10);
    expect((await budgets.status(p)).reservedNano).toBe(100);
  });

  it('force reserves even when over the limit (the "warn" policy)', async () => {
    const p = pid();
    const r = await budgets.reserve(p, { limitNano: 10, estimateNano: 50, force: true });
    expect(r.allowed).toBe(true);
    expect(r.reservedNano).toBe(50);
  });

  it("re-seeds this month's spend from usage logs when the Redis key is missing", async () => {
    const p = pid();
    const base = { keyId: new mongoose.Types.ObjectId(), requestId: 'r', status: 'success', httpStatus: 200 };
    await UsageLog.insertMany([
      { ...base, projectId: p, costNanoUsd: 70, createdAt: new Date() },
      { ...base, projectId: p, costNanoUsd: 999, createdAt: new Date('2000-01-15') }, // older month: ignored
      { ...base, projectId: pid(), costNanoUsd: 999, createdAt: new Date() }, // other project: ignored
    ]);
    expect(await budgets.status(p)).toMatchObject({ spentNano: 70 });
    expect((await budgets.reserve(p, { limitNano: 100, estimateNano: 40 })).allowed).toBe(false); // 70 + 40 > 100
  });

  it('keys expire (a month plus margin)', async () => {
    const p = pid();
    await budgets.reserve(p, { limitNano: 100, estimateNano: 1 });
    const ttl = await redis.ttl(budgets.keyOf(p, monthOf()));
    expect(ttl).toBeGreaterThan(30 * 24 * 3600);
  });
});
