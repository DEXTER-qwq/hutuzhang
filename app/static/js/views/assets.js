/* 糊涂账 — Assets & Net Worth view (SWR instant paint) */

import { $, esc, fmtSplit, hexA, money, monthLabel } from '../utils.js';
import { cachedGet, peekCache } from '../api.js';
import { beginViewTask } from '../store.js';
import { changeChart } from '../charts.js';
import { openAccountModal, openReconcileModal, openTransferModal } from '../modals.js';
import { applyInspectorHighlight, openEntriesInspector } from '../entries-drawer.js';

function accountIcon(a) {
  if (a.type === 'investment') return '📈';
  if (a.type === 'liability') return '💳';
  if (a.kind === 'wechat') return '💬';
  if (a.kind === 'alipay') return '🔷';
  if (a.kind === 'cash') return '💵';
  return '🏦';
}

function accRow(a) {
  const negative = a.type === 'liability';
  return `<div class="acc-row" data-acc="${a.id}">
    <div class="icon" style="background:${hexA(a.color, .13)}">${accountIcon(a)}</div>
    <div class="main">
      <div class="name">${esc(a.name)}</div>
      <div class="sub">${a.type === 'liability' ? '负债' : a.type === 'investment' ? '投资' : '资金'} · ${a.used} 笔流水</div>
    </div>
    <div class="bal ${negative ? 'neg' : ''}">${negative ? '欠 ' + money(-a.balance_cents) : money(a.balance_cents)}</div>
  </div>`;
}

function transferRow(t) {
  return `<div class="mini-row" style="padding:9px 16px">
    <div class="mini-icon">⇄</div>
    <div class="mini-main">
      <div class="mini-title">${esc(t.from_name || '—')} → ${esc(t.to_name || '—')}</div>
      <div class="mini-sub">${esc(t.date)}${t.note ? ' · ' + esc(t.note) : ''}</div>
    </div>
    <div class="mini-amt">${money(t.amount_cents)}</div>
  </div>`;
}

