/* 糊涂账 — Zero-Deformation Contextual Inspector:
 *   - mode: 'drawer' (default): non-pushing right overlay for vertical lists (Budget, Stats 收支占比)
 *   - mode: 'inline': in-card bottom expansion for wide horizontal charts (Assets 12m, Stats 31d, Meals)
 */

import {
  $,
  dayLabel,
  esc,
  hexA,
  money,
  signed,
  timeLabel,
  toast,
} from './utils.js';
import { get, patch } from './api.js';
import { reloadAll, state } from './store.js';
import { openEntryModal } from './modals.js';

let activeSpec = null;
let mountedHost = null;
let mountedMode = null;
let inspectorItems = [];
let inspectorTotal = 0;
let inspectorExpense = 0;
let inspectorIncome = 0;
let inspectorCursor = null;
let inspectorLoading = false;

let fetchCtrl = null;
let outsideCtrl = null;

export function hasOpenInspector() {
  return !!activeSpec;
}

export function getInspectorKey() {
  return activeSpec ? activeSpec.key : null;
}

function clearAllHighlights() {
  document.querySelectorAll('.is-inspecting').forEach((el) => el.classList.remove('is-inspecting'));
}

export function applyInspectorHighlight() {
  clearAllHighlights();
  if (activeSpec && typeof activeSpec.highlight === 'function') {
    activeSpec.highlight();
  }
}

function unmountCurrent() {
  if (mountedHost) {
    mountedHost.innerHTML = '';
    mountedHost.classList.remove('open');
    mountedHost = null;
  }
  const drawerRoot = $('#inspector-root');
  if (drawerRoot) drawerRoot.innerHTML = '';
  mountedMode = null;
}

function buildQueryParams(spec, cursor = null) {
  const q = spec.query || {};
  const p = new URLSearchParams();
  if (q.month) p.set('month', q.month);
  if (q.date_from) p.set('date_from', q.date_from);
  if (q.date_to) p.set('date_to', q.date_to);
  if (q.scope) p.set('scope', q.scope);
  if (q.kind) p.set('kind', q.kind);
  if (q.uncategorized) {
    p.set('uncategorized', '1');
  } else if (q.category_id) {
    p.set('category_id', String(q.category_id));
    if (q.exact_category) p.set('exact_category', '1');
  }
  p.set('limit', '100');
  if (cursor) {
    p.set('before_occurred_at', cursor.before_occurred_at);
    p.set('before_id', String(cursor.before_id));
    p.set('include_summary', 'false');
  }
  return p;
}

function resolveHost(spec) {
  if (spec.mode === 'inline' && typeof spec.host === 'function') {
    const el = spec.host();
    if (el) return { host: el, mode: 'inline' };
  }
  return { host: $('#inspector-root'), mode: 'drawer' };
}

function ensurePanelDom(spec, { skipOpenAnim = false } = {}) {
  const { host, mode } = resolveHost(spec);
  if (!host) return null;

  // If switching between drawer <-> inline or between two inline hosts, clear old host first
  if (mountedHost && mountedHost !== host) {
    mountedHost.innerHTML = '';
    mountedHost.classList.remove('open');
    mountedHost = null;
  }

  let panel = host.querySelector('.inspector-panel, .inspector-inline');
  const isFresh = !panel || mountedMode !== mode;
  if (isFresh) {
    const cls = mode === 'inline'
      ? ('inspector-inline' + (skipOpenAnim ? ' no-anim' : ''))
      : ('inspector-panel' + (skipOpenAnim ? ' no-anim' : ''));
    host.innerHTML = `
      <aside class="${cls}" role="complementary" aria-label="明细检查器">
        <div class="inspector-head" id="inspector-head"></div>
        <div class="inspector-body" id="inspector-body"></div>
        <div class="inspector-foot" id="inspector-foot"></div>
      </aside>`;
    panel = host.querySelector('.inspector-panel, .inspector-inline');
    bindPanelEvents(panel);
  }
  host.classList.add('open');
  mountedHost = host;
  mountedMode = mode;

  // Gently scroll inline panel into view only if it extends below the viewport bottom,
  // while keeping the parent chart card's top visible so the user never loses context.
  if (mode === 'inline' && !skipOpenAnim) {
    requestAnimationFrame(() => {
      const scroller = document.querySelector('.views');
      if (!scroller || !host.isConnected) return;
      const sRect = scroller.getBoundingClientRect();
      const hRect = host.getBoundingClientRect();
      const overflowBottom = hRect.bottom - (sRect.bottom - 18);
      if (overflowBottom > 4) {
        const card = host.closest('.card') || host;
        const maxSafeScroll = Math.max(0, card.getBoundingClientRect().top - (sRect.top + 12));
        const delta = Math.min(overflowBottom, maxSafeScroll);
        if (delta > 4) {
          scroller.scrollBy({ top: delta, behavior: 'smooth' });
        }
      }
    });
  }
  return panel;
}

