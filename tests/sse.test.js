import { describe, it, expect } from 'vitest';
import { parseSSE } from '../src/lib/sse.js';

const enc = new TextEncoder();
async function* chunks(...parts) {
  for (const p of parts) yield typeof p === 'string' ? enc.encode(p) : p;
}
async function collect(gen) {
  const out = [];
  for await (const e of gen) out.push(e);
  return out;
}

describe('parseSSE', () => {
  it('parses simple events', async () => {
    const events = await collect(parseSSE(chunks('data: a\n\ndata: b\n\n')));
    expect(events).toEqual([
      { event: 'message', data: 'a' },
      { event: 'message', data: 'b' },
    ]);
  });

  it('handles events split across network chunks at any point', async () => {
    const text = 'data: {"x":1}\n\nevent: error\ndata: oops\n\n';
    for (let cut = 1; cut < text.length; cut++) {
      const events = await collect(parseSSE(chunks(text.slice(0, cut), text.slice(cut))));
      expect(events).toEqual([
        { event: 'message', data: '{"x":1}' },
        { event: 'error', data: 'oops' },
      ]);
    }
  });

  it('handles CRLF line endings, multi-line data and comments', async () => {
    const events = await collect(parseSSE(chunks(': ping\r\n\r\ndata: line1\r\ndata: line2\r\n\r\n')));
    expect(events).toEqual([{ event: 'message', data: 'line1\nline2' }]);
  });

  it('decodes multi-byte UTF-8 characters split between chunks', async () => {
    const bytes = enc.encode('data: नमस्ते 👋\n\n');
    const events = await collect(parseSSE(chunks(bytes.slice(0, 9), bytes.slice(9))));
    expect(events[0].data).toBe('नमस्ते 👋');
  });

  it('emits a trailing event without a final blank line', async () => {
    expect(await collect(parseSSE(chunks('data: last')))).toEqual([{ event: 'message', data: 'last' }]);
  });
});
