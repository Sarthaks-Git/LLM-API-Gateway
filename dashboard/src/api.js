// Tiny client for the gateway's admin API. The admin token is kept in
// sessionStorage (cleared when the tab closes), never in localStorage or a cookie.
const TOKEN_KEY = 'gateway-admin-token';

export const getToken = () => sessionStorage.getItem(TOKEN_KEY);
export const setToken = (t) => sessionStorage.setItem(TOKEN_KEY, t);
export const clearToken = () => sessionStorage.removeItem(TOKEN_KEY);

export class ApiError extends Error {
  constructor(status, body) {
    super(body?.error?.message ?? `HTTP ${status}`);
    this.status = status;
  }
}

export async function api(path, params = {}) {
  const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v != null && v !== ''));
  const res = await fetch(`/admin${path}${qs.size ? `?${qs}` : ''}`, {
    headers: { Authorization: `Bearer ${getToken()}` },
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, body);
  return body;
}