function renderHeader() {
  const head = mountedHost ? mountedHost.querySelector('#inspector-head') : null;
  if (!head || !activeSpec) return;
  const spec = activeSpec;

  const isIncome = spec.query?.kind === 'income';
  const liveAmount = isIncome ? inspectorIncome : inspectorExpense;
  const showDual = !spec.query?.kind && !spec.budget && !spec.netChange && inspectorIncome > 0 && inspectorExpense > 0;

  let kpiHtml = '';
  if (spec.budget) {
    const cap = spec.budget.budgetCents || 0;
    const spent = inspectorLoading && inspectorTotal === 0 && spec.budget.spentCents != null
      ? spec.budget.spentCents
      : inspectorExpense;
    const pct = cap > 0 ? spent / cap : 0;
    const over = cap > 0 && spent > cap;
    const barColor = over ? 'var(--danger)' : pct > 0.8 ? 'var(--work)' : (spec.budget.color || 'var(--accent)');
    const rightMeta = cap > 0
      ? (over
        ? `<span class="neg">超支 ${money(spent - cap)}</span>`
        : `剩余 ${money(cap - spent)}`)
      : '未设限额';
    kpiHtml = `
      <div class="inspector-kpi">
        <div class="inspector-kpi-val${over ? ' neg' : ''}">${money(spent)}</div>
        <div class="inspector-kpi-meta">预算 ${money(cap)} · ${rightMeta}</div>
      </div>
      <div class="progress" style="height:6px;margin:8px 0 2px">
        <i style="transform:scaleX(${Math.min(pct, 1)});background:${barColor}"></i>
      </div>`;
  } else if (spec.netChange) {
    const useInitial = inspectorLoading && inspectorTotal === 0 && spec.netChange.changeCents != null;
    const inc = useInitial ? (spec.netChange.incomeCents || 0) : inspectorIncome;
    const exp = useInitial ? (spec.netChange.expenseCents || 0) : inspectorExpense;
    const diff = inc - exp;
    const diffCls = diff >= 0 ? ' income' : ' neg';
    const diffText = (diff >= 0 ? '+' : '−') + money(Math.abs(diff));
    kpiHtml = `
      <div class="inspector-kpi">
        <div class="inspector-kpi-val${diffCls}">${diffText}</div>
        <div class="inspector-kpi-meta">收入 ${money(inc)} · 支出 ${money(exp)}</div>
      </div>`;
  } else {
    const amtText = showDual
      ? `支出 ${money(inspectorExpense)} · 收入 ${money(inspectorIncome)}`
      : (isIncome ? `+${money(inspectorIncome)}` : money(liveAmount));
    const shareText = spec.statsShare && spec.statsShare.share > 0
      ? `占 ${Math.round(spec.statsShare.share * 100)}%`
      : '';
    kpiHtml = `
      <div class="inspector-kpi">
        <div class="inspector-kpi-val${isIncome ? ' income' : ''}">${amtText}</div>
        <div class="inspector-kpi-meta">${[spec.periodLabel, shareText].filter(Boolean).join(' · ')}</div>
      </div>`;
  }

  const nav = spec.nav;
  const navBtnsHtml = nav ? `
    <div class="inspector-nav-btns">
      <button type="button" class="icon-btn" data-inspector-prev ${nav.hasPrev ? '' : 'disabled'} title="${esc(nav.prevTitle || '上一项')}">‹</button>
      <button type="button" class="icon-btn" data-inspector-next ${nav.hasNext ? '' : 'disabled'} title="${esc(nav.nextTitle || '下一项')}">›</button>
    </div>` : '';

  if (mountedMode === 'inline') {
    // Compact single-header layout for in-card bottom expansion
    head.innerHTML = `
      <div class="inspector-inline-bar">
        <div class="inspector-title-wrap">
          ${spec.icon ? `<span class="inspector-icon" style="background:${hexA(spec.color || '#64748B', .14)}">${spec.icon}</span>` : ''}
          <h3 title="${esc(spec.title)}">${esc(spec.title)}</h3>
          ${spec.badge ? `<span class="inspector-badge">${esc(spec.badge)}</span>` : ''}
          <span class="inspector-inline-count">共 ${inspectorTotal} 笔</span>
        </div>
        <div class="inspector-inline-right">
          ${kpiHtml}
          ${spec.ledgerTarget ? '<button type="button" class="btn sm ghost" data-open-ledger>在流水页中打开 ↗</button>' : ''}
          <div class="inspector-head-controls">
            ${navBtnsHtml}
            <button type="button" class="icon-btn" data-inspector-close title="收起 (Esc)">✕</button>
          </div>
        </div>
      </div>`;
  } else {
    head.innerHTML = `
      <div class="inspector-head-top">
        <div class="inspector-title-wrap">
          ${spec.icon ? `<span class="inspector-icon" style="background:${hexA(spec.color || '#64748B', .14)}">${spec.icon}</span>` : ''}
          <h3 title="${esc(spec.title)}">${esc(spec.title)}</h3>
          ${spec.badge ? `<span class="inspector-badge">${esc(spec.badge)}</span>` : ''}
        </div>
        <div class="inspector-head-controls">
          ${navBtnsHtml}
          <button type="button" class="icon-btn" data-inspector-close title="关闭 (Esc)">✕</button>
        </div>
      </div>
      ${kpiHtml}
      <div class="inspector-subbar">
        <span>${spec.budget && spec.periodLabel ? esc(spec.periodLabel) + ' · ' : ''}共 ${inspectorTotal} 笔</span>
        ${spec.ledgerTarget ? '<button type="button" class="btn sm ghost" data-open-ledger>在流水页中打开 ↗</button>' : ''}
      </div>`;
  }
}

