/* 糊涂账 — Statistics view (SWR + 0ms local metric/category switch + zero scroll jump) */

import { $, currentMonth, dayLabel, esc, fmt, hexA, money, moneySplit, monthLabel, shiftMonthKey } from '../utils.js';
import { cachedGet, peekCache, prefetch } from '../api.js';
import { beginViewTask, state } from '../store.js';
import { donutChart, statsBarChart, statsLineChart, wireDonutChart, wireLineChart } from '../charts.js';
import { applyInspectorHighlight, closeInspector, openEntriesInspector } from '../entries-drawer.js';

function statsBadge(scope, kind) {
  if (kind === 'income') {
    return scope === 'work' ? '报销 · 收入' : scope === 'nobudget' ? '不计预算 · 收入' : '收入';
  }
  if (scope === 'work') return '报销支出';
  if (scope === 'nobudget') return '不计预算';
  if (scope === 'personal') return '日常消费';
  return '全部支出';
}

function statsLedgerUsage(scope) {
  if (scope === 'work') return 'work';
  if (scope === 'personal' || scope === 'nobudget') return 'personal';
  return '';
}

function openStatsCategoryInspector(el, d, st, catId) {
  const isIncome = st.catMetric === 'income';
  const list = isIncome ? (d.income_categories || []) : (d.categories || []);
  const cat = list.find((c) => Number(c.id || 0) === catId);
  if (!cat) return;
  const isUncat = catId === 0;
  const periodLabel = st.period === 'year' ? st.key + '年' : monthLabel(st.key);

  const query = {
    scope: 'stats_' + st.scope,
    kind: isIncome ? 'income' : 'expense',
  };
  if (st.period === 'year') {
    query.date_from = st.key + '-01-01';
    query.date_to = st.key + '-12-31';
  } else {
    query.month = st.key;
  }
  if (isUncat) {
    query.uncategorized = true;
  } else {
    query.category_id = catId;
    if (isIncome) query.exact_category = true;
  }

  openEntriesInspector({
    key: `stats-cat:${st.period}:${st.key}:${st.scope}:${st.catMetric}:${catId}`,
    title: cat.name,
    icon: cat.icon || '🧾',
    color: cat.color || '#64748B',
    badge: statsBadge(st.scope, query.kind),
    periodLabel,
    statsShare: { share: cat.share || 0, amountCents: cat.amount_cents || 0 },
    syncStatsShare: (s) => {
      const freshList = isIncome
        ? (state.statsData?.income_categories || [])
        : (state.statsData?.categories || []);
      const fresh = freshList.find((c) => Number(c.id || 0) === catId);
      s.share = fresh ? (fresh.share || 0) : 0;
      s.amountCents = fresh ? (fresh.amount_cents || 0) : 0;
    },
    query,
    ledgerTarget: {
      month: st.period === 'month' ? st.key : '',
      year: st.period === 'year' ? st.key : '',
      categoryId: isUncat ? 0 : catId,
      exactCategory: isIncome,
      usage: isIncome ? '' : statsLedgerUsage(st.scope),
    },
    highlight: () => {
      el.querySelectorAll(`#st-cat .stats-cat-row[data-cat-id="${catId}"], #st-cat .legend-row[data-cat-id="${catId}"]`)
        .forEach((n) => n.classList.add('is-inspecting'));
    },
  });
}

