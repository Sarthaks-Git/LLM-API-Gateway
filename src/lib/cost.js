// Turning token counts into money.
//
// Money is never stored as a float: 0.1 + 0.2 !== 0.3 in binary floating
// point, and tiny errors add up across millions of requests. We count in
// whole NANO-dollars (1 USD = 1,000,000,000 nano-USD), an integer.
//
// Prices are "USD per 1 million tokens", so per token:
//   price / 1e6 USD  =  price / 1e6 * 1e9 nano-USD  =  price * 1000 nano-USD
// e.g. $0.10 per 1M tokens = 100 nano-USD per token.
export const NANO_PER_USD = 1_000_000_000;

/** Cost of one request in integer nano-USD. */
export function costNanoUsd(price, { promptTokens = 0, completionTokens = 0 }) {
  if (!price) return 0;
  return Math.round(promptTokens * price.input * 1000 + completionTokens * price.output * 1000);
}

/** For display only: nano-USD → USD number. */
export function nanoToUsd(nano) {
  return nano / NANO_PER_USD;
}