function renderEntryRow(e) {
  const amtCls = e.kind === 'income' ? 'income' : e.usage === 'work' ? 'work' : '';
  let chips = '';
  if (e.source === 'reconcile') {
    chips = '<span class="chip muted">糊涂账</span>';
  } else if (e.kind !== 'income') {
    if (e.usage === 'work') chips += '<span class="chip work">报销</span>';
    else {
      if (e.exclude_daily) chips += '<span class="chip muted">不计日常</span>';
      if (e.exclude_budget) chips += '<span class="chip nobudget">不计预算</span>';
    }
  }
  const canQuickToggle = e.kind === 'expense' && e.source !== 'reconcile';
  const showBudgetBtn = canQuickToggle && e.usage === 'personal';

  return `
    <div class="insp-entry" data-id="${e.id}">
      <div class="insp-entry-main">
        <div class="insp-entry-l1">
          <span class="insp-cat">${esc(e.category_label)}</span>
          ${chips}
        </div>
        <div class="insp-entry-l2">
          ${e.note ? `<span class="insp-note">${esc(e.note)}</span>` : ''}
          <span class="insp-acct">${esc(e.account_name || '未指定')} · ${timeLabel(e.occurred_at)}</span>
        </div>
      </div>
      <div class="insp-entry-right">
        <div class="insp-amt ${amtCls}">${signed(e.amount_cents, e.kind)}</div>
        ${canQuickToggle ? `<div class="insp-ops">
          <button type="button" class="insp-op-btn${e.usage === 'work' ? ' active-work' : ''}" data-act="toggle-usage" title="${e.usage === 'work' ? '改回日常消费' : '标为报销'}">${e.usage === 'work' ? '改日常' : '标报销'}</button>
          ${showBudgetBtn ? `<button type="button" class="insp-op-btn${e.exclude_budget ? ' active-nb' : ''}" data-act="toggle-budget" title="${e.exclude_budget ? '恢复计入预算' : '不计入预算'}">${e.exclude_budget ? '计预算' : '不计预算'}</button>` : ''}
        </div>` : ''}
      </div>
    </div>`;
}

