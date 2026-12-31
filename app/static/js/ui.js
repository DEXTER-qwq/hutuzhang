/* 糊涂账 — zero-leak UI primitives: rAF tooltips, keyboard Select, DatePicker, Modal, Dialog */

import { $, esc, todayISO, WEEK } from './utils.js';

/* ------------------------------------------------------------------ GPU-composited rAF chart tooltips */

export function setupChartTips() {
  const tip = document.createElement('div');
  tip.className = 'chart-tip';
  document.body.appendChild(tip);

  let current = null;
  let tipW = 0;
  let tipH = 0;
  let pendingX = 0;
  let pendingY = 0;
  let rafId = 0;

  const paintPos = () => {
    rafId = 0;
    if (!current) return;
    const pad = 14;
    let x = pendingX + pad;
    let y = pendingY + pad;
    if (x + tipW > window.innerWidth - 10) x = pendingX - tipW - pad;
    if (y + tipH > window.innerHeight - 10) y = pendingY - tipH - pad;
    if (x < 8) x = 8;
    if (y < 8) y = 8;
    tip.style.transform = `translate3d(${x | 0}px, ${y | 0}px, 0)`;
  };

  document.addEventListener('mousemove', (e) => {
    const el = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
    if (!el) {
      if (current) {
        tip.classList.remove('show');
        current = null;
      }
      return;
    }
    if (current !== el) {
      current = el;
      tip.textContent = el.getAttribute('data-tip');
      tip.classList.add('show');
      // Measure ONLY when tooltip content changes (0 forced reflows on subsequent mousemove pixels!)
      tipW = tip.offsetWidth;
      tipH = tip.offsetHeight;
    }
    pendingX = e.clientX;
    pendingY = e.clientY;
    if (!rafId) rafId = requestAnimationFrame(paintPos);
  }, { passive: true });

  document.addEventListener('mouseleave', () => {
    tip.classList.remove('show');
    current = null;
  });
}

/* ------------------------------------------------------------------ custom Select (zero MutationObserver leaks + full keyboard nav) */

let activeSelectMenu = null;

export function hasActiveSelectMenu() {
  return !!activeSelectMenu;
}

export function closeSelectMenu() {
  if (!activeSelectMenu) return;
  const { menu, cleanup } = activeSelectMenu;
  activeSelectMenu = null;
  cleanup();
  menu.remove();
}

function openSelectMenu(sel, btn) {
  closeSelectMenu();
  const menu = document.createElement('div');
  menu.className = 'select-menu';
  menu.setAttribute('role', 'listbox');

  const rows = [];
  const addOption = (opt) => {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'select-opt' + (opt.selected ? ' sel' : '');
    row.disabled = opt.disabled;
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', opt.selected ? 'true' : 'false');
    const check = document.createElement('span');
    check.className = 'check';
    check.textContent = opt.selected ? '✓' : '';
    const label = document.createElement('span');
    label.textContent = opt.textContent || opt.value || '未命名';
    row.append(check, label);
    row.onclick = () => {
      sel.value = opt.value;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      closeSelectMenu();
      btn.focus();
    };
    menu.appendChild(row);
    if (!opt.disabled) rows.push(row);
  };

  for (const child of sel.children) {
    if (child.tagName === 'OPTGROUP') {
      if (child.label) {
        const head = document.createElement('div');
        head.className = 'select-group';
        head.textContent = child.label;
        menu.appendChild(head);
      }
      for (const opt of child.children) if (opt.tagName === 'OPTION') addOption(opt);
    } else if (child.tagName === 'OPTION') {
      addOption(child);
    }
  }
  if (!menu.children.length) {
    const empty = document.createElement('div');
    empty.className = 'select-group';
    empty.textContent = '没有选项';
    menu.appendChild(empty);
  }

  document.body.appendChild(menu);
  const r = btn.getBoundingClientRect();
  const width = Math.min(Math.max(r.width, 180), window.innerWidth - 16);
  menu.style.width = width + 'px';
  menu.style.left = Math.min(r.left, window.innerWidth - width - 8) + 'px';
  const selectedIdx = Math.max(0, rows.findIndex((el) => el.classList.contains('sel')));
  const selectedRow = rows[selectedIdx];
  if (selectedRow) menu.scrollTop = Math.max(0, selectedRow.offsetTop - 48);
  const h = menu.offsetHeight;
  menu.style.top = (r.bottom + 6 + h > window.innerHeight - 8)
    ? Math.max(8, r.top - h - 6) + 'px'
    : (r.bottom + 6) + 'px';

  let focusIdx = selectedIdx;
  if (rows[focusIdx]) rows[focusIdx].focus({ preventScroll: true });

  const ctrl = new AbortController();
  const { signal } = ctrl;

  document.addEventListener('mousedown', (ev) => {
    if (!menu.contains(ev.target) && ev.target !== btn) closeSelectMenu();
  }, { signal });

  window.addEventListener('scroll', (ev) => {
    if (ev.target === menu || menu.contains(ev.target)) return;
    closeSelectMenu();
  }, { capture: true, signal });

  window.addEventListener('resize', () => closeSelectMenu(), { signal });

  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      closeSelectMenu();
      btn.focus();
      return;
    }
    if (!rows.length) return;
    if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      focusIdx = (focusIdx + 1) % rows.length;
      rows[focusIdx].focus();
    } else if (ev.key === 'ArrowUp') {
      ev.preventDefault();
      focusIdx = (focusIdx - 1 + rows.length) % rows.length;
      rows[focusIdx].focus();
    } else if (ev.key === 'Home') {
      ev.preventDefault();
      focusIdx = 0;
      rows[focusIdx].focus();
    } else if (ev.key === 'End') {
      ev.preventDefault();
      focusIdx = rows.length - 1;
      rows[focusIdx].focus();
    } else if (ev.key === 'Tab') {
      closeSelectMenu();
    }
  }, { signal });

  activeSelectMenu = {
    menu,
    cleanup: () => ctrl.abort(),
  };
}

