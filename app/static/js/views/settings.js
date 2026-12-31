/* 糊涂账 — Settings view (SWR instant paint) */

import { $, esc, hexA, money, toast } from '../utils.js';
import { cachedGet, del, get, patch, peekCache, post, put } from '../api.js';
import { beginViewTask, reloadMeta, state } from '../store.js';
import { uiConfirm, uiPrompt } from '../ui.js';
import { openAccountModal, openDeleteRangeModal, openEntryModal, openExportModal } from '../modals.js';

function paintSettings(el, cats, accs, info) {
  const parents = cats.items.filter((c) => !c.parent_id);
  const rcfg = state.meta.rules || {};
  const wr = rcfg.work || { keywords: [], exclude: [] };
  const fr = rcfg.fixed || { keywords: [] };
  const ruleChip = (text, cls, section, value) =>
    `<span class="chip ${cls}">${esc(text)}<button type="button" class="chip-x" data-rule-remove="${section}" data-value="${esc(value)}">×</button></span>`;

  el.innerHTML = `
    <div class="page-head">
      <div><h1 class="page-title">设置</h1>
        <div class="page-sub">分类、账户与本地数据</div></div>
    </div>
    <div class="settings-grid">
      <div class="card">
        <div class="card-head"><div class="card-title">分类</div>
          <button class="btn sm ghost" id="add-cat">+ 新建</button></div>
        <div class="card-body" style="padding-top:8px">
          ${parents.map((p) => `
            <div class="cat-row">
              <div class="icon" style="background:${hexA(p.color, .13)}">${p.icon || '🧾'}</div>
              <div><div class="name">${esc(p.name)}</div>
                <div class="sub">${p.used} 笔</div></div>
              <div class="right">
                <button class="icon-btn" data-rename-cat="${p.id}">✎</button>
                ${p.name !== '收入' ? `<button class="icon-btn" data-del-cat="${p.id}">🗑</button>` : ''}
              </div>
            </div>
            ${cats.items.filter((c) => c.parent_id === p.id).length ? `<div class="cat-children">
              ${cats.items.filter((c) => c.parent_id === p.id).map((c) => `<span class="cat-child">${esc(c.name)}</span>`).join('')}
            </div>` : ''}
          `).join('')}
        </div>
      </div>

      <div class="card">
        <div class="card-head"><div class="card-title">账户</div>
          <button class="btn sm ghost" id="add-acc">+ 新建</button></div>
        <div class="card-body" style="padding-top:8px">
          ${accs.items.map((a) => `
            <div class="cat-row">
              <div class="icon" style="background:${hexA(a.color, .13)}">${a.kind === 'cash' ? '💵' : a.kind === 'credit' ? '💳' : a.kind === 'wechat' ? '💬' : a.kind === 'alipay' ? '🔷' : '🏦'}</div>
              <div><div class="name">${esc(a.name)}</div><div class="sub">${a.kind === 'wechat' ? '微信' : a.kind === 'alipay' ? '支付宝' : a.kind === 'credit' ? '信用卡' : a.kind === 'cash' ? '现金' : '银行 / 其他'} · ${a.used} 笔</div></div>
              <div class="right">
                <button class="icon-btn" data-rename-acc="${a.id}">✎</button>
                <button class="icon-btn" data-del-acc="${a.id}">🗑</button>
              </div>
            </div>`).join('')}
        </div>
      </div>

      <div class="card">
        <div class="card-head"><div class="card-title">数据</div></div>
        <div class="card-body">
          <div class="kv"><span class="k">账目</span><span class="v">${info.counts.entries} 笔</span></div>
          <div class="kv"><span class="k">数据库大小</span><span class="v">${(info.db_size / 1024).toFixed(0)} KB</span></div>
          <div class="kv"><span class="k">存储路径</span><span class="v mono" style="max-width:60%;word-break:break-all;text-align:right">${esc(info.data_path)}</span></div>
          <div style="display:flex;gap:8px;margin-top:14px;flex-wrap:wrap">
            <button class="btn" id="export-csv">导出 CSV</button>
            <button class="btn" id="backup-db">备份数据库</button>
            <button class="btn" id="health-check">账目体检</button>
            <button class="btn danger" id="delete-range-data">按时间删除</button>
            <button class="btn danger" id="reset-data">清空全部数据</button>
          </div>
          <div id="health-result" style="display:none;margin-top:12px"></div>
          <div id="backup-result" style="font-size:11px;color:var(--muted);margin-top:10px;line-height:1.6">
            所有数据只保存在本机这个文件里，不上传、不联网。CSV 只导出账目明细；完整备份用「备份数据库」。
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-head"><div class="card-title">报销规则</div>
          <button class="btn sm ghost" id="reset-rules">恢复默认</button></div>
        <div class="card-body">
          <div style="font-size:12px;color:var(--muted);line-height:1.75">
            导入或手动记账时，备注 / 分类命中以下规则的支出默认标为<b style="color:var(--ink)">报销</b>，不计入日常消费：
          </div>
          <div class="rule-block">
            <div class="rule-label">关键词</div>
            <div class="rule-chips">${(wr.keywords || []).map((w) => ruleChip(w, 'work', 'work-keywords', w)).join('') || '<span class="rule-empty">还没有关键词</span>'}</div>
            <div class="rule-add">
              <input type="text" id="rule-work-kw" placeholder="添加关键词，如：过路费">
              <button class="btn sm" data-rule-add="work-keywords">添加</button>
            </div>
          </div>
          <div class="rule-block">
            <div class="rule-label">排除词（命中时只排除高铁 / 火车，不影响酒店和打车）</div>
            <div class="rule-chips">${(wr.exclude || []).map((w) => ruleChip(w, 'muted', 'work-exclude', w)).join('') || '<span class="rule-empty">没有排除词</span>'}</div>
            <div class="rule-add">
              <input type="text" id="rule-work-ex" placeholder="添加排除词，如：地铁">
              <button class="btn sm" data-rule-add="work-exclude">添加</button>
            </div>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-head"><div class="card-title">固定支出</div></div>
        <div class="card-body">
          <div style="font-size:12px;color:var(--muted);line-height:1.75">
            房租、学费这类几个月交一次的大额支出，可以标为<b style="color:var(--ink)">不计入日常消费</b>：
            仍然计入总支出和净资产，但不影响日常消费、统计和预算。
          </div>
          <div class="rule-block">
            <div class="rule-label">关键词</div>
            <div class="rule-chips">${(fr.keywords || []).map((w) => ruleChip(w, 'personal', 'fixed-keywords', w)).join('') || '<span class="rule-empty">还没有关键词</span>'}</div>
            <div class="rule-add">
              <input type="text" id="rule-fixed-kw" placeholder="添加关键词，如：物业费">
              <button class="btn sm" data-rule-add="fixed-keywords">添加</button>
            </div>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-head"><div class="card-title">关于</div></div>
        <div class="card-body">
          <div style="font-size:12.5px;line-height:1.8;color:var(--muted)">
            <b style="color:var(--ink)">糊涂账</b> 是一个本地记账小工具，核心只有一件事：
            把报销账目从日常消费里摘出去，让“这个月到底花了多少”不再被报销污染。
            <br><br>
            版本 ${info.version} · 数据格式 v1
          </div>
        </div>
      </div>

      <div class="card" style="grid-column:1/-1">
        <div class="card-body" style="display:flex;align-items:center;gap:18px;flex-wrap:wrap">
          <div style="flex:1;min-width:260px;font-size:12px;color:var(--muted);line-height:1.75">
            <b style="color:var(--ink)">规则修改默认只影响之后导入和新记的账目</b>，已经记下的不会自动变化。
            需要让历史账目也按当前规则统一时，应用一次即可；只处理「日常」支出，已报销的不会动。
          </div>
          <button class="btn" id="apply-all-rules">应用到全部历史账目</button>
        </div>
      </div>
    </div>`;

  el.querySelector('#add-cat').onclick = async () => {
    const name = await uiPrompt('分类名称', '', { title: '新建分类' });
    if (!name) return;
    await post('/categories', { name });
    await reloadMeta();
    toast('已添加');
    renderSettings();
  };
  el.querySelector('#add-acc').onclick = () => openAccountModal();
  el.querySelectorAll('[data-rename-cat]').forEach((b) => {
    b.onclick = async () => {
      const c = cats.items.find((x) => x.id === Number(b.dataset.renameCat));
      const name = await uiPrompt('新的分类名称', c.name, { title: '重命名分类' });
      if (!name) return;
      await patch('/categories/' + c.id, { name });
      await reloadMeta();
      renderSettings();
    };
  });
  el.querySelectorAll('[data-del-cat]').forEach((b) => {
    b.onclick = async () => {
      if (!(await uiConfirm('删除这个分类？已使用的账目会归入「未分类」。', { danger: true, okText: '删除' }))) return;
      await del('/categories/' + b.dataset.delCat);
      await reloadMeta();
      renderSettings();
    };
  });
  el.querySelectorAll('[data-rename-acc]').forEach((b) => {
    b.onclick = async () => {
      const a = accs.items.find((x) => x.id === Number(b.dataset.renameAcc));
      const name = await uiPrompt('新的账户名称', a.name, { title: '重命名账户' });
      if (!name) return;
      await patch('/accounts/' + a.id, { name });
      await reloadMeta();
      renderSettings();
    };
  });
  el.querySelectorAll('[data-del-acc]').forEach((b) => {
    b.onclick = async () => {
      if (!(await uiConfirm('删除这个账户？已使用的账目会变成「未指定」。', { danger: true, okText: '删除' }))) return;
      try {
        await del('/accounts/' + b.dataset.delAcc);
        await reloadMeta();
        renderSettings();
      } catch (e) { toast(e.message); }
    };
  });

  const saveRuleConfig = async (cfg) => {
    try {
      await put('/rules', cfg);
      await reloadMeta();
      renderSettings();
      toast('规则已更新');
    } catch (e) { toast(e.message); }
  };
  const cloneRules = () => JSON.parse(JSON.stringify(state.meta.rules));

  el.querySelector('#reset-rules').onclick = async () => {
    if (!(await uiConfirm('恢复默认规则？你添加的关键词会丢失。', { danger: true, okText: '恢复默认' }))) return;
    await post('/rules/reset', {});
    await reloadMeta();
    renderSettings();
    toast('已恢复默认规则');
  };
  el.querySelectorAll('[data-rule-remove]').forEach((b) => {
    b.onclick = () => {
      const cfg = cloneRules();
      const section = b.dataset.ruleRemove;
      const value = b.dataset.value;
      if (section === 'work-keywords') cfg.work.keywords = (cfg.work.keywords || []).filter((x) => x !== value);
      else if (section === 'work-exclude') cfg.work.exclude = (cfg.work.exclude || []).filter((x) => x !== value);
      else if (section === 'fixed-keywords') cfg.fixed.keywords = (cfg.fixed.keywords || []).filter((x) => x !== value);
      saveRuleConfig(cfg);
    };
  });
  el.querySelectorAll('[data-rule-add]').forEach((b) => {
    b.onclick = () => {
      const type = b.dataset.ruleAdd;
      const cfg = cloneRules();
      if (type === 'work-keywords' || type === 'work-exclude' || type === 'fixed-keywords') {
        const input = el.querySelector(type === 'work-keywords' ? '#rule-work-kw'
          : type === 'work-exclude' ? '#rule-work-ex' : '#rule-fixed-kw');
        const value = input.value.trim();
        if (!value) { toast('先填一个词'); return; }
        const list = type === 'work-keywords' ? cfg.work.keywords
          : type === 'work-exclude' ? cfg.work.exclude : cfg.fixed.keywords;
        if (list.includes(value)) { toast('已经在规则里了'); return; }
        list.push(value);
      }
      saveRuleConfig(cfg);
    };
  });

  el.querySelector('#apply-all-rules').onclick = async () => {
    try {
      const [wd, fd] = await Promise.all([
        post('/entries/apply-work-rules', { dry_run: true }),
        post('/entries/apply-daily-rules', { dry_run: true }),
      ]);
      if (!wd.matched && !fd.matched) { toast('没有匹配当前规则的账目'); return; }
      const msg = `把当前规则应用到全部历史账目？\n\n报销：${wd.matched} 笔\n固定支出：${fd.matched} 笔\n\n只处理「日常」支出，已报销的不会动。`;
      if (!(await uiConfirm(msg, { okText: '应用' }))) return;
      await post('/entries/apply-work-rules', { dry_run: false });
      await post('/entries/apply-daily-rules', { dry_run: false });
      toast(`已应用：报销 ${wd.matched} 笔，固定支出 ${fd.matched} 笔`);
      await reloadMeta();
      renderSettings();
    } catch (e) { toast(e.message); }
  };

  el.querySelector('#export-csv').onclick = () => openExportModal();
  el.querySelector('#delete-range-data').onclick = () => openDeleteRangeModal(state.month);

  const runHealthCheck = async () => {
    const box = el.querySelector('#health-result');
    const btn = el.querySelector('#health-check');
    if (!box) return;
    btn.disabled = true;
    try {
      const h = await get('/settings/health-check');
      box.style.display = 'block';
      if (h.ok) {
        box.innerHTML = `<div class="health-box ok">
          <strong>✅ 账目健康，未发现异常</strong>
          <div class="health-sub">零元异常单 0 · 空导入批次 0 · 未分类 0 · 余额缓存校验 0 误差</div>
        </div>`;
        return;
      }
      const sections = [];
      if (h.orphan_batches.length) {
        sections.push(`<div class="health-sec">
          <div class="health-sec-title">空导入批次（${h.orphan_batches.length} 条）</div>
          ${h.orphan_batches.map((b) => `<div class="health-row">
            <div class="health-row-main">
              <span>${esc(b.filename || '导入记录')} · ${esc(b.created_at.slice(0, 16).replace('T', ' '))}</span>
              <em>${b.active_refunds ? `含 ${b.active_refunds} 笔跨月退款冲减（${money(b.active_refund_cents)}），清理将自动恢复原账目` : '已无对应账目，可直接清理'}</em>
            </div>
            <button class="btn sm" data-clean-batch="${esc(b.id)}">${b.active_refunds ? '恢复并清理' : '清理'}</button>
          </div>`).join('')}
        </div>`);
      }
      if (h.zero_count > 0) {
        sections.push(`<div class="health-sec">
          <div class="health-sec-title">零元账目（${h.zero_count} 笔，常见于全额退款或误冲减）</div>
          ${h.zero_items.slice(0, 8).map((e) => `<div class="health-row">
            <div class="health-row-main">
              <span>${esc(e.date)} · ${esc(e.note || e.category_label)}</span>
              <em>${esc(e.account_name || '未指定')}${e.refund_cents ? ' · 已退款 ' + money(e.refund_cents) : ''}</em>
            </div>
            <button class="btn sm ghost" data-edit-zero="${e.id}">查看</button>
          </div>`).join('')}
        </div>`);
      }
      if (h.uncategorized > 0) {
        sections.push(`<div class="health-sec">
          <div class="health-sec-title">未分类账目：${h.uncategorized} 笔</div>
        </div>`);
      }
      if (h.rollup_drift.length) {
        sections.push(`<div class="health-sec">
          <div class="health-sec-title">余额缓存存在差异（${h.rollup_drift.length} 个账户）</div>
          <button class="btn sm" id="rebuild-rollups-btn" style="margin-top:6px">一键重建缓存</button>
        </div>`);
      }
      box.innerHTML = `<div class="health-box warn">${sections.join('')}</div>`;
      box.querySelectorAll('[data-clean-batch]').forEach((b) => {
        b.onclick = async () => {
          b.disabled = true;
          try {
            const res = await del('/imports/' + b.dataset.cleanBatch);
            toast(`已清理空导入批次${res.restored ? ' · 恢复 ' + res.restored + ' 笔原账目' : ''}`);
            await reloadMeta();
            runHealthCheck();
          } catch (e) {
            b.disabled = false;
            toast(e.message);
          }
        };
      });
      box.querySelectorAll('[data-edit-zero]').forEach((b) => {
        b.onclick = () => {
          const item = h.zero_items.find((x) => x.id === Number(b.dataset.editZero));
          if (item) openEntryModal(item);
        };
      });
      const rb = box.querySelector('#rebuild-rollups-btn');
      if (rb) {
        rb.onclick = async () => {
          rb.disabled = true;
          await post('/settings/rebuild-rollups', {});
          toast('已重建余额汇总缓存');
          await reloadMeta();
          runHealthCheck();
        };
      }
    } catch (e) {
      toast(e.message);
    } finally {
      btn.disabled = false;
    }
  };
  el.querySelector('#health-check').onclick = runHealthCheck;
  el.querySelector('#backup-db').onclick = async () => {
    try {
      const res = await post('/backup', {});
      const box = el.querySelector('#backup-result');
      box.innerHTML = `已备份 ${(res.size / 1024).toFixed(0)} KB
        <button class="btn sm" id="backup-reveal" style="margin-left:8px">打开所在文件夹</button>`;
      box.querySelector('#backup-reveal').onclick = async () => {
        try { await post('/export/reveal', { path: res.path }); }
        catch (e) { toast(e.message); }
      };
    } catch (e) { toast(e.message); }
  };

  el.querySelector('#reset-data').onclick = async () => {
    if (!(await uiConfirm('这会删除全部账目，且无法撤销。确定吗？', { danger: true, okText: '继续' }))) return;
    if (!(await uiConfirm('再确认一次：真的清空？', { danger: true, okText: '清空' }))) return;
    await post('/settings/reset', {});
    toast('已清空');
    await reloadMeta();
    renderSettings();
  };
}

export async function renderSettings() {
  const el = $('#view-settings');
  const task = beginViewTask('settings');

  const cCats = peekCache('/categories');
  const cAccs = peekCache('/accounts');
  const cInfo = peekCache('/settings');
  if (cCats && cAccs && cInfo) paintSettings(el, cCats, cAccs, cInfo);

  try {
    const [cats, accs, info] = await Promise.all([
      cachedGet('/categories', { signal: task.signal }),
      cachedGet('/accounts', { signal: task.signal }),
      cachedGet('/settings', { signal: task.signal }),
    ]);
    if (!task.isCurrent()) return;
    if (cats !== cCats || accs !== cAccs || info !== cInfo) {
      paintSettings(el, cats, accs, info);
    }
  } catch (e) {
    if (e.name === 'AbortError' || !task.isCurrent()) return;
    el.innerHTML = '<div class="empty">' + esc(e.message) + '</div>';
  }
}
