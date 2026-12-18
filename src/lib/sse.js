// Server-Sent Events (SSE): reading them (from Gemini) and writing them (to our clients).
//
// SSE is plain text over a normal HTTP response that never "finishes" until
// the server is done. Each event is a few "field: value" lines followed by a
// blank line:
//
//   event: error            ← optional event name
//   data: {"text":"Hel"}    ← the payload (may span several data: lines)
//                           ← blank line = end of this event
//   : ping                  ← a line starting with ":" is a comment (keep-alive)

/**
 * Parse an SSE byte stream into events.
 * Network chunks do NOT line up with events: one chunk can hold half an event,
 * or three events. So we buffer text and only emit complete events.
 *
 * @param {AsyncIterable<Uint8Array>} body  e.g. fetch's response.body
 * @returns {AsyncGenerator<{ event: string, data: string }>}
 */
export async function* parseSSE(body) {
  const decoder = new TextDecoder(); // handles UTF-8 characters split across chunks
  let buffer = '';
  let event = 'message';
  let data = [];

  function* drain(final) {
    // Split on \n, \r\n or \r. Keep the last (possibly incomplete) line in the buffer.
    const lines = buffer.split(/\r\n|\r|\n/);
    buffer = final ? '' : lines.pop();
    for (const line of lines) {
      if (line === '') {
        if (data.length) yield { event, data: data.join('\n') };
        event = 'message';
        data = [];
      } else if (line.startsWith(':')) {
        // comment / keep-alive: ignore
      } else {
        const i = line.indexOf(':');
        const field = i === -1 ? line : line.slice(0, i);
        let value = i === -1 ? '' : line.slice(i + 1);
        if (value.startsWith(' ')) value = value.slice(1);
        if (field === 'data') data.push(value);
        else if (field === 'event') event = value;
      }
    }
  }

  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    yield* drain(false);
  }
  buffer += decoder.decode();
  yield* drain(true);
  if (data.length) yield { event, data: data.join('\n') }; // stream ended without a final blank line
}

/**
 * Write one SSE event and respect BACKPRESSURE: if the socket's buffer is full
 * (res.write returns false), wait for 'drain' before writing more. Otherwise a
 * slow client would make us buffer the whole answer in memory.
 */
export function writeSSE(res, data, event) {
  const text = (event ? `event: ${event}\n` : '') + `data: ${data}\n\n`;
  if (res.write(text)) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      res.off('drain', done);
      res.off('close', done);
      resolve();
    };
    res.once('drain', done);
    res.once('close', done); // client gone: stop waiting
  });
}
