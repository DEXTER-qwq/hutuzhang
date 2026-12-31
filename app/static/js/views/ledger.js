/* 糊涂账 — Ledger view (Grouped Virtual Scroll + Keyset pagination + O(visible) selection) */

import {
  $,
  $$,
  dayLabel,
  esc,
  hexA,
  money,
  monthEndDate,
  monthLabel,
  signed,
  timeLabel,
  toast,
} from '../utils.js';
import { get, patch, post } from '../api.js';
import { beginViewTask, refreshMonthLabel, reloadAll, state } from '../store.js';
import { attachDatePicker, enhanceAllSelects, uiConfirm } from '../ui.js';
import { GroupedVirtualList } from '../virtual-list.js';
import { openDeleteRangeModal, openEntryModal } from '../modals.js';

const ROW_H_MONTH = 38;
const ROW_H_DAY = 34;
const ROW_H_ENTRY = 56;

let activeVList = null;
let ledgerLoadTask = null;

function buildVirtualRows(items) {
  const groups = new Map();
  for (let i = 0; i < items.length; i++) {
    const e = items[i];
    const d = e.date;
    let g = groups.get(d);
    if (!g) {
      g = { list: [], spend: 0, inc: 0 };
      groups.set(d, g);
    }
    g.list.push(e);
    if (e.kind === 'expense') g.spend += e.amount_cents;
    else g.inc += e.amount_cents;
  }

  const rows = [];
  let lastMonth = '';
  let isFirstGroup = true;
  for (const [day, g] of groups) {
    const month = day.slice(0, 7);
    if (state.ledgerContinuous && month !== lastMonth) {
      lastMonth = month;
      rows.push({ type: 'month', month, h: ROW_H_MONTH });
    }
    rows.push({ type: 'day', day, spend: g.spend, inc: g.inc, first: isFirstGroup, h: ROW_H_DAY });
    isFirstGroup = false;
    for (let i = 0; i < g.list.length; i++) {
      rows.push({ type: 'entry', entry: g.list[i], h: ROW_H_ENTRY });
    }
  }
  return rows;
}

function renderVirtualRow(row) {
  if (row.type === 'month') {
    return `<div class="month-sep vrow-month">${row.month.slice(0, 4)}年${Number(row.month.slice(5))}月</div>`;
  }
  if (row.type === 'day') {
    const sumText = (row.spend ? '支出 ' + money(row.spend) : '')
      + (row.spend && row.inc ? ' · ' : '')
      + (row.inc ? '收入 ' + money(row.inc) : '');
    return `<div class="day-head vrow-day${row.first ? ' first' : ''}"><strong>${dayLabel(row.day)}</strong><span class="sums">${sumText}</span></div>`;
  }
  const e = row.entry;
  const checked = state.selection.has(e.id);
  const amtCls = e.kind === 'income' ? 'income' : e.usage === 'work' ? 'work' : '';
  let chip = '';
  if (e.source === 'reconcile') chip = '<span class="chip muted">糊涂账</span>';
  else if (e.kind !== 'income') {
    if (e.usage === 'work') chip = '<span class="chip work">报销</span>';
    else {
      if (e.exclude_daily) chip += '<span class="chip muted">不计日常</span>';
      if (e.exclude_budget) chip += '<span class="chip nobudget">不计预算</span>';
    }
  }
  const toggleBtn = e.kind === 'expense' && e.source !== 'reconcile'
    ? `<button class="row-usage-btn ${e.usage === 'work' ? 'is-work' : ''}" data-act="toggle-usage" title="${e.usage === 'work' ? '改回日常消费' : '一键标为报销'}">${e.usage === 'work' ? '改日常' : '标报销'}</button>`
    : '';
  return `
    <div class="entry vrow-entry${checked ? ' checked' : ''}" data-id="${e.id}">
      <button class="check" data-act="select" title="选择"></button>
      <div class="icon" style="background:${hexA(e.category_color, .13)}">${e.category_icon}</div>
      <div class="body">
        <div class="l1"><span class="cat">${esc(e.category_label)}</span>${chip}</div>
        <div class="note">${esc(e.note || '')}${e.exclude_stats ? ' · 不计入收支' : ''}</div>
      </div>
      <div class="right">
        <div class="row-actions">
          ${toggleBtn}
          <button data-act="edit" title="编辑"><svg viewBox="0 0 24 24"><path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16v4z"/></svg></button>
        </div>
        <div style="text-align:right">
          <div class="amt ${amtCls}">${signed(e.amount_cents, e.kind)}</div>
          <div class="acct">${esc(e.account_name || '未指定')} · ${timeLabel(e.occurred_at)}</div>
        </div>
      </div>
    </div>`;
}