function paintAssets(el, d) {
  const change = d.month_change_cents;
  const assetAccounts = d.accounts.filter((a) => a.type !== 'liability');
  const debtAccounts = d.accounts.filter((a) => a.type === 'liability');
  const assetsTotal = assetAccounts.reduce((s, a) => s + a.balance_cents, 0);
  const debtTotal = debtAccounts.reduce((s, a) => s - a.balance_cents, 0);
  const netTotal = assetsTotal - debtTotal;
  const accountSum = d.accounts.reduce((s, a) => s + a.balance_cents, 0);
  const groups = [
    ['asset', '资金账户'],
    ['investment', '投资'],
    ['liability', '负债'],
  ];
  const rowsFor = (type) => d.accounts.filter((a) => a.type === type);

  el.innerHTML = `
    <div class="page-head">
      <div>
        <h1 class="page-title">资产</h1>
        <div class="page-sub">净资产 = 资金 + 投资 − 负债</div>
      </div>
      <div style="display:flex;gap:8px">
        <button class="btn" id="reconcile">糊涂账</button>
        <button class="btn" id="add-transfer">转账</button>
        <button class="btn primary" id="add-account">+ 账户</button>
      </div>
    </div>

    <div class="grid grid-4" style="margin-bottom:14px">
      <div class="card stat stat-hero">
        <div class="stat-label"><span class="dot" style="background:var(--accent)"></span>净资产</div>
        <div class="stat-value"><small>¥</small>${fmtSplit(netTotal)}</div>
        <div class="stat-sub">资金 + 投资 − 负债</div>
      </div>
      <div class="card stat">
        <div class="stat-label"><span class="dot" style="background:var(--accent)"></span>总资产</div>
        <div class="stat-value"><small>¥</small>${fmtSplit(assetsTotal)}</div>
        <div class="stat-sub">${assetAccounts.length} 个账户</div>
      </div>
      <div class="card stat">
        <div class="stat-label"><span class="dot" style="background:var(--danger)"></span>总负债</div>
        <div class="stat-value"><small>¥</small>${fmtSplit(debtTotal)}</div>
        <div class="stat-sub">${debtAccounts.length} 个负债账户</div>
      </div>
      <div class="card stat">
        <div class="stat-label"><span class="dot" style="background:var(--muted)"></span>本月净变化</div>
        <div class="stat-value" style="color:${change >= 0 ? 'var(--accent)' : 'var(--danger)'}"><small>${change >= 0 ? '+¥' : '−¥'}</small>${fmtSplit(Math.abs(change))}</div>
        <div class="stat-sub">本月收入 − 支出</div>
      </div>
    </div>

    <div class="card" style="margin-bottom:14px" id="asset-trend">
      <div class="card-head">
        <div><div class="card-title">净资产每月变化</div><div class="card-sub">收入 − 支出 · 近 12 个月 · 点击月份柱在下方展开明细</div></div>
      </div>
      <div class="card-body" style="padding-top:8px">${changeChart(d.trend)}</div>
      <div class="inspector-inline-host" id="asset-trend-inline"></div>
    </div>

    <div class="grid grid-2">
      <div class="card">
        <div class="card-head"><div class="card-title">账户</div>
          <div class="card-sub">${d.accounts.length} 个</div></div>
        <div style="padding:4px 0">
          ${groups.map(([type, title]) => rowsFor(type).length ? `
            <div class="group-title">${title}</div>
            ${rowsFor(type).map(accRow).join('')}
          ` : '').join('') || '<div class="empty">还没有账户</div>'}
        </div>
        <div style="padding:10px 18px;border-top:1px solid var(--line);font-size:11px;color:var(--muted);display:flex;justify-content:space-between">
          <span>账户余额合计</span><span style="font-variant-numeric:tabular-nums">${money(accountSum)}</span>
        </div>
      </div>
      <div class="card">
        <div class="card-head"><div class="card-title">最近转账</div>
          <div class="card-sub">账户之间挪钱，不算收支</div></div>
        <div style="padding:4px 0">
          ${d.transfers.length ? d.transfers.map(transferRow).join('') : '<div class="empty">还没有转账记录</div>'}
        </div>
      </div>
    </div>
  `;

  const openAssetMonth = (m) => {
    const trend = d.trend || [];
    const idx = trend.findIndex((t) => t.month === m);
    const point = idx >= 0 ? trend[idx] : null;
    const changeCents = point ? point.change_cents : 0;
    openEntriesInspector({
      mode: 'inline',
      host: () => el.querySelector('#asset-trend-inline'),
      key: `assets-month:${m}`,
      title: monthLabel(m),
      icon: changeCents >= 0 ? '📈' : '📉',
      color: changeCents >= 0 ? '#1F5136' : '#B3352C',
      badge: '月度净变化',
      periodLabel: m,
      netChange: point
        ? {
          changeCents: point.change_cents,
          incomeCents: point.income_cents,
          expenseCents: point.expense_cents,
        }
        : { changeCents: 0, incomeCents: 0, expenseCents: 0 },
      nav: idx >= 0 ? {
        hasPrev: idx > 0,
        hasNext: idx < trend.length - 1,
        prevTitle: idx > 0 ? monthLabel(trend[idx - 1].month) : '',
        nextTitle: idx < trend.length - 1 ? monthLabel(trend[idx + 1].month) : '',
        onPrev: () => openAssetMonth(trend[idx - 1].month),
        onNext: () => openAssetMonth(trend[idx + 1].month),
      } : null,
      query: {
        month: m,
        scope: 'stats_all',
      },
      ledgerTarget: {
        month: m,
      },
      highlight: () => {
        el.querySelectorAll(`#asset-trend [data-month="${m}"]`).forEach((n) => n.classList.add('is-inspecting'));
      },
    });
  };

  el.querySelectorAll('#asset-trend [data-month]').forEach((node) => {
    node.onclick = (ev) => {
      ev.stopPropagation();
      const m = node.dataset.month;
      if (m) openAssetMonth(m);
    };
  });
  el.querySelector('#add-account').onclick = () => openAccountModal();
  el.querySelector('#reconcile').onclick = () => openReconcileModal(d.accounts);
  el.querySelector('#add-transfer').onclick = () => openTransferModal();
  el.querySelectorAll('[data-acc]').forEach((row) => {
    row.onclick = () => {
      const acc = d.accounts.find((a) => a.id === Number(row.dataset.acc));
      if (acc) openAccountModal(acc);
    };
  });
  applyInspectorHighlight();
}

export async function renderAssets() {
  const el = $('#view-assets');
  const task = beginViewTask('assets');
  const cached = peekCache('/networth');
  if (cached) paintAssets(el, cached);

  try {
    const d = await cachedGet('/networth', { signal: task.signal });
    if (!task.isCurrent()) return;
    if (d !== cached) paintAssets(el, d);
  } catch (e) {
    if (e.name === 'AbortError' || !task.isCurrent()) return;
    el.innerHTML = '<div class="empty">' + esc(e.message) + '</div>';
  }
}
