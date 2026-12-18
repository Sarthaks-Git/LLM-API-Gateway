// Small Zod building blocks shared by several routes.
import { z } from 'zod';

// A MongoDB ObjectId is 24 hex characters. Validating it up front turns
// "/projects/banana" into a clean 400 instead of a Mongoose CastError (500).
export const objectId = z.string().regex(/^[0-9a-fA-F]{24}$/, 'must be a valid id');

export const idParams = z.object({ id: objectId });

// ?limit=20 → 20 (query strings are always strings, so coerce)
export const listQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

const MAX_RANGE_MS = 366 * 24 * 60 * 60 * 1000;

// ?from=2026-12-01&to=2026-12-18 (ISO dates). Both optional; default is the last 30 days.
export const rangeQuery = z
  .object({
    from: z.coerce.date().optional(),
    to: z.coerce.date().optional(),
  })
  .refine((q) => !q.from || !q.to || q.from < q.to, { message: '"from" must be before "to"' })
  .refine((q) => !q.from || !q.to || q.to - q.from <= MAX_RANGE_MS, { message: 'range can be at most 366 days' });

export const usageLogsQuery = listQuery.extend({
  status: z.enum(['success', 'error']).optional(),
});

// ---- dashboard (M8) ----

const DAY = 24 * 60 * 60 * 1000;
// Largest window per bucket size, so a chart never has more than ~1,500 points.
export const BUCKET_MAX_RANGE_MS = { minute: DAY, hour: 62 * DAY, day: 366 * DAY };

export const dashboardQuery = z
  .object({
    from: z.coerce.date().optional(),
    to: z.coerce.date().optional(),
    projectId: objectId.optional(),
    bucket: z.enum(['minute', 'hour', 'day']).default('hour'),
  })
  .refine((q) => !q.from || !q.to || q.from < q.to, { message: '"from" must be before "to"' })
  .refine((q) => !q.from || !q.to || q.to - q.from <= BUCKET_MAX_RANGE_MS[q.bucket], {
    message: 'range too long for this bucket size (minute ≤ 1 day, hour ≤ 62 days, day ≤ 366 days)',
  });
