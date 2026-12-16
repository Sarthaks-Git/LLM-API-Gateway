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
