// SKP API client — thin fetch wrapper. Auth uses an httpOnly session cookie set by the server.
let onUnauthorized = () => {};
let onSessionEvent = () => {};

export function setApiHandlers(h) {
  if (h.onUnauthorized) onUnauthorized = h.onUnauthorized;
  if (h.onSessionEvent) onSessionEvent = h.onSessionEvent;
}

export class ApiError extends Error {
  constructor(status, message, code) {
    super(message || 'Request failed');
    this.status = status;
    this.code = code;
    this.isApiError = true;
  }
}

export async function api(path, opts = {}) {
  const { method = 'GET', body, headers = {}, timeoutMs = 30000 } = opts;
  const init = { method, credentials: 'same-origin', headers: { Accept: 'application/json', ...headers } };
  if (body !== undefined) {
    if (body instanceof FormData) {
      init.body = body;
    } else {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  init.signal = ctrl.signal;
  let res;
  try {
    res = await fetch('/api' + path, init);
  } catch (e) {
    clearTimeout(timer);
    throw new ApiError(0, 'Network error — check your connection and try again', 'network_error');
  }
  clearTimeout(timer);
  let data = null;
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('application/json')) {
    data = await res.json().catch(() => null);
  } else if (!res.ok) {
    data = { error: await res.text().catch(() => '') };
  }
  if (!res.ok) {
    const msg = (data && (data.error || data.message)) || `Request failed (${res.status})`;
    const err = new ApiError(res.status, msg, data && data.code);
    if (res.status === 401 && !path.startsWith('/auth/')) onUnauthorized(err);
    if (data && data.sessionEnded) onSessionEvent({ type: 'session_ended', message: data.error });
    if (data && data.forceLogout) onSessionEvent({ type: 'session_ended', message: data.error || 'Session ended' });
    throw err;
  }
  return data;
}

export const get = (p) => api(p);
export const post = (p, body) => api(p, { method: 'POST', body: body === undefined ? {} : body });
export const put = (p, body) => api(p, { method: 'PUT', body: body ?? {} });
export const patch = (p, body) => api(p, { method: 'PATCH', body: body ?? {} });
export const del = (p) => api(p, { method: 'DELETE' });

export function qs(obj = {}) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(obj)) if (v !== undefined && v !== null && v !== '') p.set(k, v);
  const s = p.toString();
  return s ? '?' + s : '';
}

export function fmtCoins(n) {
  const v = Number(n || 0);
  if (Math.abs(v) >= 1e9) return (v / 1e9).toFixed(2) + 'B';
  if (Math.abs(v) >= 1e6) return (v / 1e6).toFixed(2) + 'M';
  return v.toLocaleString('en-US');
}

export function fmtUsd(n) {
  return '$' + Number(n || 0).toFixed(2);
}

export function timeAgo(iso) {
  if (!iso) return '';
  const t = new Date(iso).getTime();
  const diff = Math.max(0, Date.now() - t) / 1000;
  if (diff < 60) return 'just now';
  if (diff < 3600) return Math.floor(diff / 60) + 'm';
  if (diff < 86400) return Math.floor(diff / 3600) + 'h';
  if (diff < 2592000) return Math.floor(diff / 86400) + 'd';
  return new Date(iso).toLocaleDateString();
}

export function fmtDate(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function mmss(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  const m = Math.floor(s / 60);
  return `${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

export function initials(name) {
  return String(name || 'U').split(/\s+/).map((x) => x[0]).slice(0, 2).join('').toUpperCase();
}

// Upload a file (image or video) to the server's uploads endpoint; returns { url, ... }
export async function uploadFile(file, kind = 'image') {
  const fd = new FormData();
  fd.append('file', file);
  fd.append('kind', kind);
  const res = await fetch('/api/uploads/' + kind, { method: 'POST', body: fd, credentials: 'same-origin' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error || 'Upload failed');
  return data;
}