function updateBulkbar() {
  const bar = $('#bulkbar');
  if (!bar) return;
  const n = state.selection.size;
  bar.classList.toggle('show', n > 0);
  $('#bulk-n').textContent = `已选 ${n} 笔`;
  let allNoBudget = n > 0;
  if (allNoBudget) {
    const items = state.ledger.items;
    for (let i = 0; i < items.length; i++) {
      if (state.selection.has(items[i].id) && !items[i].exclude_budget) {
        allNoBudget = false;
        break;
      }
    }
  }
  const budgetBtn = bar.querySelector('[data-bulk="budget-toggle"]');
  if (budgetBtn) budgetBtn.textContent = allNoBudget ? '计入预算' : '不计预算';
}

function hasActiveFilters() {
  return !!(state.filters.usage || state.filters.category_id
    || state.filters.account_id || state.filters.q || state.ledgerDate || state.ledgerRange);
}

function syncClearFilterBtn() {
  const btn = $('#clear-filters');
  if (btn) btn.style.display = hasActiveFilters() ? '' : 'none';
}

async function onLedgerClick(ev) {
  const row = ev.target.closest('.entry');
  if (!row) return;
  const id = Number(row.dataset.id);
  const item = state.ledger.items.find((x) => x.id === id);
  if (!item) return;
  const act = ev.target.closest('[data-act]')?.dataset.act;
  if (act === 'select') {
    if (state.selection.has(id)) state.selection.delete(id);
    else state.selection.add(id);
    row.classList.toggle('checked', state.selection.has(id));
    updateBulkbar();
    return;
  }
  if (act === 'toggle-usage') {
    const prevUsage = item.usage;
    const nextUsage = prevUsage === 'work' ? 'personal' : 'work';
    const filteredOut = !!(state.filters.usage && state.filters.usage !== nextUsage);
    const prevItems = state.ledger.items;
    const prevTotal = state.ledger.total;
    const prevExpense = state.ledger.expense_cents;

    // 0ms Optimistic UI update (also removes row cleanly if filtered by usage!)
    item.usage = nextUsage;
    item.status = nextUsage;
    if (filteredOut) {
      state.ledger.items = prevItems.filter((x) => x.id !== id);
      state.ledger.total = Math.max(0, prevTotal - 1);
      state.ledger.expense_cents = Math.max(0, prevExpense - item.amount_cents);
      state.selection.delete(id);
      const cntEl = $('#ledger-count');
      if (cntEl) cntEl.textContent = `共 ${state.ledger.total} 笔`;
      if (activeVList) activeVList.setRows(buildVirtualRows(state.ledger.items));
      updateBulkbar();
    } else if (activeVList) {
      activeVList.paint(true);
    }
    toast(nextUsage === 'work' ? '已标为报销' : '已改回日常消费');
    try {
      await patch('/entries/' + id, { usage: nextUsage });
      if (filteredOut && state.ledger.items.length === 0) {
        await reloadAll();
      }
    } catch (e) {
      item.usage = prevUsage;
      item.status = prevUsage;
      if (filteredOut) {
        state.ledger.items = prevItems;
        state.ledger.total = prevTotal;
        state.ledger.expense_cents = prevExpense;
        const cntEl = $('#ledger-count');
        if (cntEl) cntEl.textContent = `共 ${state.ledger.total} 笔`;
        if (activeVList) activeVList.setRows(buildVirtualRows(state.ledger.items));
      } else if (activeVList) {
        activeVList.paint(true);
      }
      toast('更新失败：' + e.message);
    }
    return;
  }
  // Clicking the row or pencil opens the slide-over edit drawer!
  openEntryModal(item, { drawer: true });
}