function openStatsPeriodInspector(el, d, st, { date, month }) {
  const isIncome = st.metric === 'income';
  const query = {
    scope: 'stats_' + st.scope,
    kind: st.metric,
  };
  let nav = null;
  if (date) {
    query.date_from = date;
    query.date_to = date;
    const prefix = date.slice(0, 8);
    const day = Number(date.slice(8, 10));
    const maxDay = (d.series || []).length || 31;
    const fmtDay = (n) => prefix + String(n).padStart(2, '0');
    nav = {
      hasPrev: day > 1,
      hasNext: day < maxDay,
      prevTitle: day > 1 ? dayLabel(fmtDay(day - 1)) : '',
      nextTitle: day < maxDay ? dayLabel(fmtDay(day + 1)) : '',
      onPrev: () => openStatsPeriodInspector(el, d, st, { date: fmtDay(day - 1) }),
      onNext: () => openStatsPeriodInspector(el, d, st, { date: fmtDay(day + 1) }),
    };
  } else {
    query.month = month;
    const prefix = month.slice(0, 5);
    const mNum = Number(month.slice(5, 7));
    const fmtMonth = (n) => prefix + String(n).padStart(2, '0');
    nav = {
      hasPrev: mNum > 1,
      hasNext: mNum < 12,
      prevTitle: mNum > 1 ? monthLabel(fmtMonth(mNum - 1)) : '',
      nextTitle: mNum < 12 ? monthLabel(fmtMonth(mNum + 1)) : '',
      onPrev: () => openStatsPeriodInspector(el, d, st, { month: fmtMonth(mNum - 1) }),
      onNext: () => openStatsPeriodInspector(el, d, st, { month: fmtMonth(mNum + 1) }),
    };
  }

  openEntriesInspector({
    mode: 'inline',
    host: () => el.querySelector('#st-flow-inline'),
    key: `stats-bar:${st.scope}:${st.metric}:${date || month}`,
    title: date ? dayLabel(date) : monthLabel(month),
    icon: isIncome ? '💰' : '📊',
    color: isIncome ? '#1F5136' : '#64748B',
    badge: statsBadge(st.scope, st.metric),
    periodLabel: date ? date : month,
    nav,
    query,
    ledgerTarget: {
      month: date ? date.slice(0, 7) : month,
      date: date || '',
      usage: isIncome ? '' : statsLedgerUsage(st.scope),
    },
    highlight: () => {
      const sel = date ? `[data-drill-date="${date}"]` : `[data-drill-month="${month}"]`;
      el.querySelectorAll(`#st-flow ${sel}`).forEach((n) => n.classList.add('is-inspecting'));
    },
  });
}

function openStatsMealInspector(el, d, st, catId) {
  const meals = d.meals || {};
  const allMeals = [...(meals.items || []), meals.milk_tea].filter(Boolean);
  const meal = allMeals.find((m) => m.category_id === catId);
  if (!meal) return;
  const periodLabel = st.period === 'year' ? st.key + '年' : monthLabel(st.key);

  const query = {
    scope: 'meals',
    kind: 'expense',
    category_id: catId,
    exact_category: true,
  };
  if (st.period === 'year') {
    query.date_from = st.key + '-01-01';
    query.date_to = st.key + '-12-31';
  } else {
    query.month = st.key;
  }

  openEntriesInspector({
    mode: 'inline',
    host: () => el.querySelector('#st-meals-inline'),
    key: `stats-meal:${st.period}:${st.key}:${catId}`,
    title: '食品餐饮 · ' + meal.name,
    icon: '🍜',
    color: '#D97706',
    badge: '三餐日常',
    periodLabel,
    query,
    ledgerTarget: {
      month: st.period === 'month' ? st.key : '',
      year: st.period === 'year' ? st.key : '',
      categoryId: catId,
      exactCategory: true,
      usage: 'personal',
    },
    highlight: () => {
      const target = el.querySelector(`[data-meal-cat="${catId}"]`);
      if (target) target.classList.add('is-inspecting');
    },
  });
}

function bindDrillNodes(root, el, d, st) {
  root.querySelectorAll('[data-drill-date], [data-drill-month]').forEach((node) => {
    node.onclick = (ev) => {
      ev.stopPropagation();
      if (node.dataset.drillDate) {
        openStatsPeriodInspector(el, d, st, { date: node.dataset.drillDate });
      } else {
        openStatsPeriodInspector(el, d, st, { month: node.dataset.drillMonth });
      }
    };
  });
  root.querySelectorAll('[data-cat-id]').forEach((node) => {
    node.onclick = (ev) => {
      ev.stopPropagation();
      if (node.dataset.catId === '') return;
      const id = Number(node.dataset.catId);
      if (Number.isNaN(id)) return;
      openStatsCategoryInspector(el, d, st, id);
    };
  });
}

