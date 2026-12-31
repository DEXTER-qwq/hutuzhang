/* 糊涂账 — Import & Backup Restore view */

import { $, currentMonth, esc, money, toast } from '../utils.js';
import { cachedGet, del, invalidateCache, post, rawPost } from '../api.js';
import { beginViewTask, reloadMeta, setSideCount, state } from '../store.js';
import { uiConfirm } from '../ui.js';

function sourceLabel(source) {
  return source === 'alipay' ? '支付宝' : source === 'wechat' ? '微信支付' : '第三方记账';
}

function isBackupFile(name) {
  return /\.(db|sqlite|sqlite3)$/i.test(name || '');
}

async function undoImportBatch(batchId, count, filename = '') {
  const n = Number(count || 0);
  const label = filename ? `「${filename}」` : '这次导入';
  if (!(await uiConfirm(`撤回${label}？\n将删除 ${n} 笔账目，手动改过的也会一起删除。`, {
    danger: true, okText: '撤回',
  }))) return false;
  const res = await del('/imports/' + batchId);
  toast(`已撤回 ${res.deleted} 笔${res.restored ? ' · 恢复 ' + res.restored + ' 笔退款调整' : ''}`);
  await reloadMeta();
  return true;
}

async function previewBackupFile(file) {
  try {
    const buf = await file.arrayBuffer();
    const data = await rawPost('/import/backup/preview?filename=' + encodeURIComponent(file.name), buf);
    data._file = file;
    state.importPreview = data;
    paintBackupPreview(data);
  } catch (e) {
    toast(e.message || '不是有效的备份');
  }
}

async function handleFile(file) {
  if (isBackupFile(file.name)) return previewBackupFile(file);
  state.importFile = file;
  try {
    const buf = await file.arrayBuffer();
    const data = await rawPost('/import/preview?filename=' + encodeURIComponent(file.name), buf);
    state.importPreview = data;
    state.importPreview._file = file;
    paintPreview();
  } catch (e) {
    toast(e.message || '解析失败');
  }
}

async function previewFromPath(path) {
  if (isBackupFile(path)) { toast('请把 .db 备份拖进来，或点「选择文件」'); return; }
  try {
    const data = await post('/import/preview-path', { path });
    state.importPreview = data;
    state.importPreview._path = path;
    paintPreview();
  } catch (e) {
    toast(e.message || '解析失败');
  }
}

function paintBackupPreview(d) {
  const box = $('#import-preview');
  box.innerHTML = `
    <div class="card">
      <div class="card-head">
        <div><div class="card-title">预览 · ${esc(d.filename)}
            <span class="chip muted">数据库备份</span></div>
          <div class="card-sub">${(d.size / 1024).toFixed(0)} KB</div></div>
        <button class="btn sm ghost" id="clear-preview">取消</button>
      </div>
      <div class="card-body">
        <div class="preview-grid" style="margin-bottom:16px">
          <div class="preview-item"><div class="k">账目</div><div class="v">${d.entries} 笔</div></div>
          <div class="preview-item"><div class="k">账户</div><div class="v">${d.accounts}</div></div>
          <div class="preview-item"><div class="k">转账</div><div class="v">${d.transfers}</div></div>
          <div class="preview-item"><div class="k">预算</div><div class="v">${d.budgets}</div></div>
        </div>
        <div class="split-note" style="border:1px solid var(--line);border-radius:10px">
          <span style="font-size:13px">⚠️</span>
          <div>恢复会<b>完全覆盖</b>当前账目、账户、转账和预算。恢复前会自动把当前数据库备份到下载文件夹。</div>
        </div>
        <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:18px">
          <button class="btn danger" id="do-restore">恢复这个备份</button>
        </div>
      </div>
    </div>`;
  box.querySelector('#clear-preview').onclick = () => {
    state.importPreview = null;
    box.innerHTML = '';
  };
  box.querySelector('#do-restore').onclick = async () => {
    if (!(await uiConfirm('恢复后当前数据会被完全替换，确定吗？\n当前数据会先自动备份。',
      { danger: true, okText: '恢复' }))) return;
    try {
      const buf = await d._file.arrayBuffer();
      const out = await rawPost('/import/backup', buf);
      invalidateCache();
      state.importPreview = null;
      await reloadMeta();
      state.month = (state.meta.months || [])[0] || currentMonth();
      state.ledgerDate = '';
      state.ledgerRange = null;
      state.filters = { usage: '', status: '', category_id: '', account_id: '', q: '', exactCategory: false };
      $('#global-search').value = '';
      box.innerHTML = `
        <div class="card">
          <div class="card-head"><div class="card-title">恢复完成</div></div>
          <div class="card-body">
            <div class="preview-grid" style="margin-bottom:14px">
              <div class="preview-item"><div class="k">账目</div><div class="v">${out.counts.entries} 笔</div></div>
              <div class="preview-item"><div class="k">账户</div><div class="v">${out.counts.accounts}</div></div>
              <div class="preview-item"><div class="k">转账</div><div class="v">${out.counts.transfers}</div></div>
              <div class="preview-item"><div class="k">预算</div><div class="v">${out.counts.budgets}</div></div>
            </div>
            <div class="kv"><span class="k">恢复前已备份到</span>
              <span class="v mono" style="word-break:break-all;max-width:70%;text-align:right">${esc(out.backup_path)}</span></div>
            <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:16px">
              <button class="btn" id="reveal-restore">打开所在文件夹</button>
              <button class="btn primary" id="go-overview">去概览</button>
            </div>
          </div>
        </div>`;
      box.querySelector('#reveal-restore').onclick = async () => {
        try { await post('/export/reveal', { path: out.backup_path }); }
        catch (e) { toast(e.message); }
      };
      box.querySelector('#go-overview').onclick = () => { location.hash = '#/overview'; };
    } catch (e) {
      toast(e.message || '恢复失败');
    }
  };
}