export function enhanceSelect(sel, signal) {
  if (!sel || sel.dataset.customSelect) return;
  if (sel.closest('.select-menu')) return;
  sel.dataset.customSelect = '1';
  sel.tabIndex = -1;

  const wrap = document.createElement('div');
  wrap.className = 'select-wrap';
  sel.parentNode.insertBefore(wrap, sel);
  wrap.appendChild(sel);

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'select select-btn';
  btn.setAttribute('aria-haspopup', 'listbox');
  wrap.appendChild(btn);

  const sync = () => {
    const opt = sel.options[sel.selectedIndex];
    btn.textContent = opt ? opt.textContent : '请选择';
    btn.disabled = sel.disabled;
  };
  sel._syncCustomSelect = sync;
  sel.addEventListener('change', sync, signal ? { signal } : undefined);
  sync();

  btn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    if (activeSelectMenu) { closeSelectMenu(); return; }
    openSelectMenu(sel, btn);
  }, signal ? { signal } : undefined);

  btn.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' || ev.key === ' ' || ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      ev.preventDefault();
      openSelectMenu(sel, btn);
    }
  }, signal ? { signal } : undefined);
}

export function syncSelect(sel) {
  if (sel && typeof sel._syncCustomSelect === 'function') sel._syncCustomSelect();
}

export function enhanceAllSelects(root = document, signal) {
  root.querySelectorAll('select').forEach((s) => enhanceSelect(s, signal));
}

/* ------------------------------------------------------------------ DatePicker (zero document listener leak) */

