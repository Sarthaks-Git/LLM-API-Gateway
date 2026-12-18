// Loads and validates environment variables ONCE at startup.
//
// Why validate? process.env values are always strings (or undefined). If a
// required value is missing or malformed we want the server to refuse to
// start with a clear message, instead of failing later in the middle of a
// user's request ("fail fast").
import 'dotenv/config';
import { z } from 'zod';

// "true"/"false" strings → booleans. (z.coerce.boolean would turn "false" into true!)
const bool = z.enum(['true', 'false']).transform((v) => v === 'true');

// An empty value (e.g. "GEMINI_API_KEY=" in .env) means "not set".
const optionalSecret = z.preprocess((v) => (v === '' ? undefined : v), z.string().optional());

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  // z.coerce turns the string "3000" into the number 3000.
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  MONGO_URI: z
    .string()
    .regex(/^mongodb(\+srv)?:\/\//, 'must start with mongodb:// or mongodb+srv://'),
  REDIS_URL: z.string().regex(/^rediss?:\/\//, 'must start with redis:// or rediss://'),
  LOG_LEVEL: z.enum(['error', 'warn', 'info', 'debug']).default('info'),
  // Master token for the /admin API (create projects, issue keys).
  // 32+ chars so it can't be guessed; generate one with:
  //   node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
  ADMIN_API_KEY: z.string().min(32, 'must be at least 32 characters'),
  // 32 random bytes, base64 (44 chars). Encrypts provider API keys stored in Mongo.
  //   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
  ENCRYPTION_KEY: z
    .string()
    .refine((v) => Buffer.from(v, 'base64').length === 32, 'must be 32 bytes, base64-encoded'),
  // Optional provider keys. A key stored through the admin API (encrypted in
  // Mongo) takes priority; these env values are a fallback for simple deploys.
  GEMINI_API_KEY: optionalSecret,
  GROQ_API_KEY: optionalSecret,
  // How long to wait for a provider before giving up (ms).
  PROVIDER_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120000).default(30000),
  // Usage logs older than this are deleted automatically (TTL index).
  USAGE_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(90),
  // Default rate limits for projects that don't set their own.
  DEFAULT_RPM: z.coerce.number().int().min(1).default(60),
  DEFAULT_TPM: z.coerce.number().int().min(1).default(100_000),
  // If Redis is down: true = let requests through (availability first),
  // false = reject with 503 (strict). See docs/DECISIONS.md.
  RATE_LIMIT_FAIL_OPEN: bool.default('true'),
  // Failed API-key attempts allowed per IP per minute before 429.
  AUTH_FAIL_PER_MINUTE: z.coerce.number().int().min(1).default(30),
  // Number of reverse proxies in front of the app (Render/Heroku: 1). Needed
  // so req.ip is the real client IP from X-Forwarded-For, not the proxy's.
  // Never set it higher than the real number: clients could then spoof their IP.
  TRUST_PROXY: z.coerce.number().int().min(0).max(5).default(0),
  // Budgets: if Redis is down, false = refuse requests of projects that HAVE a
  // budget (money is strict), true = allow them unchecked.
  BUDGET_FAIL_OPEN: bool.default('false'),
  // When a request has no max_tokens, assume this many output tokens for the
  // budget reservation (the actual cost is settled afterwards anyway).
  BUDGET_DEFAULT_MAX_TOKENS: z.coerce.number().int().min(1).default(1024),
  // Resilience (M7): retries per provider before failing over, and the circuit breaker.
  PROVIDER_RETRIES: z.coerce.number().int().min(0).max(5).default(2),
  BREAKER_FAILURE_THRESHOLD: z.coerce.number().int().min(1).default(5),
  BREAKER_COOLDOWN_MS: z.coerce.number().int().min(1000).default(30_000),
  // Chaos switch (/admin/chaos) for demos and load tests. NEVER true in production.
  CHAOS_ENABLED: bool.default('false'),
  // Browser origins allowed to call the API (comma-separated), e.g.
  // "https://app.example.com,https://admin.example.com". Empty = no CORS (server-to-server only).
  // How long a successful API key lookup is cached in memory (ms). 0 disables
  // the cache. This is also the longest a revoked key can keep working on OTHER
  // instances (the instance that handled the revoke clears its cache at once).
  AUTH_CACHE_TTL_MS: z.coerce.number().int().min(0).max(300_000).default(10_000),
  CORS_ORIGINS: z
    .string()
    .default('')
    .transform((s) => s.split(',').map((o) => o.trim()).filter(Boolean))
    .pipe(z.array(z.url({ protocol: /^https?$/ }))),
});

/**
 * Validate an env-like object and return a typed, frozen config.
 * Exported separately so tests can pass a fake env without touching process.env.
 */
export function loadConfig(env = process.env) {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    // Only print variable NAMES and the problem, never the values:
    // connection strings can contain passwords.
    const problems = result.error.issues
      .map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${problems}`);
  }
  return Object.freeze(result.data);
}

const config = loadConfig();
export default config;
