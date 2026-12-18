// Business logic for API keys: issue, list, revoke, and authenticate.
import { ApiKey } from '../models/ApiKey.js';
import { Project } from '../models/Project.js';
import { AppError } from '../lib/errors.js';
import { generateApiKey, hashApiKey, looksLikeApiKey } from '../lib/apiKeys.js';
import { getProjectOrThrow } from './projects.service.js';
import { logger } from '../lib/logger.js';
import { getCachedAuth, invalidateAuthCache, setCachedAuth } from './authCache.js';

const DAY_MS = 24 * 60 * 60 * 1000;
// lastUsedAt is written at most once per minute per key. Writing it on every
// request would add a database write to every single request.
const LAST_USED_WRITE_INTERVAL_MS = 60 * 1000;

/** Derived, human-friendly state. Never stored, so it can't drift out of sync. */
export function keyStatus(k, now = new Date()) {
  if (k.revokedAt) return 'revoked';
  if (k.expiresAt && k.expiresAt <= now) return 'expired';
  return 'active';
}

/** Public shape of a key. The hash is deliberately NOT included. */
export function toPublicKey(k) {
  return {
    id: String(k._id),
    projectId: String(k.projectId),
    name: k.name,
    prefix: k.prefix,
    scopes: k.scopes,
    status: keyStatus(k),
    expiresAt: k.expiresAt,
    revokedAt: k.revokedAt,
    lastUsedAt: k.lastUsedAt,
    createdAt: k.createdAt,
  };
}

/** Issue a new key. Returns the plaintext key ONCE, and it can never be retrieved again. */
export async function createKey(projectId, { name, scopes, expiresInDays }) {
  const project = await getProjectOrThrow(projectId);
  if (project.status !== 'active') {
    throw new AppError(409, 'project_disabled', 'Cannot issue keys for a disabled project');
  }
  const { key, prefix, hash } = generateApiKey();
  const doc = await ApiKey.create({
    projectId,
    name,
    prefix,
    hash,
    ...(scopes && { scopes }),
    expiresAt: expiresInDays ? new Date(Date.now() + expiresInDays * DAY_MS) : null,
  });
  return { ...toPublicKey(doc), key };
}

export async function listKeys(projectId, { limit }) {
  await getProjectOrThrow(projectId); // 404 for an unknown project, not an empty list
  const keys = await ApiKey.find({ projectId }).sort({ createdAt: -1, _id: -1 }).limit(limit).lean();
  return keys.map((k) => toPublicKey(k));
}

/** Revoke is idempotent: revoking twice keeps the original revokedAt. */
export async function revokeKey(keyId) {
  // The filter { revokedAt: null } makes "check + set" a single atomic operation.
  await ApiKey.updateOne({ _id: keyId, revokedAt: null }, { $set: { revokedAt: new Date() } });
  invalidateAuthCache(); // a revoked key must stop working now, not when the cache expires
  const key = await ApiKey.findById(keyId).lean();
  if (!key) throw new AppError(404, 'key_not_found', 'API key not found');
  return toPublicKey(key);
}

/**
 * Turn a plaintext key from a request into { key, project }, or throw 401.
 * Every failure gives the same error, so attackers learn nothing about
 * whether a key exists, was revoked, or expired.
 */
export async function authenticateKey(plaintext) {
  const invalid = () => new AppError(401, 'invalid_api_key', 'API key is invalid, revoked or expired');

  if (!looksLikeApiKey(plaintext)) throw invalid(); // skip the DB for obvious junk
  const hash = hashApiKey(plaintext);

  const cached = getCachedAuth(hash);
  if (cached) {
    // Expiry is time-based, so re-check it even on a cache hit.
    if (keyStatus(cached.key) !== 'active') throw invalid();
    touchLastUsed(cached.key);
    return cached;
  }

  const key = await ApiKey.findOne({ hash }).lean();
  if (!key || keyStatus(key) !== 'active') throw invalid();

  const project = await Project.findById(key.projectId).lean();
  if (!project || project.status !== 'active') throw invalid();

  setCachedAuth(hash, { key, project });
  touchLastUsed(key);
  return { key, project };
}

/** True if this key is in the auth cache (so it was valid moments ago). */
export function isCachedKey(plaintext) {
  return looksLikeApiKey(plaintext) && getCachedAuth(hashApiKey(plaintext)) !== null;
}

/** Fire-and-forget: a failed timestamp write must never fail the user's request. */
function touchLastUsed(key) {
  const now = Date.now();
  if (key.lastUsedAt && now - key.lastUsedAt.getTime() < LAST_USED_WRITE_INTERVAL_MS) return;
  // Update our copy too: with the auth cache this object is reused across
  // requests, and a stale lastUsedAt would cause a write on every request.
  key.lastUsedAt = new Date(now);
  ApiKey.updateOne({ _id: key._id }, { $set: { lastUsedAt: new Date(now) } }).catch((err) =>
    logger.warn('failed to update key lastUsedAt', { keyId: String(key._id), name: err.name }),
  );
}
