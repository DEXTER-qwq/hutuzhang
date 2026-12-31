/* 糊涂账 — Overview view (SWR instant paint + adjacent month prefetch) */

import { $, currentMonth, dayLabel, esc, fmt, fmtSplit, hexA, money, moneySplit, monthLabel, shiftMonthKey, signed } from '../utils.js';
import { cachedGet, peekCache, prefetch } from '../api.js';
import { beginViewTask, refreshMonthLabel, setSideCount, state } from '../store.js';
import { donutChart, sparklineSvg, trendChart, wireDonutChart } from '../charts.js';

function microStackBar(d) {
  const segs = [
    { label: '日常消费', cents: d.personal_cents, color: 'var(--accent)' },
    { label: '不计预算', cents: d.nobudget_cents || 0, color: 'var(--nobudget)' },
    { label: '报销支出', cents: d.work_cents, color: 'var(--work)' },
    { label: '固定支出', cents: d.fixed_cents || 0, color: 'var(--fixed)' },
  ].filter((s) => s.cents > 0);
  const sum = segs.reduce((a, b) => a + b.cents, 0);
  if (!sum) return '<div class="stat-sub">本月暂无支出记录</div>';
  const tip = segs.map((s) => `${s.label} ¥${fmt(s.cents)}（${Math.round(s.cents / sum * 100)}%）`).join('\n');
  const bar = segs.map((s) =>
    `<i style="flex:${s.cents};background:${s.color}"></i>`
  ).join('');
  return `<div class="micro-stack-wrap" data-tip="${esc(tip)}">
    <div class="micro-stack">${bar}</div>
    <div class="micro-stack-labels">
      <span>日常 ${Math.round(d.personal_cents / sum * 100)}%</span>
      ${d.work_cents ? `<span>报销 ${Math.round(d.work_cents / sum * 100)}%</span>` : ''}
      ${(d.fixed_cents || 0) ? `<span>固定 ${Math.round(d.fixed_cents / sum * 100)}%</span>` : ''}
      ${(d.nobudget_cents || 0) ? `<span>不计预算 ${Math.round(d.nobudget_cents / sum * 100)}%</span>` : ''}
    </div>
  </div>`;
}

function overviewBudgetCard(b) {
  const t = b.total;
  const daily = t.daily || {};
  if (!t.budget_cents) {
    return `<div class="card ov-budget">
      <div class="card-body ov-budget-empty">
        <div>
          <div class="card-title">本月预算</div>
          <div class="card-sub">还没有设置预算；设一个总数，每天能花多少就清楚了。</div>
        </div>
        <a class="btn sm" href="#/budget">去设置</a>
      </div>
    </div>`;
  }
  const pct = t.pct || 0;
  const over = t.spent_cents > t.budget_cents;
  const color = over ? 'var(--danger)' : pct > 0.8 ? 'var(--work)' : 'var(--accent)';
  return `<div class="card ov-budget">
    <div class="card-head">
      <div><div class="card-title">本月预算</div>
        <div class="card-sub">日常消费 · 已用 ${Math.round(pct * 100)}%</div></div>
      <a class="card-link" href="#/budget">预算详情 →</a>
    </div>
    <div class="card-body" style="padding-top:6px">
      <div class="ov-budget-top">
        <div class="budget-big"><span class="used">${moneySplit(t.spent_cents)}</span>
          <span class="of">/ ${money(t.budget_cents)}</span></div>
        <div class="ov-budget-remain ${over ? 'neg' : ''}">
          ${over ? '已超支 ' + money(-t.remaining_cents) : '剩余 ' + money(t.remaining_cents)}</div>
      </div>
      <div class="progress" style="height:8px;margin:11px 0 0">
        <i style="transform:scaleX(${Math.min(pct, 1)});background:${color}"></i>
      </div>
      <div class="ov-budget-foot">
        <span>日均预算 <b>${money(daily.budget_cents || 0)}</b></span>
        <span>日均支出 <b>${money(daily.spent_cents || 0)}</b></span>
        ${daily.is_current ? `<span>今日剩余 <b class="${daily.today_remaining_cents < 0 ? 'neg' : ''}">${money(daily.today_remaining_cents || 0)}</b></span>` : ''}
      </div>
    </div>
  </div>`;
}

