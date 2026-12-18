// Dashboard analytics over usage logs (M8): gateway-wide or per project.
//
//   overview   → totals, latency percentiles, error rate, breakdowns by
//                provider / model / project / error code, failover count
//   timeseries → the same metrics per minute/hour/day bucket, for charts
//
// Everything is computed INSIDE MongoDB with one aggregation each:
//   $match   → uses the {createdAt} (TTL) or {projectId, createdAt} index
//   $facet   → several independent groupings over the same matched rows, in one query
//   $percentile (MongoDB 7.0+) → p50/p95/p99 latency without sorting in Node
import mongoose from 'mongoose';
import { UsageLog } from '../models/UsageLog.js';
import { nanoToUsd } from '../lib/cost.js';
import { resolveRange } from './usage.service.js';

const P = [0.5, 0.95, 0.99];

function matchStage({ from, to, projectId }) {
  const match = { createdAt: { $gte: from, $lt: to } };
  if (projectId) match.projectId = new mongoose.Types.ObjectId(projectId);
  return { $match: match };
}

// Shared accumulators. Latency percentiles only over SUCCESSFUL requests:
// a fast 400 or a 30 s timeout would distort "how fast are answers".
const sums = {
  requests: { $sum: 1 },
  errors: { $sum: { $cond: [{ $eq: ['$status', 'error'] }, 1, 0] } },
  promptTokens: { $sum: '$promptTokens' },
  completionTokens: { $sum: '$completionTokens' },
  costNanoUsd: { $sum: '$costNanoUsd' },
  fallbacks: { $sum: { $cond: [{ $ifNull: ['$fallbackFrom', false] }, 1, 0] } },
  latency: {
    $percentile: {
      input: { $cond: [{ $eq: ['$status', 'success'] }, '$latencyMs', null] }, // nulls are ignored
      p: P,
      method: 'approximate',
    },
  },
};

const ms = (v) => (v == null ? null : Math.round(v));

function shape(g) {
  const [p50, p95, p99] = g.latency ?? [];
  return {
    requests: g.requests,
    errors: g.errors,
    errorRate: g.requests ? Math.round((g.errors / g.requests) * 10_000) / 10_000 : 0,
    promptTokens: g.promptTokens,
    completionTokens: g.completionTokens,
    totalTokens: g.promptTokens + g.completionTokens,
    costUsd: nanoToUsd(g.costNanoUsd),
    fallbacks: g.fallbacks,
    latencyMs: { p50: ms(p50), p95: ms(p95), p99: ms(p99) },
  };
}

const EMPTY = { requests: 0, errors: 0, promptTokens: 0, completionTokens: 0, costNanoUsd: 0, fallbacks: 0, latency: [] };

export async function overview(query = {}) {
  const { from, to } = resolveRange(query);
  const [facets] = await UsageLog.aggregate([
    matchStage({ from, to, projectId: query.projectId }),
    {
      $facet: {
        totals: [{ $group: { _id: null, ...sums } }],
        byProvider: [{ $group: { _id: '$provider', ...sums } }, { $sort: { requests: -1 } }],
        byModel: [{ $group: { _id: '$model', ...sums } }, { $sort: { costNanoUsd: -1, requests: -1 } }, { $limit: 20 }],
        byProject: [
          { $group: { _id: '$projectId', ...sums } },
          { $sort: { costNanoUsd: -1, requests: -1 } },
          { $limit: 10 },
          // Join the project name. $lookup runs on 10 rows, after the limit.
          { $lookup: { from: 'projects', localField: '_id', foreignField: '_id', as: 'project', pipeline: [{ $project: { name: 1 } }] } },
        ],
        errorsByCode: [
          { $match: { status: 'error' } },
          { $group: { _id: { $ifNull: ['$errorCode', 'unknown'] }, count: { $sum: 1 } } },
          { $sort: { count: -1 } },
          { $limit: 20 },
        ],
      },
    },
  ]);

  return {
    from,
    to,
    projectId: query.projectId ?? null,
    totals: shape(facets.totals[0] ?? EMPTY),
    byProvider: facets.byProvider.map((g) => ({ provider: g._id ?? null, ...shape(g) })),
    byModel: facets.byModel.map((g) => ({ model: g._id ?? null, ...shape(g) })),
    byProject: facets.byProject.map((g) => ({ projectId: String(g._id), name: g.project[0]?.name ?? null, ...shape(g) })),
    errorsByCode: facets.errorsByCode.map((g) => ({ code: g._id, count: g.count })),
  };
}

const BUCKET_MS = { minute: 60_000, hour: 3_600_000, day: 86_400_000 };

/** Start of the UTC bucket containing `date` (same as $dateTrunc with timezone UTC). */
export function truncate(date, bucket) {
  const d = new Date(date);
  if (bucket === 'day') return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  return new Date(Math.floor(d.getTime() / BUCKET_MS[bucket]) * BUCKET_MS[bucket]);
}

export async function timeseries(query = {}) {
  const { from, to } = resolveRange(query);
  const bucket = query.bucket ?? 'hour';

  const rows = await UsageLog.aggregate([
    matchStage({ from, to, projectId: query.projectId }),
    { $group: { _id: { $dateTrunc: { date: '$createdAt', unit: bucket, timezone: 'UTC' } }, ...sums } },
    { $sort: { _id: 1 } },
  ]);

  // Fill empty buckets with zeros so charts get a continuous time axis.
  const byTime = new Map(rows.map((r) => [r._id.getTime(), r]));
  const points = [];
  for (let t = truncate(from, bucket).getTime(); t < to.getTime(); t += BUCKET_MS[bucket]) {
    points.push({ t: new Date(t), ...shape(byTime.get(t) ?? EMPTY) });
  }
  return { from, to, bucket, projectId: query.projectId ?? null, points };
}