function paintPreview() {
  const d = state.importPreview;
  if (!d) return;
  const box = $('#import-preview');
  box.innerHTML = `
    <div class="card">
      <div class="card-head">
        <div><div class="card-title">预览 · ${esc(d.filename || (d._path || '').split('/').pop())}
            <span class="chip muted">${d.source === 'alipay' ? '支付宝' : d.source === 'wechat' ? '微信支付' : '第三方记账'}</span></div>
          <div class="card-sub">${d.start} ~ ${d.end} · ${d.total} 行</div></div>
        <button class="btn sm ghost" id="clear-preview">取消</button>
      </div>
      <div class="card-body">
        <div class="preview-grid" style="margin-bottom:16px">
          <div class="preview-item"><div class="k">支出笔数</div><div class="v">${d.expense_count}</div></div>
          <div class="preview-item"><div class="k">支出合计</div><div class="v">${money(d.expense_cents)}</div></div>
          <div class="preview-item"><div class="k">收入笔数</div><div class="v">${d.income_count}</div></div>
          <div class="preview-item"><div class="k">收入合计</div><div class="v">${money(d.income_cents)}</div></div>
        </div>
        <div class="kv"><span class="k">账户</span><span class="v">${d.accounts.length ? esc(d.accounts.join('、')) : '未指定'}</span></div>
        <div class="kv"><span class="k">分类${d.source !== 'onewood' ? '（自动映射）' : ''}</span><span class="v">${d.categories} 个大类${d.category_pairs ? ' · ' + d.category_pairs + ' 个子类' : ''}</span></div>
        ${d.auto_work_count ? `<div class="kv"><span class="k">默认标为报销</span><span class="v">${d.auto_work_count} 笔 · 高铁 / 飞机 / 酒店 / 打车</span></div>` : ''}
        ${d.fixed_count ? `<div class="kv"><span class="k">默认不计日常</span><span class="v">${d.fixed_count} 笔 · 房租 / 租金</span></div>` : ''}
        ${d.statuses && Object.keys(d.statuses).length ? `<div class="kv"><span class="k">交易状态</span><span class="v">${Object.entries(d.statuses).map(([k, v]) => esc(k) + ' ' + v).join(' · ')}</span></div>` : ''}
        ${d.skipped_total ? `<div class="kv"><span class="k">已跳过</span><span class="v">${d.skipped_total} 行 · ${Object.entries(d.skipped || {}).map(([k, v]) => esc(k) + ' ' + v).join('、')}</span></div>` : ''}
        <div class="kv"><span class="k">标记「不计入收支」</span><span class="v">${d.exclude_stats_count} 行</span></div>
        ${d.refund_rows ? `<div class="kv"><span class="k">退款</span><span class="v">${d.refund_rows} 行 · ${money(d.refund_cents)}，导入时冲减原支出</span></div>` : ''}
        <div class="kv"><span class="k">含退款金额标记</span><span class="v">${d.refund_count} 行</span></div>

        ${d.source !== 'onewood' ? `<div class="split-note" style="border:1px solid var(--line);border-radius:10px;margin-top:14px">
          <span style="font-size:13px">⚠️</span>
          <div>如果同一时间段已经从别的渠道导入过，同一笔消费会被重复统计。建议只保留一边，或先删掉另一边的同期记录。</div>
        </div>` : ''}

        <div style="margin:16px 0 8px;font-size:11.5px;color:var(--muted)">导入方式</div>
        <div class="radio-row">
          <div class="radio-card ${state.importMode === 'merge' ? 'sel' : ''}" data-mode="merge">
            <strong>合并导入</strong><span>保留现有数据，按行去重（推荐）</span></div>
          <div class="radio-card ${state.importMode === 'replace' ? 'sel' : ''}" data-mode="replace">
            <strong>清空后导入</strong><span>会删除现有全部账目</span></div>
        </div>

        <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:18px">
          <button class="btn primary" id="do-import">导入 ${d.total} 行</button>
        </div>
      </div>
    </div>`;

  box.querySelectorAll('.radio-card').forEach((card) => {
    card.onclick = () => {
      state.importMode = card.dataset.mode;
      box.querySelectorAll('.radio-card').forEach((c) => c.classList.toggle('sel', c === card));
    };
  });
  box.querySelector('#clear-preview').onclick = () => { state.importPreview = null; box.innerHTML = ''; };
  box.querySelector('#do-import').onclick = doImport;
}

