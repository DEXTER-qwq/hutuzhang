/* 糊涂账 — Spotlight-style ⌘K Command Palette + Natural Language Quick Entry */

import { $, currentMonth, esc, evalAmountExpr, fmt, shiftMonthKey, toast, todayISO } from './utils.js';
import { cachedGet, post } from './api.js';
import {
  catInfo,
  defaultCategoryId,
  fixedRuleMatch,
  preferredAccountId,
  readEntryPrefs,
  refreshMonthLabel,
  reloadAll,
  renderCurrent,
  state,
  workRuleMatch,
} from './store.js';
import { openDeleteRangeModal, openEntryModal, openExportModal, openReconcileModal, openTransferModal } from './modals.js';

let _ctrl = null;

export function hasOpenPalette() {
  return !!_ctrl;
}

export function closeCommandPalette() {
  if (!_ctrl) return false;
  _ctrl.abort();
  _ctrl = null;
  const root = $('#cmdk-root');
  if (root) root.innerHTML = '';
  return true;
}

function matchAccountToken(token, accounts) {
  const t = token.toLowerCase();
  const shortMap = {
    '微信': ['微信钱包', '微信'],
    '支付宝': ['支付宝'],
    '招行': ['招商银行'],
    '招商': ['招商银行'],
    '浦发': ['浦发银行'],
    '南京': ['南京银行'],
    '现金': ['现金'],
    '信用卡': ['信用卡'],
  };
  for (const a of accounts) {
    if (a.name.toLowerCase() === t) return a;
  }
  const candidates = shortMap[token];
  if (candidates) {
    for (const target of candidates) {
      const hit = accounts.find((a) => a.name.includes(target));
      if (hit) return hit;
    }
  }
  return null;
}

/**
 * Parse natural-language quick entry like:
 *   "午饭 35" | "打车 48.5 报销" | "奶茶 18+4" | "红包 50 收入 微信"
 */
export function parseQuickEntry(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  const tokens = text.split(/\s+/);
  let exprIdx = -1;
  let amount = 0;

  for (let i = 0; i < tokens.length; i++) {
    const res = evalAmountExpr(tokens[i]);
    if (res && res.value > 0) {
      exprIdx = i;
      amount = res.value;
      break;
    }
  }
  if (exprIdx < 0 || amount <= 0) return null;

  const rest = tokens.filter((_, i) => i !== exprIdx);
  const activeAccounts = (state.meta?.accounts || []).filter((a) => !a.archived);
  let kind = 'expense';
  let explicitUsage = '';
  let explicitAccount = null;
  const noteParts = [];
  for (const tk of rest) {
    if (tk === '收入' || tk === '+') {
      kind = 'income';
    } else if (tk === '报销') {
      explicitUsage = 'work';
    } else if (tk === '日常') {
      explicitUsage = 'personal';
    } else {
      const acc = !explicitAccount && rest.length >= 2 ? matchAccountToken(tk, activeAccounts) : null;
      if (acc) explicitAccount = acc;
      else noteParts.push(tk);
    }
  }
  const note = noteParts.join(' ').trim();
  if (!note && !explicitUsage && !explicitAccount && kind === 'expense') return null;

  // Match category by name substring
  const cats = (state.meta?.categories || []).filter((c) => !c.archived);
  let matchedCat = null;
  const searchText = note.toLowerCase();
  // Prefer child category match first
  for (const c of cats) {
    if (!c.parent_id) continue;
    const p = state.catById.get(c.parent_id);
    const isInc = !!p && p.name === '收入';
    if (isInc !== (kind === 'income')) continue;
    if (searchText && (searchText.includes(c.name.toLowerCase()) || c.name.toLowerCase().includes(searchText))) {
      matchedCat = c;
      break;
    }
  }
  if (!matchedCat) {
    const hour = new Date().getHours();
    const mealByHour = hour >= 4 && hour < 10 ? '早餐' : hour < 16 ? '午餐' : '晚餐';
    const aliases = [
      ['午饭', '午餐'], ['中饭', '午餐'], ['早饭', '早餐'], ['晚饭', '晚餐'], ['夜宵', '晚餐'],
      ['外卖', mealByHour], ['美团', mealByHour],
      ['咖啡', '饮料酒水'], ['星巴克', '饮料酒水'], ['瑞幸', '饮料酒水'],
      ['喜茶', '奶茶'], ['霸王茶姬', '奶茶'], ['蜜雪', '奶茶'],
      ['滴滴', '打车'], ['地铁', '公共交通'], ['公交', '公共交通'], ['高铁', '火车'], ['机票', '飞机'],
      ['超市', '日用百货'], ['房租', '房租'], ['电费', '水电燃气'], ['水费', '水电燃气'],
      ['话费', '话费宽带'], ['宽带', '话费宽带'],
    ];
    for (const [kw, catName] of aliases) {
      if (note.includes(kw)) {
        const hit = cats.find((c) => c.name === catName);
        if (hit) { matchedCat = hit; break; }
      }
    }
  }
  const categoryId = matchedCat ? matchedCat.id : defaultCategoryId(kind);
  const info = catInfo(categoryId) || { parent: '其他', child: '' };
  const autoWork = kind === 'expense' && workRuleMatch(info.parent, info.child, note);
  const usage = kind === 'income' ? 'personal' : (explicitUsage || (autoWork ? 'work' : 'personal'));
  const excludeDaily = kind === 'expense' && usage === 'personal' && fixedRuleMatch(info.parent, info.child, note);

  const prefs = readEntryPrefs();
  const accountId = explicitAccount ? explicitAccount.id : preferredAccountId(prefs[kind] || {});
  const accountName = explicitAccount ? explicitAccount.name : (accountId ? (state.accById.get(accountId)?.name || '') : '');

  return {
    kind,
    amount,
    category_id: categoryId,
    category_label: info.child ? `${info.parent} · ${info.child}` : info.parent,
    account_id: accountId,
    account_name: accountName,
    note,
    usage,
    exclude_daily: excludeDaily,
  };
}

