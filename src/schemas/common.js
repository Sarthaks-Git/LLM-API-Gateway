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
