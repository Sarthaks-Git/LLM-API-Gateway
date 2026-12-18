// Shared helpers for the k6 scripts. k6 runs JavaScript, but it is NOT Node:
// no npm packages, no fs. Only k6's own modules (k6/http, k6/metrics, ...).
import http from 'k6/http';
import { fail } from 'k6';

export const BASE_URL = __ENV.BASE_URL || 'http://localhost:3000';
const ADMIN_API_KEY = __ENV.ADMIN_API_KEY;

export function adminHeaders() {
  if (!ADMIN_API_KEY) fail('set ADMIN_API_KEY, e.g. k6 run -e ADMIN_API_KEY=... load/chat.js');
  return { Authorization: `Bearer ${ADMIN_API_KEY}`, 'Content-Type': 'application/json' };
}

/**
 * Create a throwaway project + API key for this run, using the admin API.
 * Runs once in k6's setup() stage; the returned key is shared by all virtual users.
 */
export function createProjectAndKey(name, body = {}) {
  const project = http.post(
    `${BASE_URL}/admin/projects`,
    JSON.stringify({ name: `${name}-${Date.now()}`, ...body }),
    { headers: adminHeaders() },
  );
  if (project.status !== 201) fail(`create project failed: ${project.status} ${project.body}`);
  const projectId = project.json('id');

  const key = http.post(
    `${BASE_URL}/admin/projects/${projectId}/keys`,
    JSON.stringify({ name: 'k6' }),
    { headers: adminHeaders() },
  );
  if (key.status !== 201) fail(`create key failed: ${key.status} ${key.body}`);
  return { projectId, apiKey: key.json('key') };
}

/** Disable the project afterwards so a leaked load-test key is useless. */
export function disableProject(projectId) {
  http.patch(`${BASE_URL}/admin/projects/${projectId}`, JSON.stringify({ status: 'disabled' }), {
    headers: adminHeaders(),
  });
}

export function chat(apiKey, model = 'mock-1', tags = {}) {
  return http.post(
    `${BASE_URL}/v1/chat`,
    JSON.stringify({ model, messages: [{ role: 'user', content: 'Say hello in five words.' }] }),
    { headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' }, tags },
  );
}
