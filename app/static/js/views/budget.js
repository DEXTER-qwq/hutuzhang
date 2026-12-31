/* 糊涂账 — Budget view (SWR instant paint + adjacent month prefetch) */

import { $, currentMonth, esc, hexA, money, moneySplit, monthLabel, shiftMonthKey } from '../utils.js';
import { cachedGet, peekCache, prefetch } from '../api.js';
import { beginViewTask, refreshMonthLabel, state } from '../store.js';
import { openBudgetModal, openBudgetPicker } from '../modals.js';
import { applyInspectorHighlight, openEntriesInspector } from '../entries-drawer.js';

function budgetRow(b) {
  const pct = b.pct || 0;
  const over = b.spent_cents > b.budget_cents;
  const color = over ? 'var(--danger)' : pct > 0.8 ? 'var(--work)' : b.color;
  return `<div class="budget-row" data-budget="${b.category_id}">
    <div class="top">
      <span class="icon" style="background:${hexA(b.color, .13)}">${b.icon}</span>
      <span class="name">${esc(b.name)}</span>
      <span class="amt">${money(b.spent_cents)} <em>/ ${money(b.budget_cents)}</em></span>
      <button class="icon-btn" data-budget-edit="${b.category_id}" title="编辑预算">✎</button>
    </div>
    <div class="progress"><i style="transform:scaleX(${Math.min(pct, 1)});background:${color}"></i></div>
    <div class="budget-meta">${over ? `<span style="color:var(--danger)">超支 ${money(b.spent_cents - b.budget_cents)}</span>` : `剩余 ${money(b.remaining_cents)}`} · ${Math.round(pct * 100)}%</div>
  </div>`;
}