function paintStats(el, d, signal) {
  const st = state.stats;
  state.statsData = d;
  const label = st.period === 'year' ? st.key + '年' : monthLabel(st.key);
  const scopeLabel = st.scope === 'work' ? '报销支出'
    : st.scope === 'nobudget' ? '不计预算'
    : st.scope === 'all' ? '全部支出' : '日常消费';
  const catIncome = st.catMetric === 'income';
  const chartCats = catIncome ? (d.income_categories || []) : d.categories;
  const chartTotal = catIncome ? d.summary.income_cents : d.summary.expense_cents;
  const lastAsset = d.assets.length ? d.assets[d.assets.length - 1]
    : { net_cents: 0, assets_cents: 0, liabilities_cents: 0, date: '' };
  const periodDays = Math.max(1, Math.round(
    (new Date(d.end + 'T00:00:00') - new Date(d.start + 'T00:00:00')) / 86400000
  ));
  const workAvg = d.summary.expense_count
    ? Math.round(d.summary.expense_cents / d.summary.expense_count) : 0;
  const pct = (a, b) => b ? Math.round((a - b) / b * 100) : null;
  const dExp = pct(d.summary.expense_cents, d.prev.expense_cents);
  const dInc = pct(d.summary.income_cents, d.prev.income_cents);
  const meals = d.meals || {};
  const mealItems = meals.items || [];
  const milkTea = meals.milk_tea || { count: 0, amount_cents: 0, avg_cents: 0 };
  const showMeals = meals.total_cents > 0 && (st.scope === 'personal' || st.scope === 'all');

  el.innerHTML = `
    <div class="page-head">
      <div>
        <h1 class="page-title">统计</h1>
        <div class="page-sub">${label} · ${scopeLabel}</div>
      </div>
      <div class="seg">
        <button data-period="month" class="${st.period === 'month' ? 'active' : ''}">月统计</button>
        <button data-period="year" class="${st.period === 'year' ? 'active' : ''}">年统计</button>
      </div>
    </div>

    <div class="stat-period">
      <button class="icon-btn" id="st-prev">‹</button>
      <span>${label}</span>
      <button class="icon-btn" id="st-next">›</button>
      <div class="spacer"></div>
      <div class="seg" id="st-scope">
        <button data-scope="all" class="${st.scope === 'all' ? 'active' : ''}">全部</button>
        <button data-scope="personal" class="${st.scope === 'personal' ? 'active' : ''}">日常</button>
        <button data-scope="nobudget" class="${st.scope === 'nobudget' ? 'active' : ''}">不计预算</button>
        <button data-scope="work" class="${st.scope === 'work' ? 'active' : ''}">报销</button>
      </div>
    </div>

    <div class="stats-hero">
      ${(st.scope === 'work' || st.scope === 'nobudget') ? `
        <div class="item">
          <div class="label">${scopeLabel}</div>
          <div class="value">${moneySplit(d.summary.expense_cents)}</div>
          <div class="hero-pill">${dExp === null ? '上期无记录' : (dExp >= 0 ? '↑ ' : '↓ ') + Math.abs(dExp) + '% 较上期'}</div>
        </div>
        <div class="item">
          <div class="label">笔数</div>
          <div class="value">${d.summary.expense_count}<span class="dec"> 笔</span></div>
          <div class="hero-pill">${st.scope === 'work' ? '报销账目' : '不计预算账目'}</div>
        </div>
        <div class="item">
          <div class="label">单笔平均</div>
          <div class="value">${moneySplit(workAvg)}</div>
          <div class="hero-pill">日均 ¥${fmt(Math.round(d.summary.expense_cents / periodDays))}</div>
        </div>
      ` : `
        <div class="item">
          <div class="label">${scopeLabel}</div>
          <div class="value">${moneySplit(d.summary.expense_cents)}</div>
          <div class="hero-pill">${dExp === null ? '上期无记录' : (dExp >= 0 ? '↑ ' : '↓ ') + Math.abs(dExp) + '% 较上期'}</div>
        </div>
        <div class="item">
          <div class="label">收入</div>
          <div class="value">${moneySplit(d.summary.income_cents)}</div>
          <div class="hero-pill">${dInc === null ? '上期无记录' : (dInc >= 0 ? '↑ ' : '↓ ') + Math.abs(dInc) + '% 较上期'}</div>
        </div>
        <div class="item">
          <div class="label">结余</div>
          <div class="value">${moneySplit(d.summary.balance_cents)}</div>
          <div class="hero-pill">收入 − 支出</div>
        </div>
      `}
    </div>

    ${showMeals ? `<div class="card stats-section" id="st-meals">
      <div class="card-head">
        <div><div class="card-title">三餐均价</div>
          <div class="card-sub">食品餐饮 · 仅日常消费 · 客户包餐日不进入分母</div></div>
        <div class="card-sub">有记录 <b style="color:var(--ink)">${meals.days}</b> 天</div>
      </div>
      <div class="meal-grid">
        ${mealItems.map((m) => `<div class="meal-item" ${m.category_id ? `data-meal-cat="${m.category_id}"` : ''}>
          <div class="meal-name">${esc(m.name)} <span>${m.count} 次</span></div>
          <div class="meal-price">${m.count ? money(m.avg_cents) : '—'}</div>
          <div class="meal-hint">单次均价</div>
        </div>`).join('')}
        ${milkTea.count ? `<div class="meal-item" ${milkTea.category_id ? `data-meal-cat="${milkTea.category_id}"` : ''}>
          <div class="meal-name">奶茶 <span>${milkTea.count} 次</span></div>
          <div class="meal-price">${money(milkTea.avg_cents)}</div>
          <div class="meal-hint">另算 · 不计入三餐均价</div>
        </div>` : ''}
        <div class="meal-item meal-day">
          <div class="meal-name">有记录日均</div>
          <div class="meal-price">${meals.days ? money(meals.day_avg_cents) : '—'}</div>
          <div class="meal-hint">三餐均价合计 ${money(meals.three_meal_cents)}</div>
        </div>
      </div>
      <div class="meal-note">
        单次均价 = 该类总支出 ÷ 记录次数；有记录日均 = 食品餐饮总支出 ÷ 有餐饮记录的天数。
        客户包餐日没有餐饮记录，不会拉低均价；只记一餐的日子会影响日均，但不影响单次均价。
        ${milkTea.count ? `奶茶 ${money(milkTea.amount_cents)} 已单独统计，不计入三餐均价。` : ''}
        ${meals.other && meals.other.amount_cents ? `含未细分 ${money(meals.other.amount_cents)}，已计入总支出和日均。` : ''}
      </div>
      <div class="inspector-inline-host" id="st-meals-inline"></div>
    </div>` : ''}

    <div class="card stats-section" id="st-flow">
      <div class="card-head">
        <div><div class="card-title">收支统计</div>
          <div class="card-sub">${st.period === 'year' ? '按月' : '按天'} · ${scopeLabel}${st.scope === 'personal' ? '（不含固定）' : ''} · 点击柱子在下方展开明细</div></div>
        ${(st.scope !== 'work' && st.scope !== 'nobudget') ? `<div class="seg" id="st-metric-seg">
          <button data-metric="expense" class="${st.metric === 'expense' ? 'active' : ''}">支出</button>
          <button data-metric="income" class="${st.metric === 'income' ? 'active' : ''}">收入</button>
        </div>` : ''}
      </div>
      <div class="card-body" id="st-flow-body" style="padding-top:10px">
        ${statsBarChart(d.series, st.metric, st.period, st.key)}
      </div>
      <div class="inspector-inline-host" id="st-flow-inline"></div>
    </div>

    <div class="card stats-section" id="st-assets">
      <div class="card-head">
        <div><div class="card-title">资产走势</div>
          <div class="card-sub">按已记录流水与当前余额推算</div></div>
        <div class="card-sub">净资产 <b style="color:var(--ink)">${money(lastAsset.net_cents)}</b></div>
      </div>
      <div class="card-body" style="padding-top:10px">
        ${statsLineChart(d.assets, st.period)}
      </div>
    </div>

    <div class="card stats-section" id="st-cat">
      <div class="card-head">
        <div><div class="card-title">收支占比</div>
          <div class="card-sub" id="st-cat-sub">${catIncome ? '收入 · 按分类 · 点击在右侧查看明细' : scopeLabel + (st.scope === 'personal' ? '（不含固定）' : '') + ' · 按大类 · 点击在右侧查看明细'}</div></div>
        <div class="seg" id="st-catmetric-seg">
          <button data-catmetric="expense" class="${!catIncome ? 'active' : ''}">支出</button>
          <button data-catmetric="income" class="${catIncome ? 'active' : ''}">收入</button>
        </div>
      </div>
      <div class="card-body" id="st-cat-body">
        ${chartCats.length
          ? donutChart(chartCats, chartTotal, { showAmount: true })
          : `<div class="empty">这段时间没有${catIncome ? '收入' : '支出'}</div>`}
      </div>
      <div id="st-cat-detail-wrap">${renderCatDetail(chartCats)}</div>
    </div>
  `;

  el.querySelectorAll('[data-period]').forEach((b) => {
    b.onclick = () => {
      const next = b.dataset.period;
      if (next === st.period) return;
      closeInspector();
      st.period = next;
      st.key = next === 'year' ? st.key.slice(0, 4) : (st.key.length === 4 ? currentMonth() : st.key);
      renderStats({ keepScroll: true });
    };
  });
  el.querySelectorAll('[data-scope]').forEach((b) => {
    b.onclick = () => {
      if (st.scope === b.dataset.scope) return;
      closeInspector();
      st.scope = b.dataset.scope;
      renderStats({ keepScroll: true });
    };
  });

  // 0ms LOCAL switch for 支出 / 收入 bar chart — ZERO network requests, ZERO page teardown!
  const metricSeg = el.querySelector('#st-metric-seg');
  if (metricSeg) {
    metricSeg.onclick = (ev) => {
      const b = ev.target.closest('button[data-metric]');
      if (!b || st.metric === b.dataset.metric) return;
      closeInspector();
      st.metric = b.dataset.metric;
      metricSeg.querySelectorAll('button').forEach((x) => x.classList.toggle('active', x === b));
      const flowBody = el.querySelector('#st-flow-body');
      flowBody.innerHTML = statsBarChart(d.series, st.metric, st.period, st.key);
      bindDrillNodes(flowBody, el, d, st);
    };
  }

  // 0ms LOCAL switch for 支出 / 收入 category donut & breakdown — ZERO network requests!
  const catSeg = el.querySelector('#st-catmetric-seg');
  if (catSeg) {
    catSeg.onclick = (ev) => {
      const b = ev.target.closest('button[data-catmetric]');
      if (!b || st.catMetric === b.dataset.catmetric) return;
      closeInspector();
      st.catMetric = b.dataset.catmetric;
      const isInc = st.catMetric === 'income';
      catSeg.querySelectorAll('button').forEach((x) => x.classList.toggle('active', x === b));
      const cats = isInc ? (d.income_categories || []) : d.categories;
      const total = isInc ? d.summary.income_cents : d.summary.expense_cents;
      el.querySelector('#st-cat-sub').textContent = isInc
        ? '收入 · 按分类 · 点击在右侧查看明细'
        : scopeLabel + (st.scope === 'personal' ? '（不含固定）' : '') + ' · 按大类 · 点击在右侧查看明细';
      const catBody = el.querySelector('#st-cat-body');
      const detailWrap = el.querySelector('#st-cat-detail-wrap');
      catBody.innerHTML = cats.length
        ? donutChart(cats, total, { showAmount: true })
        : `<div class="empty">这段时间没有${isInc ? '收入' : '支出'}</div>`;
      detailWrap.innerHTML = renderCatDetail(cats);
      if (cats.length) wireDonutChart(catBody, cats, total, signal);
      bindDrillNodes(catBody, el, d, st);
      bindDrillNodes(detailWrap, el, d, st);
    };
  }

  el.querySelector('#st-prev').onclick = () => {
    closeInspector();
    st.key = st.period === 'year' ? String(Number(st.key) - 1) : shiftMonthKey(st.key, -1);
    renderStats({ keepScroll: true });
  };
  el.querySelector('#st-next').onclick = () => {
    closeInspector();
    st.key = st.period === 'year' ? String(Number(st.key) + 1) : shiftMonthKey(st.key, 1);
    renderStats({ keepScroll: true });
  };

  el.querySelectorAll('[data-meal-cat]').forEach((node) => {
    node.onclick = (ev) => {
      ev.stopPropagation();
      openStatsMealInspector(el, d, st, Number(node.dataset.mealCat));
    };
  });

  bindDrillNodes(el, el, d, st);
  if (chartCats.length) wireDonutChart(el.querySelector('#st-cat-body'), chartCats, chartTotal, signal);
  wireLineChart(el.querySelector('.line-chart'), d.assets, st.period, signal);
  applyInspectorHighlight();
}

