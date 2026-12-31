/* 糊涂账 — all modal workflows (Entry, Account, Reconcile, Transfer, Budget, Export) */

import { $$, currentMonth, esc, evalAmountExpr, fmt, money, monthEndDate, monthLabel, normalizeTime, shiftMonthKey, toast, todayISO } from './utils.js';
import { cachedGet, del, patch, post, put } from './api.js';
import {
  catInfo,
  categoryParentOf,
  categoryParents,
  defaultCategoryId,
  fixedRuleMatch,
  preferredAccountId,
  preferredCategoryId,
  readEntryPrefs,
  reloadAll,
  rememberEntryPrefs,
  renderCurrent,
  state,
  workRuleMatch,
} from './store.js';
import { attachDatePicker, closeDrawer, closeModal, openDrawer, openModal, uiConfirm } from './ui.js';

/* ------------------------------------------------------------------ Undo deleted entry stack (⌘Z) */

const _undoStack = [];

export function pushUndoEntry(entry) {
  if (!entry) return;
  _undoStack.push({
    kind: entry.kind,
    occurred_at: entry.occurred_at,
    amount: Math.round(entry.amount_cents) / 100,
    category_id: entry.category_id,
    account_id: entry.account_id,
    note: entry.note || '',
    usage: entry.usage || 'personal',
    project: entry.project || '',
    invoice: entry.invoice || 'none',
    invoice_no: entry.invoice_no || '',
    exclude_stats: !!entry.exclude_stats,
    exclude_daily: !!entry.exclude_daily,
    exclude_budget: !!entry.exclude_budget,
  });
  if (_undoStack.length > 20) _undoStack.shift();
}

export async function undoLastDelete() {
  const payload = _undoStack.pop();
  if (!payload) return false;
  try {
    await post('/entries', payload);
    toast('已撤销删除，账目已恢复');
    await reloadAll();
    return true;
  } catch (e) {
    toast('恢复失败：' + e.message);
    return false;
  }
}

function renderParentGrid(kind, selectedParentId) {
  return categoryParents(kind).map((p) => {
    const active = String(selectedParentId) === String(p.id);
    return `<button type="button" class="cat-pill${active ? ' active' : ''}" data-parent="${p.id}">
      <span class="cat-pill-ic">${p.icon || '🧾'}</span>
      <span>${esc(p.name)}</span>
    </button>`;
  }).join('');
}

function renderChildPills(parentId, selectedCatId) {
  const pid = Number(parentId);
  const kids = (state.meta?.categories || []).filter((c) => c.parent_id === pid && !c.archived);
  if (!kids.length) return '';
  let html = `<button type="button" class="sub-pill${String(selectedCatId) === String(pid) ? ' active' : ''}" data-child="${pid}">不细分</button>`;
  html += kids.map((k) =>
    `<button type="button" class="sub-pill${String(selectedCatId) === String(k.id) ? ' active' : ''}" data-child="${k.id}">${esc(k.name)}</button>`
  ).join('');
  return html;
}

function renderAccountPills(selectedAccountId) {
  const accs = (state.meta?.accounts || []).filter((a) => !a.archived);
  let html = `<button type="button" class="sub-pill${!selectedAccountId ? ' active' : ''}" data-acc-id="">未指定</button>`;
  html += accs.map((a) =>
    `<button type="button" class="sub-pill${Number(selectedAccountId) === a.id ? ' active' : ''}" data-acc-id="${a.id}">${esc(a.name)}</button>`
  ).join('');
  return html;
}

