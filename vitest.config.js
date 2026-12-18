import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    // Test files share one test database, so run files one at a time.
    fileParallelism: false,
    // Tests get their own safe env, so they never depend on (or touch) your .env values.
    env: {
      NODE_ENV: 'test',
      MONGO_URI: 'mongodb://127.0.0.1:27017/llm_gateway_test',
      REDIS_URL: 'redis://127.0.0.1:6379/1',
      ADMIN_API_KEY: 'test-admin-key-0123456789abcdefghijklmnop',
      // 32 bytes of 0x01, base64. Test-only, never used outside tests.
      ENCRYPTION_KEY: 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=',
      // Make sure tests never pick up real provider keys from the shell.
      GEMINI_API_KEY: '',
      GROQ_API_KEY: '',
      // Tests change keys/projects directly in the DB, so caching is off by
      // default; tests/authCache.test.js turns it on explicitly.
      AUTH_CACHE_TTL_MS: '0',
    },
  },
});
