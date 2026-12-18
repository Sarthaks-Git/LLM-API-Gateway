// POST /v1/chat with "stream": true → Server-Sent Events.
//
// The client receives OpenAI-style chunks as the model produces them:
//
//   data: {"object":"chat.completion.chunk","choices":[{"delta":{"role":"assistant","content":""}}]}
//   data: {"object":"chat.completion.chunk","choices":[{"delta":{"content":"Hel"}}]}
//   data: {"object":"chat.completion.chunk","choices":[{"delta":{"content":"lo"}}]}
//   data: {"object":"chat.completion.chunk","choices":[{"delta":{},"finish_reason":"stop"}],"usage":{...}}
//   data: [DONE]
//
// If something fails AFTER streaming started, the status is already 200, so
// the error is sent as an SSE event instead:
//
//   event: error
//   data: {"error":{"code":"provider_unavailable","message":"...","requestId":"..."}}
import crypto from 'node:crypto';
import { AppError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { writeSSE } from '../lib/sse.js';
import { estimateTokens } from '../providers/mock.js';
import { openChatStream, toChunk, translateProviderError } from '../services/chat.service.js';

const HEARTBEAT_MS = 15_000;

export async function handleChatStream(req, res, { router, body, signal }) {
  // Pre-stream failures (unknown model, no key, provider 429...) throw here and
  // become normal JSON errors with the right status code.
  const { model, requested, iterator, first } = await openChatStream({
    router,
    body,
    signal,
    requestId: req.id,
    onResolved: (m, requested) => {
      res.locals.model = m.id;
      res.locals.provider = m.provider;
      res.locals.fallbackFrom = m.id !== requested.id ? requested.id : undefined;
    },
  });

  res.locals.stream = true;
  res.status(200).set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    // no-transform: proxies must not compress/buffer the stream.
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    // nginx (and Render's proxy) buffer responses by default; this turns it off.
    'X-Accel-Buffering': 'no',
    'X-Gateway-Provider': model.provider,
    ...(model.id !== requested.id && { 'X-Gateway-Fallback-From': requested.id }),
  });
  res.flushHeaders(); // send headers now, before the first token

  // Idle connections get killed by proxies/load balancers (often after 60 s).
  // An SSE comment line every 15 s keeps the connection alive; clients ignore it.
  const heartbeat = setInterval(() => res.write(': ping\n\n'), HEARTBEAT_MS);
  heartbeat.unref();

  const meta = { id: `chatcmpl-${crypto.randomUUID().replaceAll('-', '')}`, created: Math.floor(Date.now() / 1000), model };
  let streamedText = '';
  let finished = false;

  try {
    await writeSSE(res, JSON.stringify(toChunk(meta, { role: 'assistant', content: '' })));

    for (let step = first; !step.done; step = await iterator.next()) {
      if (signal.aborted) break; // client went away: stop pulling from the provider
      const event = step.value;
      if (event.type === 'delta') {
        streamedText += event.content;
        await writeSSE(res, JSON.stringify(toChunk(meta, { content: event.content })));
      } else if (event.type === 'done') {
        finished = true;
        res.locals.usage = event.usage;
        const { promptTokens, completionTokens } = event.usage;
        await writeSSE(
          res,
          JSON.stringify({
            ...toChunk(meta, {}, event.finishReason),
            usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens },
          }),
        );
        await writeSSE(res, '[DONE]');
      }
    }
  } catch (err) {
    if (err?.name === 'ProviderError') router.breakerFor(model.provider).onFailure(err);
    const appErr = translateProviderError(err, req.id);
    const safe = appErr instanceof AppError ? appErr : new AppError(500, 'internal_error', 'Something went wrong');
    if (!(appErr instanceof AppError)) logger.error('stream failed', { requestId: req.id, name: err?.name, stack: err?.stack });
    res.locals.errorCode = safe.code;
    if (!signal.aborted) {
      await writeSSE(res, JSON.stringify({ error: { code: safe.code, message: safe.message, requestId: req.id } }), 'error');
    }
  } finally {
    clearInterval(heartbeat);
    // If we stopped early (client gone / error), let the adapter clean up
    // (the Gemini adapter aborts its upstream request in its `finally`).
    if (!finished) await iterator.return?.().catch(() => {});
    if (!finished) {
      // We were still billed by the provider for what was generated, so
      // record an ESTIMATE rather than zero.
      res.locals.usage ??= {
        promptTokens: body.messages.reduce((n, m) => n + estimateTokens(m.content), 0),
        completionTokens: streamedText ? estimateTokens(streamedText) : 0,
      };
    }
    if (!res.writableEnded) res.end();
  }
}