export function openEntryModal(entry, { drawer = false } = {}) {
  const editing = !!entry;
  const d = entry ? entry.occurred_at.slice(0, 10) : todayISO();
  const t = entry ? (entry.occurred_at.slice(11, 16) || '') : '';
  const prefs = editing ? {} : readEntryPrefs();
  const kind = entry ? entry.kind : (prefs.last_kind === 'income' ? 'income' : 'expense');
  const pref = prefs[kind] || {};
  const usage = entry ? entry.usage : (kind === 'expense' && pref.usage === 'work' ? 'work' : 'personal');
  let selectedCatId = entry ? entry.category_id : (preferredCategoryId(kind, pref) || defaultCategoryId(kind));
  let selectedParentId = categoryParentOf(selectedCatId) || (categoryParents(kind)[0] || {}).id;
  if (!selectedCatId) selectedCatId = selectedParentId;
  let selectedAccId = entry ? (entry.account_id || '') : (preferredAccountId(pref) || '');

  const html = `
    <div class="modal-head">
      <div>
        <h3>${editing ? '编辑账目' : '记一笔'}</h3>
        ${!editing ? '<div class="modal-sub">支持算式如 35+12.5 · Enter 保存 · ⌘Enter 连记</div>' : ''}
      </div>
      <button class="icon-btn" data-close>✕</button>
    </div>
    <div class="modal-body">
      <div class="amount-field"><span>¥</span>
        <input id="f-amount" inputmode="decimal" placeholder="0.00" value="${entry ? (entry.amount_cents / 100).toFixed(2) : ''}" autocomplete="off">
        <span class="expr-preview" id="f-expr-preview"></span>
      </div>
      <div class="row-2">
        <div class="field"><label>日期</label>
          <div class="date-field" id="f-date-field"></div>
        </div>
        <div class="field"><label>时间（可选）</label>
          <input type="text" id="f-time" placeholder="HH:MM" value="${t}">
        </div>
      </div>
      <div class="field"><label>收支</label>
        <div class="seg" id="f-kind" style="align-self:flex-start">
          <button type="button" data-v="expense" class="${kind === 'expense' ? 'active' : ''}">支出</button>
          <button type="button" data-v="income" class="${kind === 'income' ? 'active' : ''}">收入</button>
        </div>
      </div>
      <div class="field"><label>分类</label>
        <div class="cat-grid" id="f-cat-parents">${renderParentGrid(kind, selectedParentId)}</div>
        <div class="sub-pills" id="f-cat-children">${renderChildPills(selectedParentId, selectedCatId)}</div>
      </div>
      <div class="field"><label>账户</label>
        <div class="sub-pills" id="f-acc-pills">${renderAccountPills(selectedAccId)}</div>
      </div>
      <div class="field" id="f-usage-wrap"><label>这笔钱算谁的</label>
        <div class="seg" id="f-usage" style="align-self:flex-start">
          <button type="button" data-v="personal" class="${usage === 'personal' ? 'active' : ''}">日常消费</button>
          <button type="button" data-v="work" class="${usage === 'work' ? 'active' : ''}">报销（不计日常）</button>
        </div>
        <div id="f-rule-hint" style="display:none;font-size:10.5px;color:var(--work)"></div>
      </div>
      <div class="field" id="f-project-wrap"><label>项目 / 事由（可选）</label>
        <input type="text" id="f-project" list="project-list" placeholder="例如：客户拜访、团建" value="${esc(entry ? entry.project : '')}">
        <datalist id="project-list">${state.meta.projects.map((p) => `<option value="${esc(p)}">`).join('')}</datalist>
      </div>
      <div class="field"><label>备注</label><input type="text" id="f-note" placeholder="可选" value="${esc(entry ? entry.note : '')}"></div>
      <details ${entry && (entry.exclude_stats || entry.exclude_budget || entry.exclude_daily) ? 'open' : ''}>
        <summary style="font-size:11.5px;color:var(--muted);cursor:pointer">更多选项</summary>
        <div class="checks" style="margin-top:10px">
          <label><input type="checkbox" id="f-xdaily" ${entry && entry.exclude_daily ? 'checked' : ''}> 不计入日常消费</label>
          <label><input type="checkbox" id="f-xstat" ${entry && entry.exclude_stats ? 'checked' : ''}> 不计入收支统计</label>
          <label><input type="checkbox" id="f-xbudget" ${entry && entry.exclude_budget ? 'checked' : ''}> 不计入预算</label>
        </div>
      </details>
    </div>
    <div class="modal-foot">
      ${editing ? '<button type="button" class="btn danger" id="f-del" style="margin-right:auto">删除</button>' : ''}
      <button type="button" class="btn" data-close>取消</button>
      ${!editing ? '<button type="button" class="btn" id="f-save-next" title="保存并继续记一笔 (⌘Enter)">记下并继续</button>' : ''}
      <button type="button" class="btn primary" id="f-save">${editing ? '保存' : '记下'}</button>
    </div>`;

  const closeSelf = () => (drawer ? closeDrawer() : closeModal());
  const m = drawer ? openDrawer(html) : openModal(html);

  const amount = m.querySelector('#f-amount');
  const exprPreview = m.querySelector('#f-expr-preview');
  const datePick = attachDatePicker(m.querySelector('#f-date-field'), d, { signal: m._signal });
  setTimeout(() => { amount.focus(); if (editing) amount.select(); }, 40);

  const updateExprPreview = () => {
    const parsed = evalAmountExpr(amount.value);
    if (parsed && parsed.isExpr && parsed.value > 0) {
      exprPreview.textContent = '= ¥' + fmt(Math.round(parsed.value * 100));
      exprPreview.classList.add('show');
    } else {
      exprPreview.textContent = '';
      exprPreview.classList.remove('show');
    }
  };
  amount.addEventListener('input', updateExprPreview);
  amount.addEventListener('keydown', (e) => {
    if (e.key === '=') {
      e.preventDefault();
      const parsed = evalAmountExpr(amount.value);
      if (parsed && parsed.value > 0) {
        amount.value = parsed.value.toFixed(2);
        updateExprPreview();
      }
    }
  });

  let curKind = kind;
  let curUsage = usage;
  let usageTouched = editing || (kind === 'expense' && pref.usage);
  let dailyTouched = editing;

  const parentsWrap = m.querySelector('#f-cat-parents');
  const childrenWrap = m.querySelector('#f-cat-children');
  const accWrap = m.querySelector('#f-acc-pills');

  const repaintCategories = () => {
    parentsWrap.innerHTML = renderParentGrid(curKind, selectedParentId);
    childrenWrap.innerHTML = renderChildPills(selectedParentId, selectedCatId);
  };

  parentsWrap.onclick = (ev) => {
    const btn = ev.target.closest('button[data-parent]');
    if (!btn) return;
    const pid = Number(btn.dataset.parent);
    if (pid === Number(selectedParentId)) return;
    selectedParentId = pid;
    selectedCatId = pid;
    repaintCategories();
    applyCategoryDefault();
  };

  childrenWrap.onclick = (ev) => {
    const btn = ev.target.closest('button[data-child]');
    if (!btn) return;
    selectedCatId = Number(btn.dataset.child);
    childrenWrap.querySelectorAll('button').forEach((b) =>
      b.classList.toggle('active', b === btn)
    );
    applyCategoryDefault();
  };

  accWrap.onclick = (ev) => {
    const btn = ev.target.closest('button[data-acc-id]');
    if (!btn) return;
    selectedAccId = btn.dataset.accId ? Number(btn.dataset.accId) : '';
    accWrap.querySelectorAll('button').forEach((b) =>
      b.classList.toggle('active', b === btn)
    );
  };

  m.querySelector('#f-kind').onclick = (ev) => {
    const b = ev.target.closest('button[data-v]');
    if (!b) return;
    curKind = b.dataset.v;
    if (curKind === 'income') {
      curUsage = 'personal';
      usageTouched = true;
    } else {
      const p = prefs.expense || {};
      curUsage = p.usage === 'work' ? 'work' : 'personal';
      usageTouched = !!p.usage;
    }
    $$('#f-kind button', m).forEach((x) => x.classList.toggle('active', x === b));
    selectedCatId = preferredCategoryId(curKind, prefs[curKind] || {}) || defaultCategoryId(curKind);
    selectedParentId = categoryParentOf(selectedCatId) || (categoryParents(curKind)[0] || {}).id;
    if (!selectedCatId) selectedCatId = selectedParentId;
    repaintCategories();
    applyCategoryDefault();
  };

  m.querySelector('#f-usage').onclick = (ev) => {
    const b = ev.target.closest('button[data-v]');
    if (!b) return;
    usageTouched = true;
    curUsage = b.dataset.v;
    $$('#f-usage button', m).forEach((x) => x.classList.toggle('active', x === b));
    m.querySelector('#f-rule-hint').style.display = 'none';
    syncFields();
  };

  function ruleFixedHit(info) {
    const note = (m.querySelector('#f-note') || {}).value || '';
    return !!info && fixedRuleMatch(info.parent, info.child, note);
  }

  function applyCategoryDefault() {
    if (curKind === 'income') { syncFields(); return; }
    const info = catInfo(Number(selectedCatId));
    const hint = m.querySelector('#f-rule-hint');
    const matched = !!info && workRuleMatch(info.parent, info.child, m.querySelector('#f-note').value);
    const dailyBox = m.querySelector('#f-xdaily');
    if (dailyBox && !dailyTouched && ruleFixedHit(info)) dailyBox.checked = true;
    if (!usageTouched) {
      curUsage = matched ? 'work' : 'personal';
      $$('#f-usage button', m).forEach((x) => x.classList.toggle('active', x.dataset.v === curUsage));
    }
    if (matched && (!editing || curUsage !== 'work')) {
      hint.style.display = '';
      hint.textContent = curUsage === 'work'
        ? '已按当前报销规则标记，可手动改回'
        : '这类支出通常算报销';
    } else {
      hint.style.display = 'none';
    }
    syncFields();
  }

  function syncFields() {
    const income = curKind === 'income';
    const work = !income && curUsage === 'work';
    m.querySelector('#f-usage-wrap').style.display = income ? 'none' : '';
    m.querySelector('#f-project-wrap').style.display = work ? '' : 'none';
  }

  m.querySelector('#f-xdaily').addEventListener('change', () => { dailyTouched = true; });
  m.querySelector('#f-note').addEventListener('input', () => {
    if (editing) return;
    const info = catInfo(Number(selectedCatId));
    if (!info) return;
    const matched = workRuleMatch(info.parent, info.child, m.querySelector('#f-note').value);
    const hint = m.querySelector('#f-rule-hint');
    if (!usageTouched) {
      curUsage = matched ? 'work' : 'personal';
      $$('#f-usage button', m).forEach((x) => x.classList.toggle('active', x.dataset.v === curUsage));
    }
    if (!dailyTouched) m.querySelector('#f-xdaily').checked = ruleFixedHit(info);
    if (matched) {
      hint.style.display = '';
      hint.textContent = curUsage === 'work'
        ? '已按当前报销规则标记，可手动改回'
        : '这类支出通常算报销';
    } else {
      hint.style.display = 'none';
    }
    syncFields();
  });

  syncFields();
  if (!editing) applyCategoryDefault();

  const submit = async (keepOpen = false) => {
    const parsed = evalAmountExpr(amount.value);
    const val = parsed ? parsed.value : NaN;
    const isZeroRefundUnchanged = editing && entry.amount_cents === 0 && val === 0;
    if (!isZeroRefundUnchanged && (!val || val <= 0)) { toast('请输入有效金额'); amount.focus(); return; }
    const time = normalizeTime(m.querySelector('#f-time').value);
    if (time === null) { toast('时间写成 HH:MM，例如 14:30'); return; }
    const body = {
      kind: curKind,
      occurred_at: datePick.get() + (time ? ' ' + time : ''),
      category_id: Number(selectedCatId) || null,
      account_id: Number(selectedAccId) || null,
      note: m.querySelector('#f-note').value.trim(),
      usage: curKind === 'income' ? 'personal' : curUsage,
      project: m.querySelector('#f-project').value.trim(),
      exclude_stats: m.querySelector('#f-xstat').checked,
      exclude_daily: m.querySelector('#f-xdaily').checked,
      exclude_budget: m.querySelector('#f-xbudget').checked,
    };
    if (!isZeroRefundUnchanged) body.amount = val;
    const saveBtn = m.querySelector('#f-save');
    const nextBtn = m.querySelector('#f-save-next');
    saveBtn.disabled = true;
    if (nextBtn) nextBtn.disabled = true;
    try {
      if (editing) await patch('/entries/' + entry.id, body);
      else await post('/entries', body);
      rememberEntryPrefs(body);
      if (keepOpen && !editing) {
        amount.value = '';
        updateExprPreview();
        m.querySelector('#f-note').value = '';
        saveBtn.disabled = false;
        if (nextBtn) nextBtn.disabled = false;
        amount.focus();
        toast(`已记下 ¥${fmt(Math.round(val * 100))}，可继续下一笔`);
        reloadAll();
      } else {
        closeSelf();
        toast(editing ? '已保存' : '已记下');
        await reloadAll();
      }
    } catch (e) {
      saveBtn.disabled = false;
      if (nextBtn) nextBtn.disabled = false;
      toast(e.message);
    }
  };

  m.querySelector('#f-save').onclick = () => submit(false);
  const saveNext = m.querySelector('#f-save-next');
  if (saveNext) saveNext.onclick = () => submit(true);

  m.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !editing) {
      e.preventDefault();
      submit(true);
    } else if (e.key === 'Enter' && e.target.tagName !== 'BUTTON' && e.target.tagName !== 'TEXTAREA') {
      e.preventDefault();
      submit(false);
    }
  });

  if (editing) {
    m.querySelector('#f-del').onclick = async () => {
      pushUndoEntry(entry);
      await del('/entries/' + entry.id);
      closeSelf();
      toast('已删除', { actionLabel: '撤销 ⌘Z', onAction: () => undoLastDelete() });
      await reloadAll();
    };
  }
}

