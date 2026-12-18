// Request shapes for the /admin API. Zod strips unknown fields, so a client
// can't sneak in fields like "hash" or "revokedAt".
import { z } from 'zod';
import { PROJECT_STATUSES, BUDGET_POLICIES } from '../models/Project.js';
import { getModel } from '../providers/catalog.js';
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

const budget = z
  .object({
    monthlyUsd: z.number().min(0).max(1_000_000).nullable().optional(), // null removes the budget
    policy: z.enum(BUDGET_POLICIES).optional(),
    warnAtPercent: z.number().int().min(1).max(100).optional(),
    downgradeModel: z
      .string()
      .refine((m) => getModel(m) !== null, 'must be a model from GET /v1/models')
      .nullable()
      .optional(),
  })
  .strict();
// (The rule "downgrade needs a downgradeModel" depends on what's already stored,
// so it's checked in projects.service, not here.)

export const createProjectBody = z.object({
  name,
  description: z.string().trim().max(500).optional(),
  limits: limits.optional(),
  budget: budget.optional(),
});

export const updateProjectBody = z
  .object({
    name: name.optional(),
    description: z.string().trim().max(500).optional(),
    status: z.enum(PROJECT_STATUSES).optional(),
    limits: limits.optional(),
    budget: budget.optional(),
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

// ---- chaos switch ----

export const chaosParams = z.object({ provider: z.string().min(1).max(50) });

export const chaosBody = z.object({
  failRate: z.number().min(0).max(1).default(1), // 0.3 = 30% of calls fail
  failKind: z.enum(['unavailable', 'timeout', 'rate_limited']).default('unavailable'),
  latencyMs: z.number().int().min(0).max(60_000).default(0),
});