function renderCatDetail(cats) {
  if (!cats.length) return '';
  return `<div class="stats-detail">
    ${cats.map((c) => `<div class="stats-cat-row" data-cat-id="${c.id ?? ''}">
      <span class="icon" style="background:${hexA(c.color, .13)}">${c.icon || '🧾'}</span>
      <span class="name">${esc(c.name)}<em>${c.count} 笔</em></span>
      <span class="amt">${money(c.amount_cents)}</span>
      <span class="pct">${Math.round(c.share * 100)}%</span>
    </div>`).join('')}
  </div>`;
}

export async function renderStats({ keepScroll = false } = {}) {
  const el = $('#view-stats');
  const scroller = document.querySelector('.views');
  const keepTop = keepScroll && scroller ? scroller.scrollTop : 0;
  const st = state.stats;
  if (state.routeParams) {
    const p = state.routeParams;
    if (p.get('period') === 'year' || p.get('period') === 'month') st.period = p.get('period');
    if (p.get('scope')) st.scope = p.get('scope');
    if (p.get('metric')) st.metric = p.get('metric');
    if (p.get('cat')) st.catMetric = p.get('cat');
    if (p.get('key')) st.key = p.get('key');
    const section = p.get('section') || p.get('tab');
    if (['flow', 'assets', 'cat', 'categories'].includes(section)) {
      st.scrollTo = section === 'categories' ? 'cat' : section;
    }
    state.routeParams = null;
  }
  if (st.catMetric !== 'income') st.catMetric = 'expense';
  if (st.scope === 'work' || st.scope === 'nobudget') st.metric = 'expense';
  if (!st.key) st.key = st.period === 'year' ? currentMonth().slice(0, 4) : currentMonth();

  const path = '/stats?period=' + st.period + '&key=' + encodeURIComponent(st.key) + '&scope=' + st.scope;
  const task = beginViewTask('stats');

  const cached = peekCache(path);
  if (cached) {
    paintStats(el, cached, task.signal);
    restoreStatsScrollPos(scroller, keepScroll, keepTop, st);
  }

  try {
    const d = await cachedGet(path, { signal: task.signal });
    if (!task.isCurrent()) return;
    if (d !== cached) {
      paintStats(el, d, task.signal);
      restoreStatsScrollPos(scroller, keepScroll, keepTop, st);
    }
    // Prefetch adjacent period during idle
    const prevKey = st.period === 'year' ? String(Number(st.key) - 1) : shiftMonthKey(st.key, -1);
    prefetch('/stats?period=' + st.period + '&key=' + encodeURIComponent(prevKey) + '&scope=' + st.scope);
  } catch (e) {
    if (e.name === 'AbortError' || !task.isCurrent()) return;
    el.innerHTML = '<div class="empty">' + esc(e.message) + '</div>';
  }
}

function restoreStatsScrollPos(scroller, keepScroll, keepTop, st) {
  if (keepScroll && scroller) {
    scroller.scrollTop = keepTop;
  }
  if (st.scrollTo) {
    const target = document.getElementById('st-' + st.scrollTo);
    st.scrollTo = '';
    if (target) requestAnimationFrame(() => target.scrollIntoView({ behavior: 'smooth', block: 'start' }));
  }
}