export function openAccountModal(acc) {
  const editing = !!acc;
  const type = acc ? acc.type : 'asset';
  const raw = acc ? Math.abs(acc.balance_cents) / 100 : '';
  const m = openModal(`
    <div class="modal-head"><h3>${editing ? '编辑账户' : '新增账户'}</h3>
      <button class="icon-btn" data-close>✕</button></div>
    <div class="modal-body">
      <div class="field"><label>账户名称</label>
        <input type="text" id="acc-name" placeholder="招商银行 / 支付宝 / 花呗" value="${esc(acc ? acc.name : '')}"></div>
      <div class="row-2">
        <div class="field"><label>类型</label>
          <select id="acc-type">
            <option value="asset" ${type === 'asset' ? 'selected' : ''}>资金账户</option>
            <option value="investment" ${type === 'investment' ? 'selected' : ''}>投资</option>
            <option value="liability" ${type === 'liability' ? 'selected' : ''}>负债（信用卡 / 借款）</option>
          </select></div>
        <div class="field"><label id="acc-bal-label">${type === 'liability' ? '当前欠款' : '当前余额'}</label>
          <input type="number" step="0.01" id="acc-bal" value="${raw}" placeholder="0.00"></div>
      </div>
      <div id="acc-hint" style="font-size:11px;color:var(--muted);line-height:1.6">
        填当前实际余额即可，糊涂账会反推期初，后续记账自动跟着变。
      </div>
      <div id="acc-breakdown"></div>
    </div>
    <div class="modal-foot">
      ${editing ? '<button class="btn danger" id="acc-del">删除</button>' : ''}
      <button class="btn" data-close>取消</button>
      <button class="btn primary" id="acc-save">保存</button>
    </div>`);

  const typeSel = m.querySelector('#acc-type');
  const balInput = m.querySelector('#acc-bal');
  const hint = m.querySelector('#acc-hint');
  const syncHint = () => {
    const bal = parseFloat(balInput.value || '0');
    if (typeSel.value !== 'liability' && bal < 0) {
      hint.textContent = '余额是负数：信用卡 / 借款请把类型改成「负债」，否则会冲减总资产。';
      hint.style.color = 'var(--danger)';
    } else {
      hint.textContent = '填当前实际余额即可，糊涂账会反推期初，后续记账自动跟着变。';
      hint.style.color = 'var(--muted)';
    }
  };
  typeSel.onchange = () => {
    m.querySelector('#acc-bal-label').textContent = typeSel.value === 'liability' ? '当前欠款' : '当前余额';
    syncHint();
  };
  balInput.addEventListener('input', syncHint);

  if (editing) {
    cachedGet('/accounts/' + acc.id + '/detail', { signal: m._signal }).then((d) => {
      const box = m.querySelector('#acc-breakdown');
      if (!box || !box.isConnected) return;
      box.className = 'acc-breakdown';
      box.innerHTML = `
        <div class="kv"><span class="k">期初</span><span class="v">${money(d.opening_cents)}</span></div>
        <div class="kv"><span class="k">收入</span><span class="v">+${money(d.income_cents)}</span></div>
        <div class="kv"><span class="k">支出</span><span class="v">−${money(d.expense_cents)}</span></div>
        <div class="kv"><span class="k">转入 / 转出</span><span class="v">+${money(d.transfer_in_cents)} / −${money(d.transfer_out_cents)}</span></div>
        <div class="kv"><span class="k">当前余额</span><span class="v" style="font-weight:700">${money(d.balance_cents)}</span></div>
        <button type="button" class="btn sm ghost" style="margin-top:10px" id="acc-ledger">查看这个账户的 ${d.entry_count} 笔流水 →</button>`;
      box.querySelector('#acc-ledger').onclick = () => {
        closeModal();
        state.filters = { usage: '', status: '', category_id: '', account_id: String(acc.id), q: '', exactCategory: false };
        state.month = 'all';
        state.ledgerDate = '';
        state.ledgerRange = null;
        state.ledgerContinuous = false;
        state.ledger.offset = 0;
        const gs = document.querySelector('#global-search');
        if (gs) gs.value = '';
        if (state.view === 'ledger') renderCurrent();
        else location.hash = '#/ledger';
      };
    }).catch(() => {});
  }

  m.querySelector('#acc-save').onclick = async () => {
    const name = m.querySelector('#acc-name').value.trim();
    if (!name) { toast('填个账户名'); return; }
    const t = typeSel.value;
    let bal = parseFloat(m.querySelector('#acc-bal').value || '0');
    if (Number.isNaN(bal)) bal = 0;
    const target = t === 'liability' ? -Math.abs(bal) : bal;
    try {
      if (editing) {
        await patch('/accounts/' + acc.id, { name, type: t, current_balance: target });
      } else {
        await post('/accounts', { name, type: t, current_balance: target });
      }
      closeModal();
      toast(editing ? '已保存' : '已添加');
      await reloadAll();
    } catch (e) { toast(e.message); }
  };

  if (editing) {
    m.querySelector('#acc-del').onclick = async () => {
      if (!(await uiConfirm('删除这个账户？有流水的会被归档。', { danger: true, okText: '删除' }))) return;
      try {
        await del('/accounts/' + acc.id);
        closeModal();
        await reloadAll();
      } catch (e) { toast(e.message); }
    };
  }
}

