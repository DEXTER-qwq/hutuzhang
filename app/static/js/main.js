/* 糊涂账 — App entry: single-RTT /api/bootstrap, sliding nav pill, ⌘K palette, desktop shortcuts */

import { $, $$, currentMonth, esc, shiftMonthKey } from './utils.js';
import { cachedGet, get, prefetch, setCache, syncDataVersion } from './api.js';
import { refreshMonthLabel, registerAppHooks, setMeta, state } from './store.js';
import {
  closeDialog,
  closeDrawer,
  closeModal,
  closeSelectMenu,
  hasActiveSelectMenu,
  setupChartTips,
} from './ui.js';
import { openEntryModal, undoLastDelete } from './modals.js';
import { closeInspector, refreshInspector } from './entries-drawer.js';
import { closeCommandPalette, hasOpenPalette, openCommandPalette } from './command-palette.js';
import { renderOverview } from './views/overview.js';
import { renderStats } from './views/stats.js';
import { loadLedger, renderLedger } from './views/ledger.js';
import { renderAssets } from './views/assets.js';
import { renderBudget } from './views/budget.js';
import { renderImport } from './views/import.js';
import { renderSettings } from './views/settings.js';

const ALLOWED_VIEWS = ['overview', 'stats', 'ledger', 'assets', 'budget', 'import', 'settings'];

function renderCurrent() {
  if (state.view === 'overview') return renderOverview();
  if (state.view === 'stats') return renderStats();
  if (state.view === 'ledger') return renderLedger();
  if (state.view === 'assets') return renderAssets();
  if (state.view === 'budget') return renderBudget();
  if (state.view === 'import') return renderImport();
  return renderSettings();
}

async function reloadMeta() {
  const m = await cachedGet('/meta', { force: true });
  setMeta(m);
}

async function reloadAll() {
  const scroller = $('.views');
  const prevScrollTop = scroller ? scroller.scrollTop : 0;
  if (state.view === 'ledger') {
    await Promise.all([reloadMeta(), loadLedger(true)]);
  } else if (state.view === 'stats') {
    await Promise.all([reloadMeta(), renderStats({ keepScroll: true })]);
    await refreshInspector();
  } else {
    await Promise.all([reloadMeta(), renderCurrent()]);
    if (scroller && (state.view === 'budget' || state.view === 'assets')) scroller.scrollTop = prevScrollTop;
    await refreshInspector();
  }
}

registerAppHooks({ reloadAll, reloadMeta, renderCurrent });

function syncNavPill(instant = false) {
  const pill = $('#nav-pill');
  const active = $('.nav a.active');
  if (!pill || !active) return;
  if (instant) pill.style.transition = 'none';
  pill.style.transform = `translate3d(0, ${active.offsetTop}px, 0)`;
  pill.style.height = active.offsetHeight + 'px';
  pill.style.opacity = '1';
  if (instant) {
    pill.getBoundingClientRect();
    pill.style.transition = '';
  }
}

let _hasRoutedOnce = false;

function route() {
  closeSelectMenu();
  closeDrawer();
  closeInspector();
  const raw = location.hash.replace('#/', '') || 'overview';
  const [path, qs] = raw.split('?');
  const view = path.split('/')[0] || 'overview';
  state.routeParams = new URLSearchParams(qs || '');
  const v = ALLOWED_VIEWS.includes(view) ? view : 'overview';
  state.view = v;
  document.body.className = 'view-' + v;
  $$('.nav a').forEach((a) => a.classList.toggle('active', a.dataset.view === v));
  $$('.view').forEach((s) => s.classList.toggle('active', s.id === 'view-' + v));
  $('#month-nav').style.visibility = (v === 'overview' || v === 'ledger' || v === 'budget') ? 'visible' : 'hidden';
  $('#btn-add').style.display = (v === 'settings') ? 'none' : '';
  syncNavPill(!_hasRoutedOnce);
  _hasRoutedOnce = true;
  const scroller = $('.views');
  if (scroller) scroller.scrollTop = 0;
  renderCurrent();
}

function shiftMonth(dir) {
  closeInspector();
  if (state.view === 'stats') {
    const st = state.stats;
    if (!st.key) st.key = st.period === 'year' ? currentMonth().slice(0, 4) : currentMonth();
    st.key = st.period === 'year' ? String(Number(st.key) + dir) : shiftMonthKey(st.key, dir);
    renderCurrent();
    return;
  }
  if (state.month === 'all') return;
  state.month = shiftMonthKey(state.month, dir);
  state.monthBeforeSearch = state.month;
  state.ledgerDate = '';
  state.ledgerRange = null;
  state.filters.q = '';
  $('#global-search').value = '';
  refreshMonthLabel();
  renderCurrent();
}