function baseCommands() {
  return [
    { id: 'add', icon: '＋', title: '记一笔', hint: '新建支出或收入', kbd: '⌘N', kw: 'add jiyibi 记账 新增', run: () => openEntryModal() },
    { id: 'v-overview', icon: '▦', title: '前往：概览', hint: '本月消费与预算总览', kbd: '⌘1', kw: 'overview gailan 首页', run: () => { location.hash = '#/overview'; } },
    { id: 'v-stats', icon: '◔', title: '前往：统计', hint: '收支、三餐均价与资产走势', kbd: '⌘2', kw: 'stats tongji 报表 图表', run: () => { location.hash = '#/stats'; } },
    { id: 'v-ledger', icon: '☰', title: '前往：流水', hint: '全部收支明细与批量操作', kbd: '⌘3', kw: 'ledger liushui 明细 账单', run: () => { location.hash = '#/ledger'; } },
    { id: 'v-assets', icon: '▤', title: '前往：资产', hint: '净资产、账户余额与转账', kbd: '⌘4', kw: 'assets zichan 余额 净资产', run: () => { location.hash = '#/assets'; } },
    { id: 'v-budget', icon: '◐', title: '前往：预算', hint: '月度总预算与分类预算', kbd: '⌘5', kw: 'budget yusuan 限额', run: () => { location.hash = '#/budget'; } },
    { id: 'v-import', icon: '↓', title: '前往：导入', hint: '支付宝 / 微信 / 备份恢复', kbd: '⌘6', kw: 'import daoru 支付宝 微信', run: () => { location.hash = '#/import'; } },
    { id: 'v-settings', icon: '⚙', title: '前往：设置', hint: '分类、账户、报销规则与备份', kbd: '⌘7', kw: 'settings shezhi 规则', run: () => { location.hash = '#/settings'; } },
    { id: 'transfer', icon: '⇄', title: '账户转账', hint: '账户之间挪钱，不计收支', kbd: '', kw: 'transfer zhuanzhang 还款', run: () => openTransferModal() },
    {
      id: 'reconcile', icon: '⚖', title: '糊涂账校准', hint: '直接按真实余额补齐差额', kbd: '', kw: 'reconcile hutuzhang 对账 校准',
      run: async () => {
        const d = await cachedGet('/networth');
        openReconcileModal(d.accounts || []);
      },
    },
    { id: 'delete-range', icon: '🗑', title: '按时间删除 / 删去整月账目', hint: '选择整月或任意起止日期批量删除', kbd: '', kw: 'delete range month 删除 整月 清理 重导', run: () => openDeleteRangeModal(state.month) },
    { id: 'export', icon: '↗', title: '导出 CSV 账目', hint: '导出全部 / 今年 / 本月', kbd: '', kw: 'export daochu csv excel', run: () => openExportModal() },
    {
      id: 'backup', icon: '💾', title: '立即备份数据库', hint: '保存完整 .db 到下载目录', kbd: '', kw: 'backup beifen 数据库',
      run: async () => {
        try {
          const res = await post('/backup', {});
          toast(`已备份 ${(res.size / 1024).toFixed(0)} KB 到 ${res.filename}`);
        } catch (e) { toast(e.message); }
      },
    },
    {
      id: 'month-prev', icon: '‹', title: '切换到上个月 / 上一期', hint: '查看上一周期数据', kbd: 'Alt+←', kw: 'prev 上月 上期',
      run: () => {
        if (state.view === 'stats') {
          const st = state.stats;
          if (!st.key) st.key = st.period === 'year' ? currentMonth().slice(0, 4) : currentMonth();
          st.key = st.period === 'year' ? String(Number(st.key) - 1) : shiftMonthKey(st.key, -1);
          renderCurrent();
          return;
        }
        const base = state.month === 'all' ? currentMonth() : state.month;
        state.month = shiftMonthKey(base, -1);
        state.monthBeforeSearch = state.month;
        refreshMonthLabel();
        renderCurrent();
      },
    },
    {
      id: 'month-now', icon: '◉', title: '回到本月', hint: currentMonth(), kbd: '', kw: 'today 本月 今天',
      run: () => {
        if (state.view === 'stats') {
          state.stats.key = state.stats.period === 'year' ? currentMonth().slice(0, 4) : currentMonth();
          renderCurrent();
          return;
        }
        state.month = currentMonth();
        state.monthBeforeSearch = state.month;
        state.ledgerDate = '';
        state.ledgerRange = null;
        refreshMonthLabel();
        renderCurrent();
      },
    },
  ];
}

