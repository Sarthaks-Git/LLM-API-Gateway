// The model catalog: every model a client may ask for, which provider serves
// it, and what it costs.
//
// Clients send `"model": "gemini-2.5-flash-lite"` and never need to know which
// provider or URL is behind it. Changing providers or prices is a change to
// this one file, not to client code.
//
// Prices are USD per 1 MILLION tokens (how providers publish them). Checked
// against the Gemini and Groq pricing pages on 2026-12-18. Prices change, so
// re-check before relying on cost numbers. Prices marked `estimated` were not
// published (Groq lists them as "contact sales").
export const MODELS = {
  // Free, offline, deterministic. Used in tests, demos and load tests.
  'mock-1': { provider: 'mock', upstream: 'mock-1', price: { input: 0, output: 0 } },

  // Google Gemini (all have a free tier in AI Studio)
  'gemini-2.5-flash-lite': { provider: 'gemini', upstream: 'gemini-2.5-flash-lite', price: { input: 0.1, output: 0.4 } },
  'gemini-3.1-flash-lite': { provider: 'gemini', upstream: 'gemini-3.1-flash-lite', price: { input: 0.25, output: 1.5 } },
  'gemini-3-flash-preview': { provider: 'gemini', upstream: 'gemini-3-flash-preview', price: { input: 0.5, output: 3.0 } },

  // Groq (OpenAI-compatible API), added in M7
  'gpt-oss-20b': { provider: 'groq', upstream: 'openai/gpt-oss-20b', price: { input: 0.17, output: 0.36 } },
  'gpt-oss-120b': { provider: 'groq', upstream: 'openai/gpt-oss-120b', price: { input: 0.33, output: 0.71 } },
  'llama-3.1-8b-instant': { provider: 'groq', upstream: 'llama-3.1-8b-instant', price: { input: 0.05, output: 0.08, estimated: true } },
};

export function getModel(id) {
  return Object.hasOwn(MODELS, id) ? { id, ...MODELS[id] } : null;
}

export function listModels() {
  return Object.entries(MODELS).map(([id, m]) => ({ id, provider: m.provider }));
}