function miniRow(e) {
  const amtCls = e.kind === 'income' ? 'income' : e.usage === 'work' ? 'work' : '';
  return `
    <div class="mini-row">
      <div class="mini-icon" style="background:${hexA(e.category_color, .12)}">${e.category_icon}</div>
      <div class="mini-main">
        <div class="mini-title">${esc(e.category_label)}${e.note ? ' · ' + esc(e.note) : ''}</div>
        <div class="mini-sub">${esc(dayLabel(e.occurred_at))}${e.account_name ? ' · ' + esc(e.account_name) : ''}</div>
      </div>
      <div class="mini-amt ${amtCls}">${signed(e.amount_cents, e.kind)}</div>
    </div>`;
}

function paintOverview(el, d, budget, signal) {
  state.overview = d;

  const delta = d.prev_personal_cents
    ? (d.personal_cents - d.prev_personal_cents) / d.prev_personal_cents
    : (d.personal_cents ? 1 : 0);
  const deltaCls = !d.prev_personal_cents ? 'flat' : delta > 0.001 ? 'up' : delta < -0.001 ? 'down' : 'flat';
  const deltaTxt = !d.prev_personal_cents ? '上月无记录'
    : (delta > 0 ? '↑ ' : delta < 0 ? '↓ ' : '') + (Math.abs(delta) * 100).toFixed(1) + '%';
  const workShare = d.expense_cents ? Math.round(d.work_cents / d.expense_cents * 100) : 0;
  const spark = sparklineSvg((d.trend || []).map((t) => t.personal_cents), 'var(--accent)');
  const monthKey = state.month === 'all' ? currentMonth() : state.month;

  el.innerHTML = `
    <div class="page-head">
      <div>
        <h1 class="page-title">${monthLabel(state.month)}概览</h1>
        <div class="page-sub">日常消费已剔除报销、不计预算的大额支出和固定支出 · 本月收入 ${money(d.income_cents)}</div>
      </div>
    </div>

    <div class="grid grid-4" style="margin-bottom:14px">
      <div class="card stat stat-hero clickable" id="ov-personal">
        <div class="stat-top">
          <div class="stat-label"><span class="dot" style="background:var(--accent)"></span>本月日常消费</div>
          ${spark}
        </div>
        <div class="stat-value"><small>¥</small>${fmtSplit(d.personal_cents)}</div>
        <div class="stat-sub"><span class="delta ${deltaCls}">${deltaTxt}</span> 较上月 · ${d.personal_count} 笔</div>
      </div>
      <div class="card stat clickable" id="ov-work">
        <div class="stat-label"><span class="dot" style="background:var(--work)"></span>本月报销</div>
        <div class="stat-value"><small>¥</small>${fmtSplit(d.work_cents)}</div>
        <div class="stat-sub">${d.work_count} 笔 · 占本月支出 ${workShare}%</div>
      </div>
      <div class="card stat clickable" id="ov-income">
        <div class="stat-label"><span class="dot" style="background:var(--reimb)"></span>本月总收入</div>
        <div class="stat-value"><small>¥</small>${fmtSplit(d.income_cents)}</div>
        <div class="stat-sub">银行卡 / 支付宝等入账</div>
      </div>
      <div class="card stat clickable" id="ov-total">
        <div class="stat-label"><span class="dot" style="background:var(--muted)"></span>本月总支出</div>
        <div class="stat-value"><small>¥</small>${fmtSplit(d.expense_cents)}</div>
        ${microStackBar(d)}
      </div>
    </div>

    ${budget ? overviewBudgetCard(budget) : ''}

    <div class="grid grid-2" style="margin-bottom:14px">
      <div class="card clickable" id="ov-trend">
        <div class="card-head">
          <div><div class="card-title">近 12 个月支出</div><div class="card-sub">日常 / 不计预算 / 报销 / 固定 · 截至本月</div></div>
        </div>
        <div class="card-body" style="padding-top:10px">
          <div class="trend-legend">
            <span><i style="background:var(--accent)"></i>日常消费</span>
            <span><i style="background:var(--nobudget)"></i>不计预算</span>
            <span><i style="background:var(--work)"></i>报销</span>
            <span><i style="background:var(--fixed)"></i>固定支出</span>
          </div>
          <div class="trend-wrap">${trendChart(d.trend, monthKey)}</div>
        </div>
      </div>
      <div class="card clickable" id="ov-cat">
        <div class="card-head">
          <div><div class="card-title">日常消费构成</div><div class="card-sub">${monthLabel(state.month)} · 不含报销、不计预算和固定支出</div></div>
        </div>
        <div class="card-body">
          ${d.categories.length ? donutChart(d.categories, d.personal_cents) : '<div class="empty">本月还没有日常消费</div>'}
        </div>
      </div>
    </div>

    <div class="grid grid-2">
      <div class="card">
        <div class="card-head">
          <div><div class="card-title">最近流水</div><div class="card-sub">最新 6 笔</div></div>
          <a class="card-link" href="#/ledger">全部 →</a>
        </div>
        <div class="card-body" style="padding-top:6px">
          ${d.recent.length ? '<div class="mini-list">' + d.recent.map(miniRow).join('') + '</div>' : '<div class="empty"><strong>还没有账目</strong>点右上角「记一笔」开始，或先导入账单。</div>'}
        </div>
      </div>
      <div class="card">
        <div class="card-head">
          <div><div class="card-title">本月报销明细</div><div class="card-sub">${d.work_count} 笔 · ${money(d.work_cents)}</div></div>
          <a class="card-link" href="#/ledger" id="to-work">去流水 →</a>
        </div>
        <div class="card-body" style="padding-top:6px">
          ${d.work_recent.length ? '<div class="mini-list">' + d.work_recent.map(miniRow).join('') + '</div>' : '<div class="empty">本月没有标记为报销的账目</div>'}
        </div>
      </div>
    </div>
  `;

  if (d.categories.length) {
    wireDonutChart(el.querySelector('#ov-cat'), d.categories, d.personal_cents, signal);
  }

  const toWork = el.querySelector('#to-work');
  if (toWork) {
    toWork.onclick = () => {
      state.filters = { usage: 'work', status: '', category_id: '', account_id: '', q: '', exactCategory: false };
      state.ledgerDate = '';
      state.ledgerRange = null;
      state.ledgerContinuous = false;
      const gs = $('#global-search');
      if (gs) gs.value = '';
    };
  }

  const goStats = (params) => {
    location.hash = '#/stats?' + new URLSearchParams(params).toString();
  };
  el.querySelectorAll('#ov-trend [data-month]').forEach((node) => {
    node.onclick = (ev) => {
      ev.stopPropagation();
      location.hash = '#/stats?period=month&key=' + node.dataset.month + '&scope=all';
    };
  });
  const links = [
    ['#ov-personal', { section: 'flow', period: 'month', key: monthKey, scope: 'personal' }],
    ['#ov-work', { section: 'flow', period: 'month', key: monthKey, scope: 'work' }],
    ['#ov-income', { section: 'flow', period: 'month', key: monthKey, scope: 'personal', metric: 'income' }],
    ['#ov-total', { section: 'flow', period: 'month', key: monthKey, scope: 'all' }],
    ['#ov-trend', { section: 'flow', period: 'year', key: currentMonth().slice(0, 4), scope: 'all' }],
    ['#ov-cat', { section: 'cat', period: 'month', key: monthKey, scope: 'personal' }],
  ];
  links.forEach(([sel, params]) => {
    const node = el.querySelector(sel);
    if (node) node.onclick = () => goStats(params);
  });
  setSideCount();
}

