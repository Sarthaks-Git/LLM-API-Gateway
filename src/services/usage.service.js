// Usage reports: "how many requests, tokens and dollars did project X use?"
//
// Computed with a MongoDB AGGREGATION PIPELINE: the database filters, groups
// and sums the rows itself and returns a few summary documents, instead of
// shipping thousands of rows to Node to be added up in JavaScript.
import mongoose from 'mongoose';
import { UsageLog } from '../models/UsageLog.js';
import { nanoToUsd } from '../lib/cost.js';
import { getProjectOrThrow } from './projects.service.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Default window: the last 30 days. */
export function resolveRange({ from, to } = {}) {
  const end = to ?? new Date();
  const start = from ?? new Date(end.getTime() - 30 * DAY_MS);
  return { from: start, to: end };
}

function shape(g) {
  return {
    requests: g.requests,
    errors: g.errors,
    promptTokens: g.promptTokens,
    completionTokens: g.completionTokens,
    totalTokens: g.promptTokens + g.completionTokens,
    costUsd: nanoToUsd(g.costNanoUsd),
    avgLatencyMs: g.requests ? Math.round(g.latencySum / g.requests) : 0,
  };
}

export async function summarizeUsage(projectId, range) {
  await getProjectOrThrow(projectId); // 404 for unknown projects
  const { from, to } = resolveRange(range);

  const groups = await UsageLog.aggregate([
    // 1. $match FIRST so the {projectId, createdAt} index is used and only
    //    this project's rows in this window flow through the pipeline.
    { $match: { projectId: new mongoose.Types.ObjectId(projectId), createdAt: { $gte: from, $lt: to } } },
    // 2. $group: one output document per model, with running sums.
    {
      $group: {
        _id: '$model',
        requests: { $sum: 1 },
        errors: { $sum: { $cond: [{ $eq: ['$status', 'error'] }, 1, 0] } },
        promptTokens: { $sum: '$promptTokens' },
        completionTokens: { $sum: '$completionTokens' },
        costNanoUsd: { $sum: '$costNanoUsd' },
        latencySum: { $sum: { $ifNull: ['$latencyMs', 0] } },
      },
    },
    // 3. Most expensive models first.
    { $sort: { costNanoUsd: -1, requests: -1 } },
  ]);

  // Grand totals = sum of the per-model groups (sums in integer nano-USD, converted once).
  const total = groups.reduce(
    (t, g) => {
      for (const k of ['requests', 'errors', 'promptTokens', 'completionTokens', 'costNanoUsd', 'latencySum']) t[k] += g[k];
      return t;
    },
    { requests: 0, errors: 0, promptTokens: 0, completionTokens: 0, costNanoUsd: 0, latencySum: 0 },
  );

  return {
    projectId,
    from,
    to,
    totals: shape(total),
    byModel: groups.map((g) => ({ model: g._id ?? null, ...shape(g) })),
  };
}

export async function listUsageLogs(projectId, { limit = 50, status } = {}) {
  await getProjectOrThrow(projectId);
  const filter = { projectId };
  if (status) filter.status = status;
  const rows = await UsageLog.find(filter).sort({ createdAt: -1 }).limit(limit).lean();
  return rows.map(({ _id, projectId: p, keyId, costNanoUsd, ...rest }) => ({
    id: String(_id),
    projectId: String(p),
    keyId: String(keyId),
    ...rest,
    costUsd: nanoToUsd(costNanoUsd),
  }));
}