async function onBulkClick(ev) {
  const act = ev.target.closest('[data-bulk]')?.dataset.bulk;
  if (!act) return;
  const ids = Array.from(state.selection);
  if (act === 'clear') {
    state.selection.clear();
    if (activeVList) activeVList.syncSelection(state.selection);
    updateBulkbar();
    return;
  }
  if (!ids.length) return;
  if (act === 'delete') {
    if (!(await uiConfirm(`删除选中的 ${ids.length} 笔账目？此操作不可撤销。`, { danger: true, okText: '删除' }))) return;
    await post('/entries/delete', { ids });
    toast('已删除 ' + ids.length + ' 笔');
  } else if (act === 'personal') {
    await post('/entries/bulk', { ids, usage: 'personal' });
    toast('已标为日常消费');
  } else if (act === 'work') {
    await post('/entries/bulk', { ids, usage: 'work' });
    toast('已标为报销');
  } else if (act === 'budget-toggle') {
    const selected = ids.map((id) => state.ledger.items.find((e) => e.id === id)).filter(Boolean);
    const allNoBudget = selected.length > 0 && selected.every((e) => e.exclude_budget);
    await post('/entries/bulk', { ids, exclude_budget: !allNoBudget });
    toast(allNoBudget ? '已计入预算' : '已标为不计预算');
  }
  state.selection.clear();
  await reloadAll();
}

function paintLedgerFooter() {
  const items = state.ledger.items;
  const moreEl = $('#load-more');
  if (!moreEl) return;
  if (!items.length) {
    moreEl.innerHTML = '';
    return;
  }
  const more = items.length < state.ledger.total;
  if (!more) {
    if (!state.ledgerContinuous && state.month !== 'all' && !state.ledgerDate && !state.ledgerRange) {
      moreEl.innerHTML = '<button class="btn ghost" id="continue-older">继续看更早的流水 →</button>';
      moreEl.querySelector('#continue-older').onclick = () => {
        state.ledgerContinuous = true;
        renderLedger();
      };
    } else {
      moreEl.innerHTML = `<div class="ledger-end">已经到底了 · 共 ${items.length} 笔</div>`;
    }
  } else if (state.ledgerContinuous) {
    moreEl.innerHTML = `<div class="ledger-end">继续下滑加载更早的流水…</div>`;
  } else {
    moreEl.innerHTML = `<button class="btn ghost">加载更多（还有 ${state.ledger.total - items.length} 笔）</button>`;
  }
}