function paintBudget(el, d, month) {
  state.budgetData = d;
  const total = d.total;
  const pct = total.pct || 0;
  const over = total.budget_cents > 0 && total.spent_cents > total.budget_cents;
  const color = over ? 'var(--danger)' : pct > 0.8 ? 'var(--work)' : 'var(--accent)';
  const daily = total.daily || {};
  const allocated = total.allocated_cents || 0;
  const unallocated = total.unallocated_cents || 0;
  const allocLine = total.budget_cents
    ? (unallocated >= 0
      ? `分类预算合计 ${money(allocated)} · 未分配 ${money(unallocated)}`
      : `分类预算合计 ${money(allocated)} · <span class="neg">超出总预算 ${money(-unallocated)}</span>`)
    : (allocated ? `分类预算合计 ${money(allocated)} · 总预算未设置` : '');

  const dailyItems = [];
  if (total.budget_cents && daily.days_in_month) {
    dailyItems.push({ label: '日均预算', cents: daily.budget_cents });
    dailyItems.push({ label: '日均支出', cents: daily.spent_cents });
    if (daily.is_current) {
      dailyItems.push({ label: '今日已花', cents: daily.today_spent_cents });
      dailyItems.push({
        label: '今日剩余', cents: daily.today_remaining_cents,
        neg: daily.today_remaining_cents < 0,
      });
    } else if (daily.is_future) {
      dailyItems.push({ label: '剩余日均', cents: daily.remaining_daily_cents });
    }
  }

  el.innerHTML = `
    <div class="page-head">
      <div><h1 class="page-title">预算</h1>
        <div class="page-sub">${monthLabel(month)} · 只统计日常消费，报销、房租等固定支出和不计入预算的账目都不算</div></div>
    </div>

    <div class="card" style="margin-bottom:14px">
      <div class="card-head">
        <div><div class="card-title">本月总预算</div>
          <div class="card-sub">${total.budget_cents ? '已用 ' + Math.round(pct * 100) + '%' : '还没有设置总预算'}</div></div>
        <button class="btn sm ghost" id="edit-total">${total.budget_cents ? '修改' : '设置'}</button>
      </div>
        <div class="card-body">
          <div class="budget-big">
            <span class="used">${moneySplit(total.spent_cents)}</span>
            <span class="of">/ ${total.budget_cents ? money(total.budget_cents) : '未设置'}</span>
          </div>
          <div class="progress" style="height:8px;margin:12px 0 9px">
            <i style="transform:scaleX(${Math.min(pct, 1)});background:${color}"></i>
          </div>
        <div class="budget-meta">
          ${total.budget_cents
            ? (over ? `<span style="color:var(--danger)">已超支 ${money(-total.remaining_cents)}</span>` : `剩余 ${money(total.remaining_cents)}`)
            : '设置一个总数，用来盯住整月开销'}
        </div>
        ${dailyItems.length ? `
          <div class="budget-daily" style="grid-template-columns:repeat(${dailyItems.length},1fr)">
            ${dailyItems.map((x) => `<div><span>${x.label}</span>
              <b class="${x.neg ? 'neg' : ''}">${money(x.cents)}</b></div>`).join('')}
          </div>
          <div class="budget-daily-hint">
            日均预算 = 总预算 ÷ 当月天数${daily.is_current ? ' · 日均支出 = 已花 ÷ 已过天数 · 今日剩余 = 日均预算 − 今日已花' : ''}
          </div>` : ''}
        ${allocLine ? `<div class="budget-alloc">${allocLine}</div>` : ''}
      </div>
    </div>

    <div class="card">
      <div class="card-head">
        <div><div class="card-title">分类预算</div><div class="card-sub">${d.items.length} 个分类 · 点击在右侧查看明细</div></div>
        <button class="btn sm ghost" id="add-budget">+ 添加</button>
      </div>
      <div style="padding:2px 0">
        ${d.items.length ? d.items.map((item) => budgetRow(item)).join('') : '<div class="empty"><strong>还没有分类预算</strong>给餐饮、购物这些大类设个上限，超了会变红。</div>'}
      </div>
    </div>

    ${d.suggestions.length ? `<div class="card" style="margin-top:14px">
      <div class="card-head"><div class="card-title">这些分类本月有支出但没设预算</div></div>
      <div class="card-body" style="display:flex;gap:8px;flex-wrap:wrap">
        ${d.suggestions.map((s) => `<button class="btn sm" data-add-cat="${s.category_id}">${s.icon} ${esc(s.name)} · ${money(s.spent_cents)} +</button>`).join('')}
      </div>
    </div>` : ''}
  `;

  el.querySelector('#edit-total').onclick = () => openBudgetModal(null, '本月总预算', total.budget_cents);
  el.querySelector('#add-budget').onclick = () => openBudgetPicker();
  el.querySelectorAll('[data-budget]').forEach((row) => {
    row.onclick = () => {
      const catId = Number(row.dataset.budget);
      const item = d.items.find((i) => i.category_id === catId);
      if (!item) return;
      openEntriesInspector({
        key: `budget:${month}:${item.category_id}`,
        title: item.name,
        icon: item.icon,
        color: item.color,
        badge: '仅计预算口径',
        periodLabel: monthLabel(month),
        budget: {
          categoryId: item.category_id,
          budgetCents: item.budget_cents,
          spentCents: item.spent_cents,
          color: item.color,
        },
        syncBudget: (b) => {
          const fresh = state.budgetData?.items?.find((x) => x.category_id === b.categoryId);
          if (fresh) b.budgetCents = fresh.budget_cents;
        },
        query: {
          month,
          scope: 'budget',
          kind: 'expense',
          category_id: item.category_id,
        },
        ledgerTarget: {
          month,
          categoryId: item.category_id,
          usage: 'personal',
        },
        highlight: () => {
          const target = el.querySelector(`[data-budget="${item.category_id}"]`);
          if (target) target.classList.add('is-inspecting');
        },
      });
    };
  });
  el.querySelectorAll('[data-budget-edit]').forEach((btn) => {
    btn.onclick = (ev) => {
      ev.stopPropagation();
      const item = d.items.find((i) => i.category_id === Number(btn.dataset.budgetEdit));
      if (item) openBudgetModal(item.category_id, item.name, item.budget_cents);
    };
  });
  el.querySelectorAll('[data-add-cat]').forEach((btn) => {
    btn.onclick = () => {
      const s = d.suggestions.find((x) => x.category_id === Number(btn.dataset.addCat));
      if (s) openBudgetModal(s.category_id, s.name, 0);
    };
  });

  applyInspectorHighlight();
}

export async function renderBudget() {
  if (state.month === 'all') state.month = currentMonth();
  const el = $('#view-budget');
  refreshMonthLabel();
  const month = state.month;
  const path = '/budget?month=' + encodeURIComponent(month);
  const task = beginViewTask('budget');

  const cached = peekCache(path);
  if (cached) paintBudget(el, cached, month);

  try {
    const d = await cachedGet(path, { signal: task.signal });
    if (!task.isCurrent()) return;
    if (d !== cached) paintBudget(el, d, month);
    prefetch('/budget?month=' + encodeURIComponent(shiftMonthKey(month, -1)));
  } catch (e) {
    if (e.name === 'AbortError' || !task.isCurrent()) return;
    el.innerHTML = '<div class="empty">' + esc(e.message) + '</div>';
  }
}
