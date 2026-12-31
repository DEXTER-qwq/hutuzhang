/* 糊涂账 — shared utilities (zero-allocation cached formatters) */

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const MONEY_FMT = new Intl.NumberFormat('zh-CN', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const ESC_MAP = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC_MAP[c]);

export const fmt = (cents) => {
  const v = (cents || 0) / 100;
  return (v < 0 ? '-' : '') + MONEY_FMT.format(Math.abs(v));
};

export const money = (cents) => (cents < 0 ? '-¥' : '¥') + fmt(Math.abs(cents));
export const signed = (cents, kind) => (kind === 'income' ? '+' : '') + '¥' + fmt(cents);

/** Split integer and fractional digits for scannable editorial finance typography. */
export function fmtSplit(cents) {
  const s = fmt(cents);
  const dot = s.lastIndexOf('.');
  if (dot < 0) return s;
  return `${s.slice(0, dot)}<span class="dec">${s.slice(dot)}</span>`;
}

export function moneySplit(cents) {
  const neg = cents < 0;
  return `${neg ? '<span class="cur">−¥</span>' : '<span class="cur">¥</span>'}${fmtSplit(Math.abs(cents))}`;
}

export function signedSplit(cents, kind) {
  const prefix = kind === 'income' ? '+¥' : '¥';
  return `<span class="cur">${prefix}</span>${fmtSplit(cents)}`;
}

export const todayISO = () => {
  const d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' +
    String(d.getDate()).padStart(2, '0');
};

export const currentMonth = () => todayISO().slice(0, 7);

export const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

let _dayCacheKey = '';
let _dayCacheTodayMs = 0;
const _dayLabelCache = new Map();

export function dayLabel(iso) {
  const dayStr = String(iso || '').slice(0, 10);
  const todayKey = todayISO();
  if (_dayCacheKey !== todayKey) {
    _dayCacheKey = todayKey;
    const now = new Date();
    _dayCacheTodayMs = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    _dayLabelCache.clear();
  }
  const hit = _dayLabelCache.get(dayStr);
  if (hit !== undefined) return hit;

  const y = Number(dayStr.slice(0, 4));
  const m = Number(dayStr.slice(5, 7));
  const d = Number(dayStr.slice(8, 10));
  const dt = new Date(y, m - 1, d);
  const diff = Math.round((_dayCacheTodayMs - dt.getTime()) / 86400000);
  const base = m + '月' + d + '日 ' + WEEK[dt.getDay()];
  const label = diff === 0 ? '今天 · ' + base : diff === 1 ? '昨天 · ' + base : base;
  if (_dayLabelCache.size < 400) _dayLabelCache.set(dayStr, label);
  return label;
}

export const monthLabel = (m) => {
  if (!m || m === 'all') return '全部时间';
  return m.slice(0, 4) + '年' + Number(m.slice(5, 7)) + '月';
};

export const timeLabel = (iso) => (iso || '').slice(11, 16);

export function shiftMonthKey(key, delta) {
  const [y, m] = key.split('-').map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
}

export function monthEndDate(month) {
  const [y, m] = month.split('-').map(Number);
  return `${month}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`;
}

export function normalizeTime(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const m = s.match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h > 23 || mi > 59) return null;
  return String(h).padStart(2, '0') + ':' + m[2];
}

const _hexCache = new Map();
export function hexA(hex, a) {
  if (!hex || hex[0] !== '#') return 'transparent';
  const k = hex + ':' + a;
  let v = _hexCache.get(k);
  if (v !== undefined) return v;
  const n = parseInt(hex.slice(1), 16);
  v = `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
  _hexCache.set(k, v);
  return v;
}

/** Safe recursive-descent arithmetic evaluator for amount inputs (supports + - * / × ÷ ()). */
export function evalAmountExpr(raw) {
  const cleaned = String(raw || '')
    .replace(/[¥￥,\s]/g, '')
    .replace(/×/g, '*')
    .replace(/÷/g, '/')
    .replace(/（/g, '(')
    .replace(/）/g, ')');
  if (!cleaned) return null;
  if (!/^[0-9.+\-*/()]+$/.test(cleaned)) return null;
  const isExpr = /[+\-*/()]/.test(cleaned);
  let pos = 0;

  function parseExpr() {
    let val = parseTerm();
    if (val === null) return null;
    while (pos < cleaned.length && (cleaned[pos] === '+' || cleaned[pos] === '-')) {
      const op = cleaned[pos++];
      const rhs = parseTerm();
      if (rhs === null) return null;
      val = op === '+' ? val + rhs : val - rhs;
    }
    return val;
  }

  function parseTerm() {
    let val = parseFactor();
    if (val === null) return null;
    while (pos < cleaned.length && (cleaned[pos] === '*' || cleaned[pos] === '/')) {
      const op = cleaned[pos++];
      const rhs = parseFactor();
      if (rhs === null) return null;
      if (op === '/' && Math.abs(rhs) < 1e-12) return null;
      val = op === '*' ? val * rhs : val / rhs;
    }
    return val;
  }

  function parseFactor() {
    if (cleaned[pos] === '+') { pos++; return parseFactor(); }
    if (cleaned[pos] === '-') {
      pos++;
      const v = parseFactor();
      return v === null ? null : -v;
    }
    if (cleaned[pos] === '(') {
      pos++;
      const v = parseExpr();
      if (v === null || cleaned[pos] !== ')') return null;
      pos++;
      return v;
    }
    const start = pos;
    let dots = 0;
    while (pos < cleaned.length && ((cleaned[pos] >= '0' && cleaned[pos] <= '9') || cleaned[pos] === '.')) {
      if (cleaned[pos] === '.') dots++;
      pos++;
    }
    if (pos === start || dots > 1) return null;
    const n = Number(cleaned.slice(start, pos));
    return Number.isFinite(n) ? n : null;
  }

  const val = parseExpr();
  if (val === null || pos !== cleaned.length || !Number.isFinite(val)) return null;
  return { value: Math.round(val * 100) / 100, isExpr };
}

export const STATUS = { personal: '日常', work: '报销', income: '收入' };

let _toastTimer = null;
export function toast(msg, opts = {}) {
  const el = $('#toast');
  if (!el) return;
  clearTimeout(_toastTimer);
  el.innerHTML = '';
  const text = document.createElement('span');
  text.textContent = msg;
  el.appendChild(text);
  if (opts.actionLabel && typeof opts.onAction === 'function') {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-act';
    btn.textContent = opts.actionLabel;
    btn.onclick = () => {
      clearTimeout(_toastTimer);
      el.classList.remove('show');
      opts.onAction();
    };
    el.appendChild(btn);
  }
  el.classList.add('show');
  const duration = opts.duration || (opts.actionLabel ? 5200 : 2200);
  _toastTimer = setTimeout(() => el.classList.remove('show'), duration);
}

export const scheduleIdle = (fn) => {
  if (typeof requestIdleCallback === 'function') {
    return requestIdleCallback(fn, { timeout: 600 });
  }
  return setTimeout(fn, 60);
};