function renderBody(animateSwap = false) {
  const body = mountedHost ? mountedHost.querySelector('#inspector-body') : null;
  const foot = mountedHost ? mountedHost.querySelector('#inspector-foot') : null;
  if (!body || !activeSpec) return;

  if (inspectorLoading && !inspectorItems.length) {
    body.innerHTML = '<div class="insp-skeleton"><div class="skel-line"></div><div class="skel-line"></div></div>';
  } else if (!inspectorItems.length) {
    body.innerHTML = '<div class="empty" style="padding:28px 18px"><strong>当前口径下没有账目</strong>该项下的消费可能已被移出此口径或删除。</div>';
  } else {
    const groups = new Map();
    for (const item of inspectorItems) {
      let g = groups.get(item.date);
      if (!g) {
        g = { list: [], spend: 0, inc: 0 };
        groups.set(item.date, g);
      }
      g.list.push(item);
      if (item.kind === 'expense') g.spend += item.amount_cents;
      else g.inc += item.amount_cents;
    }

    let html = '';
    for (const [day, g] of groups) {
      const sumText = (g.spend ? '支出 ' + money(g.spend) : '')
        + (g.spend && g.inc ? ' · ' : '')
        + (g.inc ? '收入 ' + money(g.inc) : '');
      html += `<div class="insp-day"><span>${dayLabel(day)}</span><em>${sumText}</em></div>`;
      html += g.list.map(renderEntryRow).join('');
    }
    if (inspectorCursor && inspectorItems.length < inspectorTotal) {
      html += `<div class="insp-more"><button type="button" class="btn sm ghost" data-insp-more>加载更多（还有 ${inspectorTotal - inspectorItems.length} 笔）</button></div>`;
    }
    body.innerHTML = html;
  }

  if (foot) {
    foot.innerHTML = '<span>点其他项切换 · 再点当前项或空白收起</span><span>Esc 关闭</span>';
  }

  if (animateSwap) {
    body.classList.remove('insp-swap');
    void body.offsetWidth;
    body.classList.add('insp-swap');
  }
}

function openTargetInLedger() {
  if (!activeSpec || !activeSpec.ledgerTarget) return;
  const t = activeSpec.ledgerTarget;
  state.filters = {
    usage: t.usage || '',
    status: '',
    category_id: t.categoryId ? String(t.categoryId) : '',
    account_id: '',
    q: '',
    exactCategory: !!t.exactCategory,
  };
  state.ledgerDate = t.date || '';
  state.ledgerRange = t.year
    ? { from: t.year + '-01-01', to: t.year + '-12-31', label: t.year + '年' }
    : null;
  state.ledgerContinuous = false;
  if (t.month) {
    state.month = t.month;
    state.monthBeforeSearch = t.month;
  } else if (t.year) {
    state.month = 'all';
  }
  state.ledger.offset = 0;
  const gs = $('#global-search');
  if (gs) gs.value = '';
  closeInspector();
  location.hash = '#/ledger';
}

function bindPanelEvents(panel) {
  panel.addEventListener('click', async (ev) => {
    if (ev.target.closest('[data-inspector-close]')) {
      closeInspector();
      return;
    }
    if (ev.target.closest('[data-inspector-prev]')) {
      if (activeSpec?.nav?.hasPrev && typeof activeSpec.nav.onPrev === 'function') {
        activeSpec.nav.onPrev();
      }
      return;
    }
    if (ev.target.closest('[data-inspector-next]')) {
      if (activeSpec?.nav?.hasNext && typeof activeSpec.nav.onNext === 'function') {
        activeSpec.nav.onNext();
      }
      return;
    }
    if (ev.target.closest('[data-open-ledger]')) {
      openTargetInLedger();
      return;
    }
    if (ev.target.closest('[data-insp-more]')) {
      loadInspectorEntries(false);
      return;
    }
    const row = ev.target.closest('.insp-entry');
    if (!row) return;
    const id = Number(row.dataset.id);
    const item = inspectorItems.find((x) => x.id === id);
    if (!item) return;

    const actBtn = ev.target.closest('[data-act]');
    if (actBtn) {
      ev.stopPropagation();
      const act = actBtn.dataset.act;
      actBtn.disabled = true;
      try {
        if (act === 'toggle-usage') {
          const next = item.usage === 'work' ? 'personal' : 'work';
          await patch('/entries/' + item.id, { usage: next });
          toast(next === 'work' ? '已标为报销' : '已改回日常消费');
          await reloadAll();
        } else if (act === 'toggle-budget') {
          const next = !item.exclude_budget;
          await patch('/entries/' + item.id, { exclude_budget: next });
          toast(next ? '已设为不计预算' : '已恢复计入预算');
          await reloadAll();
        }
      } catch (e) {
        actBtn.disabled = false;
        toast('更新失败：' + e.message);
      }
      return;
    }

    // Open centered edit modal ON TOP without closing the inspector
    openEntryModal(item, { drawer: false });
  });
}