export async function loadLedger(reset) {
  const box = $('#ledger-list');
  if (!box) return;
  if (!reset && state.ledger.loading) return;
  if (reset) {
    if (ledgerLoadTask) ledgerLoadTask.abort();
    state.ledger.offset = 0;
    state.ledger.nextCursor = null;
    state.selection.clear();
  }
  const ctrl = new AbortController();
  ledgerLoadTask = ctrl;
  state.ledger.loading = true;

  const f = state.filters;
  const p = new URLSearchParams();
  if (state.ledgerRange) {
    p.set('date_from', state.ledgerRange.from);
    p.set('date_to', state.ledgerRange.to);
  } else {
    if (state.ledgerContinuous) {
      if (state.month !== 'all') p.set('date_to', monthEndDate(state.month));
    } else if (state.month !== 'all') {
      p.set('month', state.month);
    }
    if (state.ledgerDate) {
      p.set('date_from', state.ledgerDate);
      p.set('date_to', state.ledgerDate);
    }
  }
  if (f.usage) p.set('usage', f.usage);
  if (f.status) p.set('status', f.status);
  if (f.category_id) p.set('category_id', f.category_id);
  if (f.exactCategory) p.set('exact_category', '1');
  if (f.account_id) p.set('account_id', f.account_id);
  if (f.q) p.set('q', f.q);
  p.set('limit', '100');

  // Use Keyset cursor pagination + skip redundant COUNT/SUM on subsequent pages!
  if (!reset && state.ledger.nextCursor) {
    p.set('before_occurred_at', state.ledger.nextCursor.before_occurred_at);
    p.set('before_id', String(state.ledger.nextCursor.before_id));
    p.set('include_summary', 'false');
  } else {
    p.set('offset', String(state.ledger.offset));
  }

  try {
    const d = await get('/entries?' + p.toString(), { signal: ctrl.signal });
    if (ctrl.signal.aborted) return;
    state.ledger.items = reset ? d.items : state.ledger.items.concat(d.items);
    state.ledger.offset = state.ledger.items.length;
    state.ledger.nextCursor = d.next_cursor || null;
    if (reset || d.total >= 0) {
      state.ledger.total = d.total;
      state.ledger.expense_cents = d.expense_cents;
      state.ledger.income_cents = d.income_cents;
    }

    const head = state.ledgerRange ? state.ledgerRange.label
      : state.ledgerDate ? dayLabel(state.ledgerDate)
      : state.ledgerContinuous
        ? (state.month === 'all' ? '全部流水' : monthLabel(state.month) + ' 起往前')
        : monthLabel(state.month);
    const subEl = $('#ledger-sub');
    if (subEl) {
      subEl.textContent = state.ledgerContinuous
        ? (state.month === 'all' ? '全部流水 · 连续滚动' : `${monthLabel(state.month)} 起往前 · 连续滚动`)
        : `${head} · 支出 ${money(state.ledger.expense_cents)} · 收入 ${money(state.ledger.income_cents)}`;
    }
    const cntEl = $('#ledger-count');
    if (cntEl) cntEl.textContent = `共 ${state.ledger.total} 笔`;

    if (!state.ledger.items.length) {
      if (activeVList) {
        activeVList.destroy();
        activeVList = null;
      }
      box.innerHTML = '<div class="empty"><strong>没有符合条件的账目</strong>换个筛选条件，或先记一笔。</div>';
    } else {
      if (!activeVList || !box.contains(activeVList.spacer)) {
        const scroller = document.querySelector('.views');
        activeVList = new GroupedVirtualList({
          scroller,
          container: box,
          renderRow: renderVirtualRow,
          onNearEnd: () => {
            if (state.view === 'ledger' && state.ledgerContinuous
              && !state.ledger.loading && state.ledger.items.length < state.ledger.total) {
              loadLedger(false);
            }
          },
          signal: box._viewSignal,
        });
      }
      activeVList.setRows(buildVirtualRows(state.ledger.items));
    }
    paintLedgerFooter();
    updateBulkbar();
    syncClearFilterBtn();
  } catch (e) {
    if (e.name === 'AbortError') return;
    box.innerHTML = '<div class="empty">' + esc(e.message) + '</div>';
  } finally {
    if (ledgerLoadTask === ctrl) {
      state.ledger.loading = false;
    }
  }
}

