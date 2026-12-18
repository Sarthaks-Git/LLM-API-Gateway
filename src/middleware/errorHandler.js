// Last stops in the middleware chain.
//
// Every error response has the same shape, so client apps only need to handle one format:
//   { "error": { "code": "rate_limited", "message": "...", "requestId": "..." } }
import { AppError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';

/** No route matched → 404 in our standard format (instead of Express' HTML page). */
export function notFound(req, res, next) {
  next(new AppError(404, 'not_found', `No route for ${req.method} ${req.path}`));
}

// Express recognises an error handler by its 4 arguments, so `next` must stay
// in the signature even though we don't call it.
export function errorHandler(err, req, res, next) {
  let status = 500;
  let code = 'internal_error';
  let message = 'Something went wrong';
  let details;

  if (err instanceof AppError) {
    ({ status, code, message, details } = err);
  } else if (err.type === 'entity.parse.failed') {
    // Thrown by express.json() when the body isn't valid JSON.
    status = 400;
    code = 'invalid_json';
    message = 'Request body is not valid JSON';
  } else if (err.type === 'entity.too.large') {
    status = 413;
    code = 'payload_too_large';
    message = 'Request body is too large';
  }

  // Only UNEXPECTED errors (bugs) get logged with a stack trace. An AppError
  // with a 5xx status (e.g. provider down) was raised on purpose and already
  // logged where it happened. Stack traces never go to clients.
  if (status >= 500 && !(err instanceof AppError)) {
    logger.error('unhandled error', { requestId: req.id, name: err.name, stack: err.stack });
  }

  // Let the usage tracker know how this request ended.
  res.locals.errorCode = code;

  const body = { code, message, requestId: req.id };
  if (details !== undefined) body.details = details;
  res.status(status).json({ error: body });
}
