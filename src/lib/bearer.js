// Reads "Authorization: Bearer <token>" (RFC 6750). Returns the token or null.
// The scheme name is case-insensitive per the HTTP spec, so "bearer" works too.
export function getBearerToken(req) {
  const header = req.get('authorization');
  if (!header) return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return match ? match[1] : null;
}