export function openReconcileModal(accounts) {
  const list = accounts.filter((a) => !a.archived);
  const typeLabel = (a) => a.type === 'liability' ? '负债' : a.type === 'investment' ? '投资' : '资金';
  const inputValue = (a) => (a.type === 'liability' ? Math.abs(a.balance_cents) : a.balance_cents) / 100;

  const rows = list.map((a) => `
    <div class="rec-row" data-id="${a.id}">
      <div class="rec-main">
        <div class="name">${esc(a.name)} <em>${typeLabel(a)}</em></div>
        <div class="cur">当前 ${a.type === 'liability' ? '欠 ' + money(-a.balance_cents) : money(a.balance_cents)}</div>
      </div>
      <input type="number" step="0.01" data-rec="${a.id}" value="${inputValue(a).toFixed(2)}">
      <div class="diff" data-diff="${a.id}"></div>
    </div>`).join('');

  const m = openModal(`
    <div class="modal-head"><h3>糊涂账</h3>
      <button class="icon-btn" data-close>✕</button></div>
    <div class="modal-body">
      <div style="font-size:11.5px;color:var(--muted);line-height:1.7;background:var(--panel-2);border:1px solid var(--line);border-radius:10px;padding:10px 12px">
        流水对不上的时候用：直接填每个账户现在实际有多少钱。糊涂账会生成一笔「糊涂账调整」补差额，
        调整记录不计入收支统计、日常消费和预算，只影响账户余额和净资产。
      </div>
      <div class="rec-list">${rows}</div>
      <div class="field"><label>说明（可选）</label>
        <input type="text" id="rec-reason" placeholder="例如：8 月有几天没记账 / 某笔支出漏记">
      </div>
    </div>
    <div class="modal-foot">
      <button class="btn" data-close>取消</button>
      <button class="btn primary" id="rec-save">生成调整记录</button>
    </div>`);

  const byId = new Map(list.map((a) => [a.id, a]));
  const updateDiff = (id) => {
    const acc = byId.get(id);
    const input = m.querySelector(`[data-rec="${id}"]`);
    const box = m.querySelector(`[data-diff="${id}"]`);
    if (!acc || !input) return;
    let v = parseFloat(input.value || '0');
    if (!Number.isFinite(v)) v = 0;
    const target = Math.round((acc.type === 'liability' ? -Math.abs(v) : v) * 100);
    const diff = target - acc.balance_cents;
    if (diff === 0) {
      box.textContent = '';
      box.className = 'diff';
    } else {
      box.textContent = (diff > 0 ? '补 +' : '冲 −') + money(Math.abs(diff));
      box.className = 'diff ' + (diff > 0 ? 'up' : 'down');
    }
  };
  m.querySelectorAll('[data-rec]').forEach((input) => {
    input.addEventListener('input', () => updateDiff(Number(input.dataset.rec)));
    updateDiff(Number(input.dataset.rec));
  });

  m.querySelector('#rec-save').onclick = async () => {
    const balances = {};
    m.querySelectorAll('[data-rec]').forEach((input) => {
      const id = Number(input.dataset.rec);
      const acc = byId.get(id);
      let v = parseFloat(input.value || '0');
      if (!Number.isFinite(v)) v = 0;
      balances[id] = acc.type === 'liability' ? -Math.abs(v) : v;
    });
    try {
      const res = await post('/reconcile', {
        balances,
        reason: m.querySelector('#rec-reason').value.trim(),
      });
      closeModal();
      if (!res.adjusted) { toast('余额没有变化，不需要调整'); return; }
      toast(`已生成 ${res.adjusted} 笔糊涂账调整`);
      await reloadAll();
    } catch (e) { toast(e.message); }
  };
}

