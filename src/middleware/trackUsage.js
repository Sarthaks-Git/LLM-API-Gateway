// Records one usage row per request, whatever the outcome.
//
// It hooks the response's 'close' event, which fires exactly once when the
// response is done: sent successfully, failed with an error, or the client
// hung up. So successes, validation errors, provider failures and disconnects
// are all logged by this one piece of code, instead of try/catch in every route.
//
// Handlers (and the error handler) leave facts in res.locals:
//   res.locals.model / .provider / .usage / .stream   set by the chat route
//   res.locals.fallbackFrom                           set when a fallback model answered (M7)
//   res.locals.errorCode                               set by errorHandler
import { getModel } from '../providers/catalog.js';
import { costNanoUsd } from '../lib/cost.js';

export function trackUsage(recorder) {
  return (req, res, next) => {
    const started = performance.now();

    res.once('close', () => {
      if (!req.auth) return; // unauthenticated requests have no project to bill
      const l = res.locals;
      const usage = l.usage ?? { promptTokens: 0, completionTokens: 0 };
      const modelId = l.model ?? (typeof req.body?.model === 'string' ? req.body.model.slice(0, 100) : undefined);
      // A disconnect before we finished counts as an error even if the status was 200.
      const ok = res.statusCode < 400 && !l.errorCode && res.writableFinished;

      recorder.record({
        projectId: req.auth.projectId,
        keyId: req.auth.keyId,
        requestId: req.id,
        model: modelId,
        provider: l.provider,
        fallbackFrom: l.fallbackFrom,
        status: ok ? 'success' : 'error',
        httpStatus: res.statusCode,
        errorCode: l.errorCode ?? (res.writableFinished ? undefined : 'client_disconnected'),
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
        totalTokens: usage.promptTokens + usage.completionTokens,
        costNanoUsd: costNanoUsd(getModel(modelId)?.price, usage),
        latencyMs: Math.round(performance.now() - started),
        stream: Boolean(l.stream),
        createdAt: new Date(),
      });
    });
    next();
  };
}