async function doImport() {
  const d = state.importPreview;
  if (!d) return;
  if (state.importMode === 'replace' && !(await uiConfirm('这会清空现有全部账目，确定吗？', { danger: true, okText: '清空并导入' }))) return;
  const btn = $('#do-import');
  btn.disabled = true;
  btn.textContent = '导入中…';
  try {
    let res;
    if (d._path) {
      res = await post('/import/path', { path: d._path, mode: state.importMode });
    } else {
      const buf = await d._file.arrayBuffer();
      res = await rawPost('/import?filename=' + encodeURIComponent(d._file.name) + '&mode=' + state.importMode, buf);
      invalidateCache();
    }
    toast(`导入完成：新增 ${res.imported} 笔，跳过 ${res.skipped} 笔`);
    state.importPreview = null;
    $('#import-preview').innerHTML = `
      <div class="card"><div class="card-body" style="text-align:center;padding:34px">
        <div style="font-size:30px">✅</div>
        <div style="font-size:16px;font-weight:650;margin:8px 0 4px">导入完成</div>
        <div style="font-size:12px;color:var(--muted)">新增 ${res.imported} 笔 · 跳过 ${res.skipped} 笔${res.auto_work ? ' · 其中 ' + res.auto_work + ' 笔标为报销' : ''}${res.fixed_rows ? ' · ' + res.fixed_rows + ' 笔不计日常' : ''}${res.work_rows ? ' · 含报销记录 ' + res.work_rows + ' 条' : ''}${res.refunds ? ' · 退款 ' + res.refunds + ' 笔已冲减' : ''}${res.unmatched_refunds ? ' · ' + res.unmatched_refunds + ' 笔退款未匹配' : ''}${res.source === 'alipay' ? ' · 来自支付宝' : res.source === 'wechat' ? ' · 来自微信支付' : ''}</div>
        <div style="margin-top:16px;display:flex;gap:8px;justify-content:center">
          ${res.batch_id ? '<button class="btn danger" id="undo-this-import">撤销本次导入</button>' : ''}
          <a class="btn" href="#/overview">去看概览</a>
          <a class="btn primary" href="#/ledger">打开流水</a>
        </div>
      </div></div>`;
    const undoThis = $('#undo-this-import');
    if (undoThis) {
      undoThis.onclick = async () => {
        if (await undoImportBatch(res.batch_id, res.imported, d.filename)) renderImport();
      };
    }
    await reloadMeta();
    state.month = state.meta.months[0] || currentMonth();
    state.monthBeforeSearch = state.month;
    setSideCount();
  } catch (e) {
    toast(e.message);
    btn.disabled = false;
    btn.textContent = '重试';
  }
}