function openMonthPicker() {
  const nav = $('#month-nav');
  const existing = nav.querySelector('.month-pop');
  if (existing) { existing.remove(); return; }

  let year = state.month === 'all'
    ? Number(currentMonth().slice(0, 4))
    : Number(state.month.slice(0, 4));

  const pop = document.createElement('div');
  pop.className = 'month-pop';
  nav.appendChild(pop);

  const ctrl = new AbortController();
  const closePop = () => {
    ctrl.abort();
    pop.remove();
  };

  const choose = (month) => {
    closeInspector();
    state.month = month;
    state.monthBeforeSearch = month;
    state.ledgerDate = '';
    state.ledgerRange = null;
    state.filters.q = '';
    $('#global-search').value = '';
    refreshMonthLabel();
    renderCurrent();
    closePop();
  };

  const paint = () => {
    const current = state.month === 'all' ? '' : state.month;
    let grid = '';
    for (let m = 1; m <= 12; m++) {
      const key = year + '-' + String(m).padStart(2, '0');
      grid += `<button type="button" data-month="${key}" class="${current === key ? 'sel' : ''}">${m}月</button>`;
    }
    pop.innerHTML = `
      <div class="month-pop-head">
        <button type="button" data-year="-1">‹</button>
        <span>${year}年</span>
        <button type="button" data-year="1">›</button>
      </div>
      <div class="month-grid">${grid}</div>
      <button type="button" class="month-all ${state.month === 'all' ? 'sel' : ''}" data-all>全部时间</button>`;
    pop.querySelectorAll('[data-year]').forEach((b) => {
      b.onclick = () => { year += Number(b.dataset.year); paint(); };
    });
    pop.querySelectorAll('[data-month]').forEach((b) => {
      b.onclick = () => choose(b.dataset.month);
    });
    pop.querySelector('[data-all]').onclick = () => choose('all');
  };

  paint();
  setTimeout(() => {
    document.addEventListener('mousedown', (e) => {
      if (!pop.contains(e.target) && e.target !== $('#month-label')) closePop();
    }, { signal: ctrl.signal });
  }, 0);
}

function isTypingTarget(el) {
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}

function bindChrome() {
  $('#month-prev').onclick = () => shiftMonth(-1);
  $('#month-next').onclick = () => shiftMonth(1);
  $('#month-label').onclick = () => openMonthPicker();
  $('#btn-add').onclick = () => openEntryModal();
  const cmdkBtn = $('#btn-cmdk');
  if (cmdkBtn) cmdkBtn.onclick = () => openCommandPalette();

  // Native macOS unified titlebar drag support via pywebview bridge (bypasses laggy JS move loop)
  if (document.documentElement.classList.contains('is-desktop')) {
    document.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      if (!e.target.closest('.app-drag-region')) return;
      if (e.target.closest('button, input, a, select, textarea, .month-nav, .search-wrap')) return;
      if (window.pywebview && window.pywebview.api && window.pywebview.api.start_drag) {
        window.pywebview.api.start_drag();
      }
    });
  }

  let searchTimer = null;
  $('#global-search').addEventListener('input', (e) => {
    const q = e.target.value.trim();
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.ledgerDate = '';
      state.ledgerRange = null;
      if (q && state.month !== 'all') { state.monthBeforeSearch = state.month; state.month = 'all'; }
      if (!q && state.month === 'all' && state.monthBeforeSearch) state.month = state.monthBeforeSearch;
      state.filters.q = q;
      refreshMonthLabel();
      if (state.view !== 'ledger') location.hash = '#/ledger';
      else loadLedger(true);
    }, 220);
  });

  document.addEventListener('keydown', (e) => {
    const mod = e.metaKey || e.ctrlKey;
    const key = e.key.toLowerCase();

    if (mod && key === 'k') {
      e.preventDefault();
      openCommandPalette();
      return;
    }
    if (mod && key === 'n') {
      e.preventDefault();
      closeCommandPalette();
      openEntryModal();
      return;
    }
    if (mod && key === 'z' && !e.shiftKey && !isTypingTarget(e.target)) {
      e.preventDefault();
      undoLastDelete();
      return;
    }
    if (mod && !e.shiftKey && !e.altKey && key >= '1' && key <= '7') {
      e.preventDefault();
      const targetView = ALLOWED_VIEWS[Number(key) - 1];
      if (targetView) location.hash = '#/' + targetView;
      return;
    }
    if (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      if (state.view === 'overview' || state.view === 'ledger' || state.view === 'budget' || state.view === 'stats') {
        e.preventDefault();
        shiftMonth(e.key === 'ArrowLeft' ? -1 : 1);
      }
      return;
    }
    if (!mod && !e.altKey && !isTypingTarget(e.target)) {
      if (e.key === '[') { shiftMonth(-1); return; }
      if (e.key === ']') { shiftMonth(1); return; }
      if (e.key === '/') {
        const gs = $('#global-search');
        if (gs && gs.offsetParent) {
          e.preventDefault();
          gs.focus();
          gs.select();
        }
        return;
      }
    }
    if (e.key === 'Escape') {
      if (hasActiveSelectMenu()) { closeSelectMenu(); return; }
      if (hasOpenPalette()) { closeCommandPalette(); return; }
      if (closeDialog(null)) return;
      if (closeModal(null)) return;
      if (closeDrawer(null)) return;
      closeInspector();
    }
  });
}

async function boot() {
  try {
    const bootData = await get('/bootstrap');
    if (bootData.data_version) syncDataVersion(bootData.data_version);
    setMeta(bootData.meta);
    state.month = bootData.month || currentMonth();
    state.monthBeforeSearch = state.month;

    const encMonth = encodeURIComponent(state.month);
    setCache('/meta', bootData.meta, bootData.data_version);
    setCache('/overview?month=' + encMonth, bootData.overview, bootData.data_version);
    setCache('/budget?month=' + encMonth, bootData.budget, bootData.data_version);
  } catch (e) {
    document.body.innerHTML = '<div style="padding:40px">无法连接本地服务：' + esc(e.message) + '</div>';
    return;
  }

  bindChrome();
  setupChartTips();
  route();
  window.addEventListener('hashchange', route);

  prefetch('/networth');
  prefetch('/stats?period=month&key=' + encodeURIComponent(state.month) + '&scope=all');
}

boot();
