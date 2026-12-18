// One error type for everything that can go wrong while talking to a provider.
//
// Each adapter (Gemini, Groq, mock) translates its own provider's errors into
// a ProviderError with a small, fixed set of "kinds". The rest of the gateway
// (routes now, retries and failover in M7) only ever reasons about these kinds,
// never about Gemini- or Groq-specific status codes.
import { AppError } from '../lib/errors.js';

/**
 * kind:
 *   auth            the PROVIDER rejected OUR provider key (operator problem, not the client's)
 *   rate_limited    the provider said 429 / quota exhausted
 *   timeout         no answer within PROVIDER_TIMEOUT_MS
 *   unavailable     5xx from the provider, network error, malformed response
 *   bad_request     the provider rejected the request itself (e.g. prompt too long)
 *   not_configured  we have no API key for this provider
 *   circuit_open    our circuit breaker is skipping this provider (M7)
 */
export const PROVIDER_ERROR_KINDS = ['auth', 'rate_limited', 'timeout', 'unavailable', 'bad_request', 'not_configured', 'circuit_open'];

// Which kinds are worth retrying or failing over to another provider (used in M7).
const RETRYABLE = new Set(['rate_limited', 'timeout', 'unavailable', 'circuit_open']);

export class ProviderError extends Error {
  constructor(kind, message, { provider, upstreamStatus } = {}) {
    super(message);
    this.name = 'ProviderError';
    this.kind = kind;
    this.provider = provider;
    this.upstreamStatus = upstreamStatus;
    this.retryable = RETRYABLE.has(kind);
  }
}

// How each kind looks to OUR client. Note "auth" becomes 502, not 401: the
// client's gateway key was fine; it's the gateway's provider key that failed.
// Telling the client "401" would make them think THEIR key is wrong.
const TO_HTTP = {
  auth: [502, 'provider_auth_error', 'The gateway could not authenticate with the provider'],
  rate_limited: [503, 'provider_rate_limited', 'The provider is rate limiting requests; try again shortly'],
  timeout: [504, 'provider_timeout', 'The provider did not respond in time'],
  unavailable: [502, 'provider_unavailable', 'The provider is unavailable'],
  bad_request: [400, 'provider_rejected_request', 'The provider rejected the request'],
  not_configured: [503, 'provider_not_configured', 'No API key is configured for this provider'],
  circuit_open: [503, 'provider_circuit_open', 'The provider is temporarily disabled after repeated failures'],
};

/** Convert a ProviderError into the AppError the client sees. Upstream messages are NOT forwarded (they can contain internals). */
export function toAppError(err) {
  const [status, code, message] = TO_HTTP[err.kind] ?? TO_HTTP.unavailable;
  return new AppError(status, code, message, { provider: err.provider });
}

/** Map an upstream HTTP status to a kind. Shared by all HTTP-based adapters. */
export function kindFromStatus(status) {
  if (status === 401 || status === 403) return 'auth';
  if (status === 429) return 'rate_limited';
  if (status === 408) return 'timeout';
  if (status >= 500) return 'unavailable';
  if (status >= 400) return 'bad_request';
  return 'unavailable';
}
