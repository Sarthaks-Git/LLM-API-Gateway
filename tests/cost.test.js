import { describe, it, expect } from 'vitest';
import { costNanoUsd, nanoToUsd } from '../src/lib/cost.js';

describe('cost', () => {
  it('prices input and output tokens separately, in integer nano-USD', () => {
    // $0.10 in / $0.40 out per 1M tokens
    const price = { input: 0.1, output: 0.4 };
    expect(costNanoUsd(price, { promptTokens: 1000, completionTokens: 500 })).toBe(100_000 + 200_000);
    expect(Number.isInteger(costNanoUsd({ input: 0.33, output: 0.71 }, { promptTokens: 7, completionTokens: 3 }))).toBe(true);
  });

  it('1M tokens at the list price costs exactly the list price', () => {
    expect(nanoToUsd(costNanoUsd({ input: 0.25, output: 1.5 }, { promptTokens: 1e6, completionTokens: 0 }))).toBe(0.25);
    expect(nanoToUsd(costNanoUsd({ input: 0.25, output: 1.5 }, { promptTokens: 0, completionTokens: 1e6 }))).toBe(1.5);
  });

  it('is free for the mock model and for missing prices', () => {
    expect(costNanoUsd({ input: 0, output: 0 }, { promptTokens: 10, completionTokens: 10 })).toBe(0);
    expect(costNanoUsd(undefined, { promptTokens: 10 })).toBe(0);
  });

  it('integer sums do not drift the way floats do', () => {
    const perCall = costNanoUsd({ input: 0.1, output: 0.2 }, { promptTokens: 1, completionTokens: 1 });
    let total = 0;
    for (let i = 0; i < 1_000_000; i++) total += perCall;
    expect(total).toBe(300_000_000); // exactly $0.30
  });
});