export async function renderLedger() {
  refreshMonthLabel();
  const el = $('#view-ledger');
  const task = beginViewTask('ledger');
  if (activeVList) {
    activeVList.destroy();
    activeVList = null;
  }

  const hasFilter = hasActiveFilters();

  el.innerHTML = `
    <div class="page-head">
      <div>
        <h1 class="page-title">流水</h1>
        <div class="page-sub" id="ledger-sub">—</div>
      </div>
      <div style="display:flex;gap:8px;align-items:center">
        <button class="btn sm ghost" id="delete-range-btn" title="按整月或自定义日期范围批量删除账目">按时间删除</button>
        <button class="btn sm ${state.ledgerContinuous ? '' : 'ghost'}" id="toggle-continuous">
          ${state.ledgerContinuous ? '按月查看' : '连续流水'}
        </button>
      </div>
    </div>
    <div class="toolbar">
      <div class="seg" id="seg-usage">
        ${[['', '全部'], ['personal', '日常'], ['work', '报销']].map(([v, l]) =>
          `<button data-v="${v}" class="${state.filters.usage === v ? 'active' : ''}">${l}</button>`).join('')}
      </div>
      <div class="date-field" id="ledger-date-field"></div>
      <select class="select" id="f-cat">
        <option value="">全部分类</option>
        ${state.meta.categories.filter((c) => !c.parent_id && !c.archived).map((c) =>
          `<option value="${c.id}" ${String(state.filters.category_id) === String(c.id) ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}
        ${(() => {
          const active = state.filters.category_id
            ? state.meta.categories.find((c) => String(c.id) === String(state.filters.category_id)) : null;
          if (!active || !active.parent_id) return '';
          const parent = state.meta.categories.find((c) => c.id === active.parent_id);
          return `<option value="${active.id}" selected>${esc(parent ? parent.name : '')} · ${esc(active.name)}</option>`;
        })()}
      </select>
      <select class="select" id="f-acc">
        <option value="">全部账户</option>
        ${state.meta.accounts.filter((a) => !a.archived).map((a) =>
          `<option value="${a.id}" ${String(state.filters.account_id) === String(a.id) ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}
      </select>
      <button class="btn sm ghost" id="clear-filters" style="${hasFilter ? '' : 'display:none'}">清除筛选 ✕</button>
      <div class="spacer"></div>
      <div class="count" id="ledger-count"></div>
    </div>
    <div class="card ledger" id="ledger-list"></div>
    <div class="load-more" id="load-more"></div>
    <div class="bulkbar" id="bulkbar">
      <span class="n" id="bulk-n">0</span>
      <button data-bulk="personal">标为日常</button>
      <button data-bulk="work">标为报销</button>
      <button data-bulk="budget-toggle" title="不计入月度预算，但仍计入日常消费和总支出">不计预算</button>
      <button data-bulk="delete" class="danger">删除</button>
      <button class="close" data-bulk="clear">✕</button>
    </div>
  `;

  enhanceAllSelects(el, task.signal);
  const listBox = el.querySelector('#ledger-list');
  listBox._viewSignal = task.signal;

  el.querySelector('#seg-usage').onclick = (e) => {
    const b = e.target.closest('button[data-v]');
    if (!b) return;
    state.filters.usage = b.dataset.v;
    $$('#seg-usage button', el).forEach((x) => x.classList.toggle('active', x === b));
    loadLedger(true);
  };
  el.querySelector('#f-cat').onchange = (e) => {
    state.filters.category_id = e.target.value;
    state.filters.exactCategory = false;
    loadLedger(true);
  };
  el.querySelector('#f-acc').onchange = (e) => {
    state.filters.account_id = e.target.value;
    loadLedger(true);
  };

  attachDatePicker(el.querySelector('#ledger-date-field'), state.ledgerDate, {
    compact: true,
    allowClear: true,
    signal: task.signal,
    onChange: (v) => {
      state.ledgerDate = v;
      state.ledgerRange = null;
      if (v) {
        state.month = v.slice(0, 7);
        state.monthBeforeSearch = state.month;
      }
      renderLedger();
    },
  });

  const clearFilters = el.querySelector('#clear-filters');
  if (clearFilters) {
    clearFilters.onclick = () => {
      state.filters = { usage: '', status: '', category_id: '', account_id: '', q: '', exactCategory: false };
      state.ledgerDate = '';
      state.ledgerRange = null;
      $('#global-search').value = '';
      renderLedger();
    };
  }

  el.querySelector('#delete-range-btn').onclick = () => openDeleteRangeModal(state.month);
  el.querySelector('#toggle-continuous').onclick = () => {
    state.ledgerContinuous = !state.ledgerContinuous;
    state.ledgerDate = '';
    state.ledgerRange = null;
    renderLedger();
  };
  listBox.onclick = onLedgerClick;
  el.querySelector('#bulkbar').onclick = onBulkClick;
  el.querySelector('#load-more').onclick = (e) => {
    if (e.target.id === 'continue-older') return;
    loadLedger(false);
  };

  await loadLedger(true);
}
