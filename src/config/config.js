// Loads and validates environment variables ONCE at startup.
//
// Why validate? process.env values are always strings (or undefined). If a
// required value is missing or malformed we want the server to refuse to
// start with a clear message, instead of failing later in the middle of a
// user's request ("fail fast").
import 'dotenv/config';
import { z } from 'zod';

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