export function openTransferModal() {
  cachedGet('/accounts').then(({ items }) => {
    const accs = items.filter((a) => !a.archived);
    if (accs.length < 2) { toast('至少需要两个账户'); return; }
    const m = openModal(`
      <div class="modal-head"><h3>账户转账</h3><button class="icon-btn" data-close>✕</button></div>
      <div class="modal-body">
        <div class="row-2">
          <div class="field"><label>转出</label><select id="tr-from">
            ${accs.map((a) => `<option value="${a.id}">${esc(a.name)}</option>`).join('')}
          </select></div>
          <div class="field"><label>转入</label><select id="tr-to">
            ${accs.map((a, i) => `<option value="${a.id}" ${i === 1 ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}
          </select></div>
        </div>
        <div class="row-2">
          <div class="field"><label>金额</label><input type="number" step="0.01" id="tr-amt" placeholder="0.00"></div>
          <div class="field"><label>日期</label><div class="date-field" id="tr-date-field"></div></div>
        </div>
        <div class="field"><label>备注（可选）</label><input type="text" id="tr-note" placeholder="还信用卡 / 提现"></div>
        <div style="font-size:11px;color:var(--muted)">转账只是账户间挪钱，不算支出也不算收入。</div>
      </div>
      <div class="modal-foot">
        <button class="btn" data-close>取消</button>
        <button class="btn primary" id="tr-save">转账</button>
      </div>`);
    const trDate = attachDatePicker(m.querySelector('#tr-date-field'), todayISO(), { signal: m._signal });
    m.querySelector('#tr-save').onclick = async () => {
      const amount = parseFloat(m.querySelector('#tr-amt').value || '0');
      const from = Number(m.querySelector('#tr-from').value);
      const to = Number(m.querySelector('#tr-to').value);
      if (!amount || amount <= 0) { toast('填写金额'); return; }
      if (from === to) { toast('转出和转入不能是同一个账户'); return; }
      try {
        await post('/transfers', {
          date: trDate.get(), from_account_id: from,
          to_account_id: to, amount, note: m.querySelector('#tr-note').value.trim(),
        });
        closeModal();
        toast('已转账');
        renderCurrent();
      } catch (e) { toast(e.message); }
    };
  });
}

export function openBudgetPicker() {
  const m = openModal(`
    <div class="modal-head"><h3>添加分类预算</h3><button class="icon-btn" data-close>✕</button></div>
    <div class="modal-body">
      <div class="field"><label>分类</label><select id="bd-cat">
        ${state.meta.categories.filter((c) => !c.parent_id && !c.archived && c.name !== '收入').map((c) =>
          `<option value="${c.id}">${esc(c.name)}</option>`).join('')}
      </select></div>
      <div class="field"><label>每月预算</label><input type="number" id="bd-amt" placeholder="1000"></div>
    </div>
    <div class="modal-foot">
      <button class="btn" data-close>取消</button>
      <button class="btn primary" id="bd-save">保存</button>
    </div>`);
  m.querySelector('#bd-save').onclick = async () => {
    const id = Number(m.querySelector('#bd-cat').value);
    const amount = parseFloat(m.querySelector('#bd-amt').value || '0');
    if (!amount || amount <= 0) { toast('填写预算金额'); return; }
    await put('/budgets', { category_id: id, amount });
    closeModal();
    toast('已设置');
    renderCurrent();
  };
}

export function openBudgetModal(categoryId, name, currentCents) {
  const m = openModal(`
    <div class="modal-head"><h3>${esc(name)}</h3><button class="icon-btn" data-close>✕</button></div>
    <div class="modal-body">
      <div class="field"><label>每月预算金额</label>
        <input type="number" step="1" id="bm-amt" value="${currentCents ? Math.round(currentCents / 100) : ''}" placeholder="0">
      </div>
      <div style="font-size:11px;color:var(--muted)">填 0 并保存可以取消这个预算。预算按自然月重置。</div>
    </div>
    <div class="modal-foot">
      <button class="btn" data-close>取消</button>
      <button class="btn primary" id="bm-save">保存</button>
    </div>`);
  m.querySelector('#bm-save').onclick = async () => {
    const amount = parseFloat(m.querySelector('#bm-amt').value || '0');
    await put('/budgets', { category_id: categoryId, amount });
    closeModal();
    toast(amount > 0 ? '已保存' : '已取消预算');
    renderCurrent();
  };
}

export function openExportModal() {
  const now = currentMonth();
  let scope = 'all';
  const m = openModal(`
    <div class="modal-head"><h3>导出账目</h3>
      <button class="icon-btn" data-close>✕</button></div>
    <div class="modal-body">
      <div class="field"><label>范围</label>
        <div class="seg" id="export-scope">
          <button data-scope="all" class="active">全部账目</button>
          <button data-scope="year">今年</button>
          <button data-scope="month">本月</button>
        </div>
      </div>
      <div style="font-size:11.5px;color:var(--muted);line-height:1.7">
        CSV 带 BOM，Excel 可直接打开。包含日期、时间、收支、金额、分类、账户、用途、标记、项目、备注和排除标记。
        转账和预算不在 CSV 里，完整备份请用「备份数据库」。
      </div>
      <div id="export-result" style="margin-top:12px"></div>
    </div>
    <div class="modal-foot">
      <button class="btn" data-close>取消</button>
      <button class="btn primary" id="export-go">导出</button>
    </div>`);

  m.querySelectorAll('#export-scope button').forEach((b) => {
    b.onclick = () => {
      scope = b.dataset.scope;
      m.querySelectorAll('#export-scope button').forEach((x) => x.classList.toggle('active', x === b));
    };
  });
  m.querySelector('#export-go').onclick = async () => {
    const btn = m.querySelector('#export-go');
    btn.disabled = true;
    try {
      const res = await post('/export', {
        scope,
        month: now,
        year: now.slice(0, 4),
      });
      const box = m.querySelector('#export-result');
      box.innerHTML = `
        <div style="font-size:12px">已导出 ${res.count} 笔</div>
        <div class="mono" style="font-size:10.5px;color:var(--muted);word-break:break-all;margin:4px 0 8px">${esc(res.path)}</div>
        <button class="btn sm" id="export-reveal">打开所在文件夹</button>`;
      box.querySelector('#export-reveal').onclick = async () => {
        try { await post('/export/reveal', { path: res.path }); }
        catch (e) { toast(e.message); }
      };
    } catch (e) {
      toast(e.message);
    } finally {
      btn.disabled = false;
    }
  };
}

export function openDeleteRangeModal(targetMonth) {
  const baseMonth = (targetMonth && targetMonth !== 'all')
    ? targetMonth
    : (state.month && state.month !== 'all' ? state.month : currentMonth());
  const prevMonth = shiftMonthKey(baseMonth, -1);
  const yearStr = baseMonth.slice(0, 4);

  const presets = [
    { id: 'cur-month', label: `整月 · ${monthLabel(baseMonth)}`, from: `${baseMonth}-01`, to: monthEndDate(baseMonth) },
    { id: 'prev-month', label: `上月 · ${monthLabel(prevMonth)}`, from: `${prevMonth}-01`, to: monthEndDate(prevMonth) },
    { id: 'cur-year', label: `全年 · ${yearStr}年`, from: `${yearStr}-01-01`, to: `${yearStr}-12-31` },
  ];

  let activePreset = 'cur-month';
  let dateFrom = presets[0].from;
  let dateTo = presets[0].to;
  let previewCount = 0;

  const m = openModal(`
    <div class="modal-head">
      <div>
        <h3>按时间范围删除账目</h3>
        <div class="modal-sub">适合重新导入月度账单前一键清理整月或指定区间的旧记录</div>
      </div>
      <button class="icon-btn" data-close>✕</button>
    </div>
    <div class="modal-body">
      <div class="field"><label>快捷范围</label>
        <div class="sub-pills" id="dr-presets">
          ${presets.map((p) => `<button type="button" class="sub-pill${p.id === activePreset ? ' active' : ''}" data-preset="${p.id}">${esc(p.label)}</button>`).join('')}
        </div>
      </div>
      <div class="row-2">
        <div class="field"><label>开始日期（含）</label>
          <div class="date-field" id="dr-from"></div>
        </div>
        <div class="field"><label>结束日期（含）</label>
          <div class="date-field" id="dr-to"></div>
        </div>
      </div>
      <div class="split-note" id="dr-preview" style="border:1px solid var(--line);border-radius:10px">
        正在计算影响范围…
      </div>
    </div>
    <div class="modal-foot">
      <button type="button" class="btn" data-close>取消</button>
      <button type="button" class="btn danger" id="dr-go" disabled>删除</button>
    </div>`);

  const previewBox = m.querySelector('#dr-preview');
  const goBtn = m.querySelector('#dr-go');
  const presetBtns = m.querySelectorAll('[data-preset]');

  const syncPresetHighlight = () => {
    presetBtns.forEach((b) => {
      const p = presets.find((x) => x.id === b.dataset.preset);
      b.classList.toggle('active', !!p && p.from === dateFrom && p.to === dateTo);
    });
  };

  let previewSeq = 0;
  const refreshPreview = async () => {
    const seq = ++previewSeq;
    syncPresetHighlight();
    if (!dateFrom || !dateTo) {
      previewCount = 0;
      previewBox.innerHTML = '请选择起止日期。';
      goBtn.disabled = true;
      goBtn.textContent = '删除';
      return;
    }
    if (dateFrom > dateTo) {
      previewCount = 0;
      previewBox.innerHTML = '<span style="color:var(--danger)">开始日期不能晚于结束日期</span>';
      goBtn.disabled = true;
      goBtn.textContent = '删除';
      return;
    }
    try {
      const res = await post('/entries/delete-range', {
        date_from: dateFrom,
        date_to: dateTo,
        dry_run: true,
      });
      if (seq !== previewSeq || !previewBox.isConnected) return;
      previewCount = res.count || 0;
      if (previewCount === 0) {
        previewBox.innerHTML = `<div><b>${dateFrom} ~ ${dateTo}</b> 范围内没有账目。</div>`;
        goBtn.disabled = true;
        goBtn.textContent = '无可删账目';
      } else {
        const extras = [];
        if (res.restored_refunds > 0) {
          extras.push(`同步恢复 <b style="color:var(--accent)">${res.restored_refunds} 笔</b>跨月退款冲减（${money(res.restored_cents)}）`);
        }
        if (res.cleaned_batches > 0) {
          extras.push(`清理 ${res.cleaned_batches} 条空导入记录`);
        }
        const extraLine = extras.length ? `<br>数据防呆：${extras.join('，')}。` : '';
        previewBox.innerHTML = `<div>将删除 <b>${dateFrom} ~ ${dateTo}</b> 内的 <b style="color:var(--danger)">${previewCount} 笔</b>账目（支出 ${money(res.expense_cents)} · 收入 ${money(res.income_cents)}）。${extraLine}<br>此操作不会影响账户、分类和预算设置，但账目删除后无法直接撤回。</div>`;
        goBtn.disabled = false;
        goBtn.textContent = `删除这 ${previewCount} 笔`;
      }
    } catch (e) {
      if (seq !== previewSeq) return;
      previewCount = 0;
      previewBox.innerHTML = `<span style="color:var(--danger)">${esc(e.message)}</span>`;
      goBtn.disabled = true;
    }
  };

  const fromPick = attachDatePicker(m.querySelector('#dr-from'), dateFrom, {
    signal: m._signal,
    onChange: (v) => { dateFrom = v; refreshPreview(); },
  });
  const toPick = attachDatePicker(m.querySelector('#dr-to'), dateTo, {
    signal: m._signal,
    onChange: (v) => { dateTo = v; refreshPreview(); },
  });

  presetBtns.forEach((b) => {
    b.onclick = () => {
      const p = presets.find((x) => x.id === b.dataset.preset);
      if (!p) return;
      dateFrom = p.from;
      dateTo = p.to;
      fromPick.set(dateFrom);
      toPick.set(dateTo);
      refreshPreview();
    };
  });

  goBtn.onclick = async () => {
    if (!previewCount) return;
    const ok = await uiConfirm(
      `确定删除 ${dateFrom} 至 ${dateTo} 的全部 ${previewCount} 笔账目？\n此操作不可撤销（删除后可重新导入账单）。`,
      { title: '确认按时间删除', danger: true, okText: `删除 ${previewCount} 笔` }
    );
    if (!ok) return;
    goBtn.disabled = true;
    try {
      const res = await post('/entries/delete-range', {
        date_from: dateFrom,
        date_to: dateTo,
        dry_run: false,
      });
      closeModal();
      const extra = res.restored_refunds ? ` · 已恢复 ${res.restored_refunds} 笔跨月退款` : '';
      toast(`已删除 ${dateFrom} ~ ${dateTo} 共 ${res.deleted} 笔账目${extra}`);
      await reloadAll();
    } catch (e) {
      goBtn.disabled = false;
      toast(e.message);
    }
  };

  refreshPreview();
}