export async function renderImport() {
  const el = $('#view-import');
  const task = beginViewTask('import');
  let suggestions = [], imports = [];
  try {
    const [sg, im] = await Promise.all([
      cachedGet('/import/suggestions', { signal: task.signal }),
      cachedGet('/imports', { signal: task.signal }).catch(() => ({ items: [] })),
    ]);
    if (!task.isCurrent()) return;
    suggestions = sg.files;
    imports = im.items || [];
  } catch (e) {
    if (e.name === 'AbortError' || !task.isCurrent()) return;
  }

  el.innerHTML = `
    <div class="page-head">
      <div>
        <h1 class="page-title">导入</h1>
        <div class="page-sub">支持支付宝、微信支付账单、第三方记账 App 导出（.xlsx / .csv），以及恢复 .db 数据库备份</div>
      </div>
    </div>

    <div class="dropzone" id="dropzone">
      <svg viewBox="0 0 24 24"><path d="M12 16V4"/><path d="m7 9 5-5 5 5"/><path d="M4 15v3a3 3 0 0 0 3 3h10a3 3 0 0 0 3-3v-3"/></svg>
      <div class="big">把账单或 .db 备份拖进来</div>
      <div class="hint">或 <button class="btn sm" id="pick-file" style="margin-top:8px">选择文件</button>　·　支付宝 / 微信：账单 → 导出；其他记账 App：设置 → 导出账单；恢复：选 .db 备份</div>
      <input type="file" id="file-input" accept=".xlsx,.csv,.db,.sqlite,.sqlite3" hidden>
    </div>

    ${imports.length ? `
      <div class="card" style="margin-top:14px">
        <div class="card-head"><div class="card-title">最近导入</div>
          <div class="card-sub">撤回会删除整批账目</div></div>
        <div class="card-body" style="padding-top:2px;padding-bottom:2px">
          ${imports.map((b) => `<div class="mini-row">
            <div class="mini-icon">📥</div>
            <div class="mini-main">
              <div class="mini-title">${esc(b.filename || '导入记录')}</div>
              <div class="mini-sub">${esc(sourceLabel(b.source))} · ${esc(b.created_at.slice(0, 16).replace('T', ' '))} · 导入 ${b.imported} 笔${b.refunds ? ' · 退款 ' + b.refunds + ' 笔' : ''}${b.remaining !== b.imported ? ' · 现存 ' + b.remaining : ''}</div>
            </div>
            <button class="btn sm ghost" data-undo-import="${b.id}">撤回</button>
          </div>`).join('')}
        </div>
      </div>` : ''}

    ${suggestions.length ? `
      <div class="card" style="margin-top:14px">
        <div class="card-head"><div class="card-title">本机找到的导出文件</div>
          <div class="card-sub">点击直接预览</div></div>
        <div class="card-body" style="padding-top:8px">
          ${suggestions.map((p) => `<div class="mini-row" data-path="${esc(p)}" style="cursor:pointer">
            <div class="mini-icon">📄</div>
            <div class="mini-main"><div class="mini-title">${esc(p.split('/').pop())}</div>
              <div class="mini-sub">${esc(p)}</div></div>
            <span class="card-link">预览 →</span>
          </div>`).join('')}
        </div>
      </div>` : ''}

    <div id="import-preview" style="margin-top:14px"></div>
  `;

  const dz = el.querySelector('#dropzone');
  const input = el.querySelector('#file-input');
  el.querySelector('#pick-file').onclick = () => input.click();
  input.onchange = () => { if (input.files[0]) handleFile(input.files[0]); };
  ['dragenter', 'dragover'].forEach((ev) => dz.addEventListener(ev, (e) => {
    e.preventDefault(); dz.classList.add('over');
  }));
  ['dragleave', 'drop'].forEach((ev) => dz.addEventListener(ev, (e) => {
    e.preventDefault(); dz.classList.remove('over');
  }));
  dz.addEventListener('drop', (e) => {
    const f = e.dataTransfer.files[0];
    if (f) handleFile(f);
  });
  el.querySelectorAll('[data-path]').forEach((row) => {
    row.onclick = () => previewFromPath(row.dataset.path);
  });
  el.querySelectorAll('[data-undo-import]').forEach((btn) => {
    btn.onclick = async () => {
      const b = imports.find((x) => x.id === btn.dataset.undoImport);
      if (b && await undoImportBatch(b.id, b.remaining, b.filename)) renderImport();
    };
  });
}
