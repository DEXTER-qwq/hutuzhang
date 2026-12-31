/* 糊涂账 — centralized state store, lookup indexes, and view lifecycle */

import { $, esc, monthLabel } from './utils.js';

export const state = {
  meta: null,
  catById: new Map(),
  accById: new Map(),
  month: null,
  monthBeforeSearch: null,
  view: 'overview',
  overview: null,
  budgetData: null,
  statsData: null, // cached stats response for 0ms local metric/catMetric switches
  ledger: {
    items: [],
    total: 0,
    offset: 0,
    expense_cents: 0,
    income_cents: 0,
    nextCursor: null,
    loading: false,
  },
  filters: {
    usage: '',
    status: '',
    category_id: '',
    account_id: '',
    q: '',
    exactCategory: false,
  },
  ledgerDate: '',
  ledgerRange: null,
  ledgerContinuous: false,
  selection: new Set(),
  importPreview: null,
  importFile: null,
  importMode: 'merge',
  routeParams: null,
  stats: {
    period: 'month',
    key: '',
    scope: 'all',
    metric: 'expense',
    catMetric: 'expense',
    scrollTo: '',
  },
};

export function setMeta(meta) {
  state.meta = meta;
  state.catById = new Map((meta?.categories || []).map((c) => [c.id, c]));
  state.accById = new Map((meta?.accounts || []).map((a) => [a.id, a]));
  setSideCount();
}

export function setSideCount() {
  const m = state.meta;
  const el = $('#side-count');
  if (m && el) el.textContent = m.entry_count + ' 笔账目 · 本地存储';
}

export function refreshMonthLabel() {
  const label = $('#month-label');
  const prev = $('#month-prev');
  const next = $('#month-next');
  if (!label) return;
  if (state.ledgerRange) {
    label.textContent = state.ledgerRange.label;
    prev.disabled = true;
    next.disabled = true;
    return;
  }
  label.textContent = monthLabel(state.month);
  prev.disabled = state.month === 'all';
  next.disabled = state.month === 'all';
}

/* ------------------------------------------------------------------ view abort controllers */

const _viewControllers = new Map();
const _viewSeq = new Map();

/**
 * Cancels any previous in-flight work/listeners owned by `key` (e.g. 'overview', 'ledger'),
 * returning a fresh AbortSignal and an `isCurrent()` guard against out-of-order responses.
 */
export function beginViewTask(key) {
  const prev = _viewControllers.get(key);
  if (prev) prev.abort();
  const ctrl = new AbortController();
  _viewControllers.set(key, ctrl);
  const seq = (_viewSeq.get(key) || 0) + 1;
  _viewSeq.set(key, seq);
  return {
    signal: ctrl.signal,
    isCurrent: () => _viewSeq.get(key) === seq && !ctrl.signal.aborted,
  };
}

export function abortViewTask(key) {
  const prev = _viewControllers.get(key);
  if (prev) {
    prev.abort();
    _viewControllers.delete(key);
  }
}

/* ------------------------------------------------------------------ category & rule helpers */

export function categoryParents(kind) {
  const cats = (state.meta?.categories || []).filter((c) => !c.archived);
  const parents = cats.filter((c) => !c.parent_id);
  const incomeParent = parents.find((p) => p.name === '收入');
  return kind === 'income'
    ? (incomeParent ? [incomeParent] : [])
    : parents.filter((p) => p.name !== '收入');
}

export function categoryParentOf(id) {
  const c = state.catById.get(Number(id));
  if (!c || c.archived) return null;
  return c.parent_id || c.id;
}

export function categoryParentOptions(selectedParent, kind) {
  return categoryParents(kind).map((p) =>
    `<option value="${p.id}" ${String(selectedParent) === String(p.id) ? 'selected' : ''}>${esc(p.name)}</option>`
  ).join('');
}