export function openCommandPalette() {
  if (_ctrl) {
    closeCommandPalette();
    return;
  }
  _ctrl = new AbortController();
  const { signal } = _ctrl;

  const root = $('#cmdk-root');
  root.innerHTML = `
    <div class="cmdk-backdrop">
      <div class="cmdk" role="dialog" aria-label="命令面板">
        <div class="cmdk-head">
          <svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
          <input id="cmdk-input" type="text" placeholder="跳转视图、搜索账目，或输入「午饭 35」极速记账…" autocomplete="off">
          <kbd>ESC</kbd>
        </div>
        <div class="cmdk-list" id="cmdk-list"></div>
        <div class="cmdk-foot">
          <span>↑↓ 选择</span><span>Enter 执行</span><span>试试「午饭 35 微信」或「红包 50 收入 微信」</span>
        </div>
      </div>
    </div>`;

  const backdrop = root.querySelector('.cmdk-backdrop');
  const input = root.querySelector('#cmdk-input');
  const listEl = root.querySelector('#cmdk-list');
  const cmds = baseCommands();

  let activeIdx = 0;
  let currentItems = [];

  const buildItems = (raw) => {
    const q = raw.trim().toLowerCase();
    const out = [];

    const quick = parseQuickEntry(raw);
    if (quick) {
      const badge = quick.kind === 'income' ? '收入' : quick.usage === 'work' ? '报销' : '日常';
      out.push({
        icon: '⚡',
        title: `极速记一笔：¥${fmt(Math.round(quick.amount * 100))} · ${quick.category_label}`,
        hint: [badge, quick.account_name || '', quick.note ? '备注「' + quick.note + '」' : ''].filter(Boolean).join(' · '),
        kbd: 'Enter',
        accent: true,
        run: async () => {
          const now = new Date();
          const hhmm = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
          await post('/entries', {
            kind: quick.kind,
            occurred_at: `${todayISO()} ${hhmm}`,
            amount: quick.amount,
            category_id: quick.category_id,
            account_id: quick.account_id,
            note: quick.note,
            usage: quick.usage,
            exclude_daily: quick.exclude_daily,
          });
          toast(`已极速记下 ¥${fmt(Math.round(quick.amount * 100))} · ${quick.category_label}`);
          await reloadAll();
        },
      });
    }

    for (const c of cmds) {
      if (!q || c.title.toLowerCase().includes(q) || c.hint.toLowerCase().includes(q) || c.kw.toLowerCase().includes(q)) {
        out.push(c);
      }
    }

    if (q) {
      out.push({
        icon: '🔍',
        title: `在全部流水中搜索「${raw.trim()}」`,
        hint: '跨月检索备注与项目',
        kbd: 'Enter',
        run: () => {
          state.ledgerDate = '';
          state.ledgerRange = null;
          if (state.month !== 'all') { state.monthBeforeSearch = state.month; state.month = 'all'; }
          state.filters.q = raw.trim();
          const gs = $('#global-search');
          if (gs) gs.value = raw.trim();
          refreshMonthLabel();
          if (state.view === 'ledger') renderCurrent();
          else location.hash = '#/ledger';
        },
      });
    }
    return out;
  };

  const paint = () => {
    currentItems = buildItems(input.value);
    if (activeIdx >= currentItems.length) activeIdx = 0;
    listEl.innerHTML = currentItems.map((item, i) => `
      <button type="button" class="cmdk-item${i === activeIdx ? ' active' : ''}${item.accent ? ' is-accent' : ''}" data-i="${i}">
        <span class="cmdk-ic">${item.icon}</span>
        <span class="cmdk-main">
          <strong>${esc(item.title)}</strong>
          <span>${esc(item.hint)}</span>
        </span>
        ${item.kbd ? `<kbd>${esc(item.kbd)}</kbd>` : ''}
      </button>`).join('');
  };

  const execute = (idx) => {
    const item = currentItems[idx];
    if (!item) return;
    closeCommandPalette();
    item.run();
  };

  backdrop.addEventListener('mousedown', (e) => {
    if (e.target === backdrop) closeCommandPalette();
  }, { signal });

  listEl.addEventListener('click', (e) => {
    const btn = e.target.closest('.cmdk-item');
    if (btn) execute(Number(btn.dataset.i));
  }, { signal });

  listEl.addEventListener('mousemove', (e) => {
    const btn = e.target.closest('.cmdk-item');
    if (!btn) return;
    const idx = Number(btn.dataset.i);
    if (idx !== activeIdx) {
      activeIdx = idx;
      listEl.querySelectorAll('.cmdk-item').forEach((el, i) => el.classList.toggle('active', i === activeIdx));
    }
  }, { passive: true, signal });

  input.addEventListener('input', () => {
    activeIdx = 0;
    paint();
  }, { signal });

  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (currentItems.length) {
        activeIdx = (activeIdx + 1) % currentItems.length;
        listEl.querySelectorAll('.cmdk-item').forEach((el, i) => el.classList.toggle('active', i === activeIdx));
        listEl.children[activeIdx]?.scrollIntoView({ block: 'nearest' });
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (currentItems.length) {
        activeIdx = (activeIdx - 1 + currentItems.length) % currentItems.length;
        listEl.querySelectorAll('.cmdk-item').forEach((el, i) => el.classList.toggle('active', i === activeIdx));
        listEl.children[activeIdx]?.scrollIntoView({ block: 'nearest' });
      }
    } else if (e.key === 'Enter') {
      e.preventDefault();
      execute(activeIdx);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeCommandPalette();
    }
  }, { signal });

  paint();
  requestAnimationFrame(() => input.focus());
}