export function attachDatePicker(wrap, initial, opts = {}) {
  let value = initial ? initial.slice(0, 10) : '';
  let view = (value || todayISO()).slice(0, 7);
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'date-btn' + (opts.compact ? ' compact' : '');
  const cal = document.createElement('div');
  cal.className = 'cal';
  cal.hidden = true;
  wrap.append(btn, cal);

  const dateLabel = (iso) => {
    const [y, m, d] = iso.split('-').map(Number);
    return `${y}年${m}月${d}日 ${WEEK[new Date(y, m - 1, d).getDay()]}`;
  };
  const paint = () => {
    btn.textContent = value ? dateLabel(value) : '全部日期';
    btn.classList.toggle('empty', !value);
  };

  let outsideCtrl = null;
  const closeCal = () => {
    cal.hidden = true;
    if (outsideCtrl) {
      outsideCtrl.abort();
      outsideCtrl = null;
    }
  };

  if (opts.signal) {
    opts.signal.addEventListener('abort', closeCal, { once: true });
  }

  function render() {
    const [y, m] = view.split('-').map(Number);
    const offset = (new Date(y, m - 1, 1).getDay() + 6) % 7;
    const start = new Date(y, m - 1, 1 - offset);
    const today = todayISO();
    let cells = ['一', '二', '三', '四', '五', '六', '日']
      .map((d) => `<div class="cal-dow">${d}</div>`).join('');
    for (let i = 0; i < 42; i++) {
      const dt = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
      const iso = dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0') + '-' +
        String(dt.getDate()).padStart(2, '0');
      const cls = [
        'cal-day',
        dt.getMonth() !== m - 1 ? 'out' : '',
        iso === today ? 'today' : '',
        iso === value ? 'sel' : '',
      ].filter(Boolean).join(' ');
      cells += `<button type="button" class="${cls}" data-d="${iso}">${dt.getDate()}</button>`;
    }
    cal.innerHTML = `
      <div class="cal-head">
        <button type="button" data-nav="-1">‹</button><span>${y}年${m}月</span>
        <button type="button" data-nav="1">›</button>
      </div>
      <div class="cal-grid">${cells}</div>
      <div class="cal-foot">
        <button type="button" data-today>今天</button>
        ${opts.allowClear ? '<button type="button" data-clear>整月</button>' : ''}
      </div>`;
    cal.querySelectorAll('[data-d]').forEach((el) => {
      el.onclick = () => {
        value = el.dataset.d;
        view = value.slice(0, 7);
        paint();
        closeCal();
        if (opts.onChange) opts.onChange(value);
      };
    });
    cal.querySelectorAll('[data-nav]').forEach((el) => {
      el.onclick = () => {
        const [yy, mm] = view.split('-').map(Number);
        const dt = new Date(yy, mm - 1 + Number(el.dataset.nav), 1);
        view = dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0');
        render();
      };
    });
    cal.querySelector('[data-today]').onclick = () => {
      value = todayISO();
      view = value.slice(0, 7);
      paint();
      closeCal();
      if (opts.onChange) opts.onChange(value);
    };
    const clear = cal.querySelector('[data-clear]');
    if (clear) {
      clear.onclick = () => {
        value = '';
        view = todayISO().slice(0, 7);
        paint();
        closeCal();
        if (opts.onChange) opts.onChange('');
      };
    }
  }

  btn.onclick = (e) => {
    e.stopPropagation();
    if (!cal.hidden) {
      closeCal();
      return;
    }
    cal.hidden = false;
    view = (value || todayISO()).slice(0, 7);
    render();
    // Attach outside-click listener ONLY while calendar is open (0 leaked listeners!).
    outsideCtrl = new AbortController();
    document.addEventListener('mousedown', (ev) => {
      if (!wrap.contains(ev.target)) closeCal();
    }, { signal: outsideCtrl.signal });
  };
  cal.onmousedown = (e) => e.stopPropagation();
  paint();
  return {
    get: () => value,
    set: (next) => {
      value = next ? String(next).slice(0, 10) : '';
      view = (value || todayISO()).slice(0, 7);
      paint();
    },
    close: closeCal,
  };
}

/* ------------------------------------------------------------------ Modal & Dialog */

let modalCloseHandler = null;
let modalController = null;

export function openModal(inner, onClose) {
  closeSelectMenu();
  closeDrawer();
  if (modalController) modalController.abort();
  modalController = new AbortController();
  const { signal } = modalController;

  const root = $('#modal-root');
  root.innerHTML = `<div class="modal-backdrop"><div class="modal">${inner}</div></div>`;
  modalCloseHandler = onClose || null;
  const backdrop = root.querySelector('.modal-backdrop');
  backdrop.addEventListener('mousedown', (e) => {
    if (e.target === backdrop) closeModal(null);
  }, { signal });
  root.querySelectorAll('[data-close]').forEach((b) => {
    b.onclick = () => closeModal(null);
  });
  const modal = root.querySelector('.modal');
  modal._signal = signal;
  enhanceAllSelects(modal, signal);
  return modal;
}

export function closeModal(value = null) {
  if (!modalController) return false;
  closeSelectMenu();
  modalController.abort();
  modalController = null;
  const cb = modalCloseHandler;
  modalCloseHandler = null;
  const root = $('#modal-root');
  if (root) root.innerHTML = '';
  if (cb) cb(value);
  return true;
}