export function categoryChildOptions(parentId, selected) {
  const pid = Number(parentId);
  const kids = (state.meta?.categories || []).filter((c) => c.parent_id === pid && !c.archived);
  let out = `<option value="${parentId}" ${String(selected) === String(parentId) ? 'selected' : ''}>不细分</option>`;
  out += kids.map((k) =>
    `<option value="${k.id}" ${String(selected) === String(k.id) ? 'selected' : ''}>${esc(k.name)}</option>`
  ).join('');
  return out;
}

export function catInfo(id) {
  const c = state.catById.get(Number(id));
  if (!c) return null;
  const p = c.parent_id ? state.catById.get(c.parent_id) : null;
  return { parent: p ? p.name : c.name, child: c.parent_id ? c.name : '' };
}

const TRAIN_WORDS = ['高铁', '动车', '火车', '铁路', '12306'];

export function workRuleMatch(parent, child, text) {
  const wr = (state.meta?.rules && state.meta.rules.work) || { keywords: [], exclude: [] };
  const body = [parent || '', child || '', text || ''].join(' ');
  const localTransit = (wr.exclude || []).some((w) => w && body.includes(w));
  return (wr.keywords || []).some((w) => {
    if (!w || !body.includes(w)) return false;
    if (localTransit && TRAIN_WORDS.some((t) => w.includes(t))) return false;
    return true;
  });
}

export function fixedRuleMatch(parent, child, text) {
  const fr = (state.meta?.rules && state.meta.rules.fixed) || { keywords: [] };
  const body = [parent || '', child || '', text || ''].join(' ');
  return (fr.keywords || []).some((w) => w && body.includes(w));
}

export function defaultCategoryId(kind) {
  const cats = (state.meta?.categories || []).filter((c) => !c.archived);
  if (kind === 'income') {
    const inc = cats.find((c) => !c.parent_id && c.name === '收入');
    return inc ? inc.id : null;
  }
  const food = cats.find((c) => !c.parent_id && c.name === '食品餐饮');
  const lunch = food && cats.find((c) => c.parent_id === food.id && c.name === '午餐');
  return (lunch || food || {}).id || null;
}

/* ------------------------------------------------------------------ entry prefs */

const ENTRY_PREFS_KEY = 'hutuzhang.entryPrefs';

export function readEntryPrefs() {
  try {
    const v = JSON.parse(localStorage.getItem(ENTRY_PREFS_KEY) || '{}');
    return v && typeof v === 'object' ? v : {};
  } catch (_) {
    return {};
  }
}

export function saveEntryPrefs(prefs) {
  try {
    localStorage.setItem(ENTRY_PREFS_KEY, JSON.stringify(prefs));
  } catch (_) {}
}

export function preferredCategoryId(kind, pref) {
  const id = pref && pref.category_id;
  if (!id) return null;
  const c = state.catById.get(Number(id));
  if (!c || c.archived) return null;
  const parent = c.parent_id ? state.catById.get(c.parent_id) : c;
  const isIncome = !!parent && parent.name === '收入';
  return isIncome === (kind === 'income') ? c.id : null;
}

export function preferredAccountId(pref) {
  const id = pref && pref.account_id;
  if (!id) return null;
  const a = state.accById.get(Number(id));
  return a && !a.archived ? a.id : null;
}

export function rememberEntryPrefs(body) {
  const prefs = readEntryPrefs();
  prefs.last_kind = body.kind;
  prefs[body.kind] = {
    category_id: body.category_id,
    account_id: body.account_id,
    usage: body.usage,
  };
  saveEntryPrefs(prefs);
}

/* ------------------------------------------------------------------ global reload hook */

let _reloadAllFn = null;
let _reloadMetaFn = null;
let _renderCurrentFn = null;

export function registerAppHooks({ reloadAll, reloadMeta, renderCurrent }) {
  _reloadAllFn = reloadAll;
  _reloadMetaFn = reloadMeta;
  _renderCurrentFn = renderCurrent;
}

export const reloadAll = () => (_reloadAllFn ? _reloadAllFn() : Promise.resolve());
export const reloadMeta = () => (_reloadMetaFn ? _reloadMetaFn() : Promise.resolve());
export const renderCurrent = () => (_renderCurrentFn ? _renderCurrentFn() : undefined);