function ensureOutsideClickGuard() {
  if (outsideCtrl) return;
  outsideCtrl = new AbortController();
  document.addEventListener('mousedown', (ev) => {
    if (!activeSpec) return;
    const t = ev.target;
    if (!t || !t.closest) return;
    if (t.closest('#inspector-root, .inspector-inline-host, #modal-root, #drawer-root, #dialog-root, #cmdk-root, .select-menu, .toast, .cal, .month-pop')) {
      return;
    }
    if (t.closest('[data-budget], [data-cat-id], [data-meal-cat], [data-drill-date], [data-drill-month], #asset-trend [data-month]')) {
      return;
    }
    closeInspector();
  }, { signal: outsideCtrl.signal });
}

async function loadInspectorEntries(reset, animateSwap = false) {
  if (!activeSpec) return;
  if (!reset && (inspectorLoading || !inspectorCursor)) return;
  if (reset && fetchCtrl) fetchCtrl.abort();

  const ctrl = new AbortController();
  fetchCtrl = ctrl;
  inspectorLoading = true;

  if (reset) {
    inspectorItems = [];
    inspectorCursor = null;
    if (activeSpec.budget) {
      inspectorExpense = activeSpec.budget.spentCents ?? 0;
    } else if (activeSpec.netChange) {
      inspectorExpense = activeSpec.netChange.expenseCents ?? 0;
      inspectorIncome = activeSpec.netChange.incomeCents ?? 0;
    }
    renderHeader();
    renderBody(false);
  }

  try {
    const p = buildQueryParams(activeSpec, reset ? null : inspectorCursor);
    const d = await get('/entries?' + p.toString(), { signal: ctrl.signal });
    if (ctrl.signal.aborted || !activeSpec) return;

    inspectorItems = reset ? d.items : inspectorItems.concat(d.items);
    inspectorCursor = d.next_cursor || null;
    if (reset || d.total >= 0) {
      inspectorTotal = d.total;
      inspectorExpense = d.expense_cents;
      inspectorIncome = d.income_cents;
    }
    if (activeSpec.budget) {
      activeSpec.budget.spentCents = inspectorExpense;
      if (typeof activeSpec.syncBudget === 'function') {
        activeSpec.syncBudget(activeSpec.budget);
      }
    }
    if (activeSpec.statsShare && typeof activeSpec.syncStatsShare === 'function') {
      activeSpec.syncStatsShare(activeSpec.statsShare);
    }
    inspectorLoading = false;
    renderHeader();
    renderBody(animateSwap);
  } catch (e) {
    if (e.name === 'AbortError' || !activeSpec) return;
    inspectorLoading = false;
    const body = mountedHost ? mountedHost.querySelector('#inspector-body') : null;
    if (body) body.innerHTML = `<div class="empty">${esc(e.message)}</div>`;
  }
}

export function openEntriesInspector(spec) {
  if (activeSpec && activeSpec.key === spec.key) {
    closeInspector();
    return;
  }
  const wasOpen = !!activeSpec;
  const isSwap = wasOpen && activeSpec.key !== spec.key;
  activeSpec = spec;
  inspectorTotal = 0;
  inspectorExpense = spec.budget
    ? (spec.budget.spentCents || 0)
    : (spec.netChange ? (spec.netChange.expenseCents || 0) : 0);
  inspectorIncome = spec.netChange ? (spec.netChange.incomeCents || 0) : 0;

  ensurePanelDom(spec);
  ensureOutsideClickGuard();
  applyInspectorHighlight();
  loadInspectorEntries(true, isSwap);
}

export async function refreshInspector() {
  if (!activeSpec) return;
  // Re-attach cleanly if view re-rendered its inline host container
  ensurePanelDom(activeSpec, { skipOpenAnim: true });
  applyInspectorHighlight();
  await loadInspectorEntries(true, false);
}

export function closeInspector() {
  if (!activeSpec) return false;
  activeSpec = null;
  inspectorItems = [];
  inspectorTotal = 0;
  inspectorExpense = 0;
  inspectorIncome = 0;
  inspectorCursor = null;
  inspectorLoading = false;
  if (fetchCtrl) {
    fetchCtrl.abort();
    fetchCtrl = null;
  }
  if (outsideCtrl) {
    outsideCtrl.abort();
    outsideCtrl = null;
  }
  clearAllHighlights();
  unmountCurrent();
  return true;
}
