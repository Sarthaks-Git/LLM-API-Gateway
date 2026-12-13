// Gives every request a unique ID and returns it in the X-Request-Id header.
//
// When a client reports "my request failed", they send us this ID and we can
// find every log line for exactly that request. If an upstream proxy already
// set an ID we keep it (only if it looks safe), so one ID follows the request
// across systems.
import { randomUUID } from 'node:crypto';

const SAFE_ID = /^[A-Za-z0-9_-]{8,64}$/;

export function requestId(req, res, next) {
  const incoming = req.get('x-request-id');
  req.id = incoming && SAFE_ID.test(incoming) ? incoming : randomUUID();
  res.set('X-Request-Id', req.id);
  next();
}