export async function renderOverview() {
  const el = $('#view-overview');
  refreshMonthLabel();
  const month = state.month === 'all' ? currentMonth() : state.month;
  const ovPath = '/overview?month=' + encodeURIComponent(month);
  const bgPath = '/budget?month=' + encodeURIComponent(month);

  const task = beginViewTask('overview');

  // Instant 0ms paint from cache if available
  const cachedOv = peekCache(ovPath);
  const cachedBg = peekCache(bgPath);
  if (cachedOv) {
    paintOverview(el, cachedOv, cachedBg, task.signal);
  }

  try {
    const [ov, bg] = await Promise.all([
      cachedGet(ovPath, { signal: task.signal }),
      cachedGet(bgPath, { signal: task.signal }).catch(() => null),
    ]);
    if (!task.isCurrent()) return;
    if (ov !== cachedOv || bg !== cachedBg) {
      paintOverview(el, ov, bg, task.signal);
    }
    // Prefetch adjacent months during idle time for 0ms ‹ / › switching
    const prevM = shiftMonthKey(month, -1);
    const nextM = shiftMonthKey(month, 1);
    prefetch('/overview?month=' + encodeURIComponent(prevM));
    prefetch('/budget?month=' + encodeURIComponent(prevM));
    if (nextM <= currentMonth()) {
      prefetch('/overview?month=' + encodeURIComponent(nextM));
      prefetch('/budget?month=' + encodeURIComponent(nextM));
    }
  } catch (e) {
    if (e.name === 'AbortError' || !task.isCurrent()) return;
    el.innerHTML = '<div class="empty">' + esc(e.message) + '</div>';
  }
}
