// Request shapes for the /admin API. Zod strips unknown fields, so a client
// can't sneak in fields like "hash" or "revokedAt".
import { z } from 'zod';
import { PROJECT_STATUSES } from '../models/Project.js';
import { SCOPES } from '../models/ApiKey.js';
import { KEYED_PROVIDERS } from '../models/ProviderCredential.js';

const name = z.string().trim().min(1).max(100);

// null resets a limit to the server default.
const limits = z
  .object({
    requestsPerMinute: z.number().int().min(1).max(1_000_000).nullable().optional(),
    tokensPerMinute: z.number().int().min(1).max(1_000_000_000).nullable().optional(),
  })
  .strict(); // typo'd limit names are an error, not silently ignored

export const createProjectBody = z.object({
  name,
  description: z.string().trim().max(500).optional(),
  limits: limits.optional(),
});

export const updateProjectBody = z
  .object({
    name: name.optional(),
    description: z.string().trim().max(500).optional(),
    status: z.enum(PROJECT_STATUSES).optional(),
    limits: limits.optional(),
  })
  .refine((b) => Object.keys(b).length > 0, { message: 'provide at least one field to update' });

export const createKeyBody = z.object({
  name,
  scopes: z.array(z.enum(SCOPES)).min(1).optional(),
  // Optional expiry, e.g. 30 → the key stops working after 30 days.
  expiresInDays: z.number().int().min(1).max(365).optional(),
});

// ---- provider keys ----

export const providerParams = z.object({ provider: z.enum(KEYED_PROVIDERS) });

export const setProviderKeyBody = z.object({
  // Real provider keys are 30-60 chars; the bounds just reject obvious junk.
  apiKey: z.string().trim().min(10).max(500),
});
