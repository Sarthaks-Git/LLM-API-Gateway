// Monthly USD budgets per project: reserve → run → settle.
//
//   1. reserve(estimate)  before the provider call: atomically check
//      spent + reserved + estimate <= limit, and add the estimate to `reserved`.
//   2. settle(estimate, actual)  after the call: reserved -= estimate,
//      spent += actual. Runs for success, failure and disconnects alike.
//
// Redis holds the live counters (fast, atomic, shared). MongoDB usage logs are
// the durable record: if the Redis key is missing (new month, Redis restarted
// or flushed) it is re-seeded from the month's usage logs.
import { readFileSync } from 'node:fs';
import mongoose from 'mongoose';
import { UsageLog } from '../models/UsageLog.js';
import { NANO_PER_USD, nanoToUsd } from '../lib/cost.js';
import { logger } from '../lib/logger.js';

const LUA = readFileSync(new URL('../lib/lua/budgetReserve.lua', import.meta.url), 'utf8');
const KEY_TTL_SECONDS = 40 * 24 * 60 * 60; // a month plus margin

/** "2026-12" in UTC, so every server agrees when a month starts. */
export function monthOf(date = new Date()) {
  return date.toISOString().slice(0, 7);
}

function monthStart(month) {
  return new Date(`${month}-01T00:00:00.000Z`);
}

/** Month-to-date spend from the durable usage logs (nano-USD). */
export async function spentFromLogs(projectId, month) {
  const [row] = await UsageLog.aggregate([
    { $match: { projectId: new mongoose.Types.ObjectId(projectId), createdAt: { $gte: monthStart(month) } } },
    { $group: { _id: null, total: { $sum: '$costNanoUsd' } } },
  ]);
  return row?.total ?? 0;
}

export function createBudgetService(redis, { prefix = 'budget:' } = {}) {
  prefix ??= 'budget:';
  if (!redis.budgetReserve) redis.defineCommand('budgetReserve', { numberOfKeys: 1, lua: LUA });
  const keyOf = (projectId, month) => `${prefix}${projectId}:${month}`;

  /**
   * Make sure this month's counter exists. HSETNX on a `seeded` flag means
   * only ONE caller (across all instances) loads the sum from Mongo.
   */
  async function ensureSeeded(projectId, month) {
    const key = keyOf(projectId, month);
    if (await redis.hexists(key, 'seeded')) return;
    if ((await redis.hsetnx(key, 'seeded', 1)) === 1) {
      const spent = await spentFromLogs(projectId, month);
      await redis.multi().hincrby(key, 'spent', spent).expire(key, KEY_TTL_SECONDS).exec();
    }
  }

  return {
    keyOf,

    async reserve(projectId, { limitNano, estimateNano, force = false }) {
      const month = monthOf();
      await ensureSeeded(projectId, month);
      const [allowed, spent, reserved] = await redis.budgetReserve(
        keyOf(projectId, month),
        limitNano,
        estimateNano,
        KEY_TTL_SECONDS,
        force ? 1 : 0,
      );
      return { allowed: allowed === 1, month, spentNano: spent, reservedNano: reserved };
    },

    /** Release the reservation and record the real cost, in one MULTI transaction. */
    async settle(projectId, month, { estimateNano, actualNano }) {
      const key = keyOf(projectId, month);
      await redis
        .multi()
        .hincrby(key, 'reserved', -estimateNano)
        .hincrby(key, 'spent', actualNano)
        .expire(key, KEY_TTL_SECONDS)
        .exec();
    },

    async status(projectId) {
      const month = monthOf();
      await ensureSeeded(projectId, month);
      const h = await redis.hgetall(keyOf(projectId, month));
      return { month, spentNano: Number(h.spent ?? 0), reservedNano: Number(h.reserved ?? 0) };
    },
  };
}

export const usdToNano = (usd) => Math.round(usd * NANO_PER_USD);

/**
 * Budget report for a project. Uses the live Redis counters when available,
 * otherwise falls back to the durable usage logs (no reservations then).
 */
export async function budgetReport(budgets, projectId, settings) {
  let st = null;
  if (budgets) {
    st = await budgets.status(projectId).catch((err) => {
      logger.warn('budget status from redis failed, using usage logs', { name: err.name });
      return null;
    });
  }
  if (!st) {
    const month = monthOf();
    st = { month, spentNano: await spentFromLogs(projectId, month), reservedNano: 0 };
  }
  const limitNano = settings ? usdToNano(settings.monthlyUsd) : null;
  return {
    month: st.month,
    budget: settings,
    spentUsd: nanoToUsd(st.spentNano),
    reservedUsd: nanoToUsd(st.reservedNano),
    remainingUsd: limitNano === null ? null : nanoToUsd(Math.max(0, limitNano - st.spentNano - st.reservedNano)),
    usedPercent: limitNano ? Math.round((st.spentNano / limitNano) * 1000) / 10 : null,
  };
}
