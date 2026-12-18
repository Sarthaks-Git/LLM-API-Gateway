// The provider registry: provider name → adapter instance.
// createApp() receives this as a dependency, so tests can inject fakes
// (e.g. a mock that always fails) without touching the network.
import config from '../config/config.js';
import { createMockProvider } from './mock.js';
import { createGeminiProvider } from './gemini.js';
import { createOpenAICompatibleProvider, GROQ_BASE_URL } from './openaiCompatible.js';

export function createProviders({ timeoutMs = config.PROVIDER_TIMEOUT_MS } = {}) {
  return {
    mock: createMockProvider(),
    'mock-backup': createMockProvider({ name: 'mock-backup' }),
    gemini: createGeminiProvider({ timeoutMs }),
    groq: createOpenAICompatibleProvider({ name: 'groq', baseUrl: GROQ_BASE_URL, timeoutMs }),
  };
}
