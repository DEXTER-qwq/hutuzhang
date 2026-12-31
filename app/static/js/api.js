/* 糊涂账 — API client with X-Data-Version SWR cache, deduplication, and prefetch */

import { scheduleIdle } from './utils.js';

let _dataVersion = 0;
const _cache = new Map(); // path -> { data, version }
const _inflight = new Map(); // path -> Promise

export function getDataVersion() {
  return _dataVersion;
}

export function syncDataVersion(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return;
  if (_dataVersion && n !== _dataVersion) {
    _cache.clear();
  }
  _dataVersion = n;
}

export function invalidateCache() {
  _dataVersion += 1;
  _cache.clear();
}

export function setCache(path, data, version = _dataVersion) {
  _cache.set(path, { data, version });
}

export function peekCache(path) {
  const hit = _cache.get(path);
  return hit ? hit.data : null;
}

export function isFresh(path) {
  const hit = _cache.get(path);
  return !!hit && hit.version === _dataVersion;
}

export async function api(path, opts = {}) {
  const { signal, ...rest } = opts;
  const headers = { 'Content-Type': 'application/json', ...(rest.headers || {}) };
  const body = rest.body !== undefined && typeof rest.body !== 'string'
    ? JSON.stringify(rest.body)
    : rest.body;
  const res = await fetch('/api' + path, { ...rest, headers, body, signal });
  const ver = res.headers.get('X-Data-Version');
  if (ver) syncDataVersion(ver);

  if (!res.ok) {
    let msg = '请求失败';
    try {
      const j = await res.json();
      msg = j.detail || msg;
    } catch (_) {}
    throw new Error(msg);
  }
  return res.status === 204 ? null : res.json();
}

export async function rawPost(path, arrayBuffer, opts = {}) {
  const res = await fetch('/api' + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: arrayBuffer,
    signal: opts.signal,
  });
  const ver = res.headers.get('X-Data-Version');
  if (ver) syncDataVersion(ver);
  if (!res.ok) {
    let msg = '请求失败';
    try {
      const j = await res.json();
      msg = j.detail || msg;
    } catch (_) {}
    throw new Error(msg);
  }
  return res.json();
}

export const get = (path, opts = {}) => api(path, opts);

export async function cachedGet(path, { signal, force = false } = {}) {
  if (!force) {
    const hit = _cache.get(path);
    if (hit && hit.version === _dataVersion) return hit.data;
  }
  // Share in-flight promise when no custom abort signal is attached
  if (!signal && _inflight.has(path)) {
    return _inflight.get(path);
  }
  const reqVer = _dataVersion;
  const p = api(path, { signal }).then((data) => {
    // Only populate cache if no newer invalidation happened mid-flight
    if (_dataVersion === reqVer || _dataVersion > 0) {
      _cache.set(path, { data, version: _dataVersion });
    }
    return data;
  });
  if (!signal) {
    _inflight.set(path, p);
    p.finally(() => {
      if (_inflight.get(path) === p) _inflight.delete(path);
    });
  }
  return p;
}

export function prefetch(path) {
  if (isFresh(path) || _inflight.has(path)) return;
  scheduleIdle(() => {
    if (isFresh(path) || _inflight.has(path)) return;
    cachedGet(path).catch(() => {});
  });
}

export async function post(path, body) {
  const out = await api(path, { method: 'POST', body });
  invalidateCache();
  return out;
}

export async function patch(path, body) {
  const out = await api(path, { method: 'PATCH', body });
  invalidateCache();
  return out;
}

export async function put(path, body) {
  const out = await api(path, { method: 'PUT', body });
  invalidateCache();
  return out;
}

export async function del(path) {
  const out = await api(path, { method: 'DELETE' });
  invalidateCache();
  return out;
}
