// Protects /admin/* with one master token (ADMIN_API_KEY).
//
// This is "machine auth" for the operator, not user login: there are no
// users or passwords in this project. Whoever holds the admin token can
// create projects and issue keys, so it lives only in the server env.
import { AppError } from '../lib/errors.js';
import { getBearerToken } from '../lib/bearer.js';
import { safeEqual } from '../lib/apiKeys.js';

/** Factory: the expected token is injected, so tests can pass their own. */
export function adminAuth(adminKey) {
  return (req, res, next) => {
    const token = getBearerToken(req);
    // safeEqual = constant-time compare, so timing can't reveal the token
    // character by character.
    if (!token || !safeEqual(token, adminKey)) {
      // Tell the client which auth scheme to use (RFC 7235).
      res.set('WWW-Authenticate', 'Bearer realm="admin"');
      return next(new AppError(401, 'unauthorized', 'Missing or invalid admin token'));
    }
    next();
  };
}