/* ------------------------------------------------------------------ Slide-over Drawer */

let drawerCloseHandler = null;
let drawerController = null;

export function hasOpenDrawer() {
  return !!drawerController;
}

export function openDrawer(inner, onClose) {
  closeSelectMenu();
  closeModal();
  if (drawerController) drawerController.abort();
  drawerController = new AbortController();
  const { signal } = drawerController;

  const root = $('#drawer-root');
  root.innerHTML = `<div class="drawer-backdrop"><aside class="drawer">${inner}</aside></div>`;
  drawerCloseHandler = onClose || null;
  const backdrop = root.querySelector('.drawer-backdrop');
  backdrop.addEventListener('mousedown', (e) => {
    if (e.target === backdrop) closeDrawer(null);
  }, { signal });
  root.querySelectorAll('[data-close]').forEach((b) => {
    b.onclick = () => closeDrawer(null);
  });
  const drawer = root.querySelector('.drawer');
  drawer._signal = signal;
  enhanceAllSelects(drawer, signal);
  return drawer;
}

export function closeDrawer(value = null) {
  if (!drawerController) return false;
  closeSelectMenu();
  drawerController.abort();
  drawerController = null;
  const cb = drawerCloseHandler;
  drawerCloseHandler = null;
  const root = $('#drawer-root');
  if (root) root.innerHTML = '';
  if (cb) cb(value);
  return true;
}

let dialogState = null;

export function closeDialog(value = null) {
  if (!dialogState) return false;
  const st = dialogState;
  dialogState = null;
  st.root.innerHTML = '';
  st.resolve(value);
  return true;
}

function openDialog(inner) {
  const root = $('#dialog-root');
  root.innerHTML = `<div class="modal-backdrop dialog-backdrop"><div class="modal dialog">${inner}</div></div>`;
  return root.querySelector('.modal');
}

export function uiConfirm(message, opts = {}) {
  return new Promise((resolve) => {
    const m = openDialog(`
      <div class="modal-head"><h3>${esc(opts.title || '确认')}</h3>
        <button class="icon-btn" data-act="cancel">✕</button></div>
      <div class="modal-body">
        <div class="dialog-text">${esc(message)}</div>
      </div>
      <div class="modal-foot">
        <button class="btn" data-act="cancel">取消</button>
        <button class="btn ${opts.danger ? 'danger' : 'primary'}" data-act="ok">${esc(opts.okText || '确定')}</button>
      </div>`);
    const root = $('#dialog-root');
    dialogState = { root, resolve: (v) => resolve(v === true) };
    root.querySelector('.dialog-backdrop').addEventListener('mousedown', (e) => {
      if (e.target === e.currentTarget) closeDialog(false);
    });
    m.querySelectorAll('[data-act="cancel"]').forEach((b) => { b.onclick = () => closeDialog(false); });
    m.querySelector('[data-act="ok"]').onclick = () => closeDialog(true);
  });
}

export function uiPrompt(message, defaultValue = '', opts = {}) {
  return new Promise((resolve) => {
    const m = openDialog(`
      <div class="modal-head"><h3>${esc(opts.title || '请输入')}</h3>
        <button class="icon-btn" data-act="cancel">✕</button></div>
      <div class="modal-body">
        <div class="dialog-text">${esc(message)}</div>
        <div class="field"><input type="text" id="dlg-input" value="${esc(defaultValue)}"></div>
      </div>
      <div class="modal-foot">
        <button class="btn" data-act="cancel">取消</button>
        <button class="btn primary" data-act="ok">${esc(opts.okText || '确定')}</button>
      </div>`);
    const root = $('#dialog-root');
    const input = m.querySelector('#dlg-input');
    dialogState = {
      root,
      resolve: (v) => resolve(v === true && input ? input.value.trim() : null),
    };
    root.querySelector('.dialog-backdrop').addEventListener('mousedown', (e) => {
      if (e.target === e.currentTarget) closeDialog(false);
    });
    setTimeout(() => { input.focus(); input.select(); }, 50);
    m.querySelectorAll('[data-act="cancel"]').forEach((b) => { b.onclick = () => closeDialog(false); });
    m.querySelector('[data-act="ok"]').onclick = () => closeDialog(true);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') closeDialog(true); });
  });
}
