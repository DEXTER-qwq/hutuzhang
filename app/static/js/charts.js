/* 糊涂账 — Interactive SVG Charts 2.0 (dynamic domain, monotone gradient spline, bidirectional donut, zero-reflow) */

import { esc, fmt, money } from './utils.js';

let _gradSeq = 0;

export function niceMax(v) {
  if (v <= 0) return 100;
  const mag = Math.pow(10, Math.floor(Math.log10(v)));
  const n = v / mag;
  const steps = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
  const step = steps.find((s) => n <= s + 1e-9) || 10;
  return step * mag;
}

/** Fritsch–Carlson monotone cubic Hermite spline (strictly bounded, zero overshoot). */
function monotonePath(pts) {
  const n = pts.length;
  if (n === 0) return '';
  if (n === 1) return `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
  if (n === 2) return `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)} L ${pts[1].x.toFixed(1)} ${pts[1].y.toFixed(1)}`;

  const dx = new Float64Array(n - 1);
  const sec = new Float64Array(n - 1);
  for (let i = 0; i < n - 1; i++) {
    dx[i] = pts[i + 1].x - pts[i].x;
    sec[i] = dx[i] !== 0 ? (pts[i + 1].y - pts[i].y) / dx[i] : 0;
  }

  const m = new Float64Array(n);
  m[0] = sec[0];
  m[n - 1] = sec[n - 2];
  for (let i = 1; i < n - 1; i++) {
    if (sec[i - 1] * sec[i] <= 0) {
      m[i] = 0;
    } else {
      m[i] = (sec[i - 1] + sec[i]) / 2;
    }
  }

  // Enforce strict monotonicity (Fritsch–Carlson alpha/beta circle constraint)
  for (let i = 0; i < n - 1; i++) {
    if (Math.abs(sec[i]) < 1e-9) {
      m[i] = 0;
      m[i + 1] = 0;
    } else {
      const a = m[i] / sec[i];
      const b = m[i + 1] / sec[i];
      const h = Math.hypot(a, b);
      if (h > 3) {
        const tau = 3 / h;
        m[i] = tau * a * sec[i];
        m[i + 1] = tau * b * sec[i];
      }
    }
  }

  let d = `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
  for (let i = 0; i < n - 1; i++) {
    const h = dx[i] / 3;
    const c1x = pts[i].x + h;
    const c1y = pts[i].y + m[i] * h;
    const c2x = pts[i + 1].x - h;
    const c2y = pts[i + 1].y - m[i + 1] * h;
    d += ` C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${pts[i + 1].x.toFixed(1)} ${pts[i + 1].y.toFixed(1)}`;
  }
  return d;
}

/** Compact inline sparkline for Overview hero KPI card. */
export function sparklineSvg(values, color = 'var(--accent)') {
  if (!values || values.length < 2) return '';
  const W = 92, H = 26, pad = 3;
  const max = Math.max(...values);
  const min = Math.min(...values);
  const span = max - min || 1;
  const pts = values.map((v, i) => ({
    x: pad + ((W - pad * 2) * i) / (values.length - 1),
    y: pad + (H - pad * 2) * (1 - (v - min) / span),
  }));
  const path = monotonePath(pts);
  const gid = 'spg-' + (++_gradSeq);
  const area = `${path} L ${pts[pts.length - 1].x.toFixed(1)} ${H} L ${pts[0].x.toFixed(1)} ${H} Z`;
  const last = pts[pts.length - 1];
  return `<svg class="sparkline" viewBox="0 0 ${W} ${H}" aria-hidden="true">
    <defs>
      <linearGradient id="${gid}" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="${color}" stop-opacity="0.22"/>
        <stop offset="100%" stop-color="${color}" stop-opacity="0"/>
      </linearGradient>
    </defs>
    <path d="${area}" fill="url(#${gid})" stroke="none"/>
    <path d="${path}" fill="none" stroke="${color}" stroke-width="1.65" stroke-linecap="round"/>
    <circle cx="${last.x.toFixed(1)}" cy="${last.y.toFixed(1)}" r="2.3" fill="${color}"/>
  </svg>`;
}

export function trendChart(trend, activeMonth = '') {
  const W = 720, H = 208, pl = 42, pr = 10, pt = 14, pb = 26;
  const vals = trend.map((t) => (t.personal_cents + (t.nobudget_cents || 0)
    + (t.fixed_cents || 0) + t.work_cents) / 100);
  const top = niceMax(Math.max(...vals, 0));
  const iw = W - pl - pr, ih = H - pt - pb;
  const bw = iw / trend.length;
  const barW = Math.min(26, bw * 0.52);

  let grid = '';
  for (let i = 0; i <= 2; i++) {
    const y = pt + ih - (ih * i) / 2;
    const v = (top * i) / 2;
    grid += `<line class="grid-line" x1="${pl}" y1="${y}" x2="${W - pr}" y2="${y}"/>`;
    grid += `<text class="axis-text" x="${pl - 8}" y="${y + 3}" text-anchor="end">${v >= 1000 ? (v / 1000).toFixed(v % 1000 ? 1 : 0) + 'k' : v.toFixed(0)}</text>`;
  }

  let bars = '';
  trend.forEach((t, i) => {
    const x = pl + i * bw + (bw - barW) / 2;
    const p = t.personal_cents / 100, n = (t.nobudget_cents || 0) / 100;
    const w = t.work_cents / 100, f = (t.fixed_cents || 0) / 100;
    const hp = (p / top) * ih, hn = (n / top) * ih;
    const hw = (w / top) * ih, hf = (f / top) * ih;
    const yp = pt + ih - hp, yn = yp - hn, yw = yn - hw, yf = yw - hf;
    const label = t.month.slice(5) + '月';
    const isSel = activeMonth && t.month === activeMonth;
    const showLabel = i % 2 === 0 || i === trend.length - 1 || isSel;
    const totalCents = t.personal_cents + (t.nobudget_cents || 0) + t.work_cents + (t.fixed_cents || 0);
    const tipText = `${t.month.slice(0, 4)}年${Number(t.month.slice(5))}月 · 共 ¥${fmt(totalCents)}\n日常 ¥${fmt(t.personal_cents)} · 不计预算 ¥${fmt(t.nobudget_cents || 0)}\n报销 ¥${fmt(t.work_cents)} · 固定 ¥${fmt(t.fixed_cents || 0)}`;
    bars += `<g class="bar-group${isSel ? ' is-current' : ''}" data-month="${t.month}">
      <rect class="bar-hover-bg" x="${x - 5}" y="${pt}" width="${barW + 10}" height="${ih}" rx="6" data-tip="${esc(tipText)}" data-month="${t.month}"/>
      <g class="bar-rise" style="transform-origin:${(x + barW / 2).toFixed(1)}px ${(pt + ih).toFixed(1)}px;animation-delay:${i * 18}ms">
        ${hp > 0 ? `<rect class="bar-seg" x="${x}" y="${yp}" width="${barW}" height="${Math.max(hp, 1.5)}" rx="${(hn > 0 || hw > 0 || hf > 0) ? 0 : 3.5}" fill="var(--accent)" data-tip="${esc(tipText)}" data-month="${t.month}"/>` : ''}
        ${hn > 0 ? `<rect class="bar-seg" x="${x}" y="${yn}" width="${barW}" height="${Math.max(hn, 1.5)}" rx="${(hw > 0 || hf > 0) ? 0 : 3.5}" fill="var(--nobudget)" data-tip="${esc(tipText)}" data-month="${t.month}"/>` : ''}
        ${hw > 0 ? `<rect class="bar-seg" x="${x}" y="${yw}" width="${barW}" height="${Math.max(hw, 1.5)}" rx="${hf > 0 ? 0 : 3.5}" fill="var(--work)" data-tip="${esc(tipText)}" data-month="${t.month}"/>` : ''}
        ${hf > 0 ? `<rect class="bar-seg" x="${x}" y="${yf}" width="${barW}" height="${Math.max(hf, 1.5)}" rx="3.5" fill="var(--fixed)" data-tip="${esc(tipText)}" data-month="${t.month}"/>` : ''}
      </g>
      <text class="axis-text${isSel ? ' active' : ''}" x="${x + barW / 2}" y="${pt + ih + 16}" text-anchor="middle">${showLabel ? label : ''}</text>
    </g>`;
  });

  return `<svg class="trend-svg" viewBox="0 0 ${W} ${H}">${grid}${bars}</svg>`;
}

export function donutChart(cats, total, opts = {}) {
  const r = 56, cx = 74, cy = 74, sw = 17;
  const C = 2 * Math.PI * r;
  let off = 0;
  const segs = cats.map((c, idx) => {
    const len = (c.amount_cents / (total || 1)) * C;
    const s = `<circle class="donut-seg" data-idx="${idx}" cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${esc(c.color || '#999')}"
      stroke-width="${sw}" stroke-dasharray="${Math.max(len - 1.5, 0)} ${C - Math.max(len - 1.5, 0)}"
      stroke-dashoffset="${-off}" transform="rotate(-90 ${cx} ${cy})" stroke-linecap="butt"
      data-tip="${esc(`${c.name}\n¥${fmt(c.amount_cents)} · ${Math.round(c.share * 100)}%`)}"
      data-cat-id="${c.id ?? ''}"></circle>`;
    off += len;
    return s;
  }).join('');

  const legend = cats.slice(0, 6).map((c, idx) => `
    <div class="legend-row" data-idx="${idx}" data-cat-id="${c.id ?? ''}" data-tip="${esc(`${c.name}\n¥${fmt(c.amount_cents)} · ${Math.round(c.share * 100)}%`)}">
      <span class="dot" style="background:${esc(c.color)}"></span>
      <span class="name">${esc(c.name)}</span>
      <span class="amt">${opts.showAmount ? money(c.amount_cents) : Math.round(c.share * 100) + '%'}</span>
    </div>`).join('');

  return `<div class="donut-wrap">
    <div class="donut-stage">
      <svg class="donut" viewBox="0 0 148 148">
        <circle cx="74" cy="74" r="${r}" fill="none" stroke="var(--soft)" stroke-width="${sw}"/>
        ${segs}
      </svg>
      <div class="donut-center-overlay">
        <div class="donut-center-label">合计</div>
        <div class="donut-center-val">${money(total)}</div>
        <div class="donut-center-pct"></div>
      </div>
    </div>
    <div class="legend">${legend}</div>
  </div>`;
}

/** Bidirectional hover link between donut SVG segments and legend rows + dynamic center readout. */
export function wireDonutChart(root, cats, total, signal) {
  if (!root || !cats || !cats.length) return;
  const wrap = root.querySelector('.donut-wrap');
  if (!wrap) return;
  const segs = Array.from(wrap.querySelectorAll('.donut-seg'));
  const rows = Array.from(wrap.querySelectorAll('.legend-row'));
  const lblEl = wrap.querySelector('.donut-center-label');
  const valEl = wrap.querySelector('.donut-center-val');
  const pctEl = wrap.querySelector('.donut-center-pct');
  const defaultVal = money(total);
  let activeIdx = -1;

  const setActive = (idx) => {
    if (idx === activeIdx) return;
    activeIdx = idx;
    const has = idx >= 0 && idx < cats.length;
    wrap.classList.toggle('has-focus', has);
    segs.forEach((s, i) => s.classList.toggle('focus', has && i === idx));
    rows.forEach((r, i) => r.classList.toggle('focus', has && i === idx));
    if (has) {
      const c = cats[idx];
      lblEl.textContent = c.name;
      valEl.textContent = money(c.amount_cents);
      pctEl.textContent = Math.round(c.share * 100) + '%';
    } else {
      lblEl.textContent = '合计';
      valEl.textContent = defaultVal;
      pctEl.textContent = '';
    }
  };

  wrap.addEventListener('mouseover', (e) => {
    const target = e.target.closest('[data-idx]');
    if (target) setActive(Number(target.dataset.idx));
  }, { passive: true, signal });

  wrap.addEventListener('mouseleave', () => setActive(-1), { passive: true, signal });
}

export function statsBarChart(series, metric, period, key) {
  const W = 900, H = 250, pl = 52, pr = 14, pt = 16, pb = 28;
  const vals = series.map((s) => (metric === 'income' ? s.income_cents : s.expense_cents) / 100);
  const max = niceMax(Math.max(...vals, 1));
  const iw = W - pl - pr, ih = H - pt - pb;
  const bw = iw / series.length;
  const barW = Math.min(30, bw * 0.55);
  const y = (v) => pt + ih - (v / max) * ih;

  let grid = '';
  for (let i = 0; i <= 2; i++) {
    const v = (max * i) / 2;
    const yy = y(v);
    grid += `<line class="grid-line" x1="${pl}" y1="${yy}" x2="${W - pr}" y2="${yy}"/>`;
    grid += `<text class="axis-text" x="${pl - 8}" y="${yy + 3}" text-anchor="end">${v >= 1000 ? (v / 1000).toFixed(1) + 'k' : v.toFixed(0)}</text>`;
  }

  const step = series.length > 15 ? 4 : 1;
  let bars = '';
  series.forEach((s, i) => {
    const v = vals[i];
    const x = pl + i * bw + (bw - barW) / 2;
    const h = (v / max) * ih;
    const color = metric === 'income' ? 'var(--reimb)' : 'var(--accent)';
    const showLabel = i % step === 0 || i === series.length - 1;
    const amount = metric === 'income' ? s.income_cents : s.expense_cents;
    const when = period === 'year' ? s.label : parseInt(s.label, 10) + '日';
    const tipText = `${when}\n${metric === 'income' ? '收入' : '支出'} ¥${fmt(amount)}`;
    const mm = String(i + 1).padStart(2, '0');
    const drill = period === 'year'
      ? `data-drill-month="${key}-${mm}"`
      : `data-drill-date="${key}-${mm}"`;
    bars += `<g class="bar-group">
      <rect class="bar-hover-bg" x="${pl + i * bw + 1}" y="${pt}" width="${Math.max(bw - 2, 4)}" height="${ih}" rx="5" data-tip="${esc(tipText)}" ${drill}/>
      ${v > 0 ? `<rect class="bar-seg bar-rise" style="transform-origin:${(x + barW / 2).toFixed(1)}px ${(pt + ih).toFixed(1)}px;animation-delay:${Math.min(i * 10, 180)}ms" x="${x}" y="${y(v)}" width="${barW}" height="${Math.max(h, 1.5)}" rx="3" fill="${color}" data-tip="${esc(tipText)}" ${drill}/>` : ''}
      ${showLabel ? `<text class="axis-text" x="${x + barW / 2}" y="${H - 8}" text-anchor="middle">${s.label}</text>` : ''}
    </g>`;
  });

  return `<svg class="trend-svg" viewBox="0 0 ${W} ${H}">${grid}${bars}</svg>`;
}

export function statsLineChart(points, period) {
  if (!points.length) return '<div class="empty">还没有资产数据</div>';
  const W = 900, H = 250, pl = 58, pr = 16, pt = 18, pb = 28;
  const vals = points.map((p) => p.net_cents / 100);
  let max = Math.max(...vals);
  let min = Math.min(...vals);
  if (max === min) {
    const padFlat = Math.max(Math.abs(max) * 0.1, 100);
    max += padFlat;
    min -= padFlat;
  } else {
    const pad = Math.max((max - min) * 0.14, 1);
    max += pad;
    min -= pad;
  }
  const iw = W - pl - pr, ih = H - pt - pb;
  const y = (v) => pt + ih - ((v - min) / (max - min)) * ih;
  const x = (i) => pl + (iw * i) / Math.max(points.length - 1, 1);
  const coords = vals.map((v, i) => ({ x: x(i), y: y(v) }));
  const line = monotonePath(coords);
  const baseY = (pt + ih).toFixed(1);
  const area = `${line} L ${coords[coords.length - 1].x.toFixed(1)} ${baseY} L ${coords[0].x.toFixed(1)} ${baseY} Z`;
  const gid = 'lg-asset-' + (++_gradSeq);

  let grid = '';
  for (let i = 0; i <= 2; i++) {
    const v = min + ((max - min) * i) / 2;
    const yy = y(v);
    grid += `<line class="grid-line" x1="${pl}" y1="${yy}" x2="${W - pr}" y2="${yy}"/>`;
    grid += `<text class="axis-text" x="${pl - 8}" y="${yy + 3}" text-anchor="end">${Math.abs(v) >= 1000 ? (v / 1000).toFixed(1) + 'k' : v.toFixed(0)}</text>`;
  }

  const step = points.length > 20 ? 4 : 1;
  let labels = '';
  points.forEach((p, i) => {
    if (i % step === 0 || i === points.length - 1) {
      const text = period === 'year' ? Number(p.date.slice(5, 7)) + '月' : String(Number(p.date.slice(8, 10)));
      labels += `<text class="axis-text" x="${x(i)}" y="${H - 8}" text-anchor="middle">${text}</text>`;
    }
  });

  const dots = points.map((p, i) => {
    const isLast = i === points.length - 1;
    if (!isLast && i > 0 && p.net_cents === points[i - 1].net_cents) return '';
    return `<circle cx="${coords[i].x.toFixed(1)}" cy="${coords[i].y.toFixed(1)}" r="${isLast ? 3.2 : 2.3}" fill="var(--accent)" stroke="var(--panel)" stroke-width="${isLast ? 1.8 : 0}" pointer-events="none"/>`;
  }).join('');

  return `<div class="line-chart" data-min="${min}" data-max="${max}">
    <svg class="trend-svg" viewBox="0 0 ${W} ${H}">
      <defs>
        <linearGradient id="${gid}" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="var(--accent)" stop-opacity="0.18"/>
          <stop offset="100%" stop-color="var(--accent)" stop-opacity="0.01"/>
        </linearGradient>
      </defs>
      ${grid}
      ${min < 0 && max > 0 ? `<line x1="${pl}" y1="${y(0)}" x2="${W - pr}" y2="${y(0)}" stroke="var(--line)" stroke-width="1.2"/>` : ''}
      <path d="${area}" fill="url(#${gid})" stroke="none"/>
      <path d="${line}" fill="none" stroke="var(--accent)" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
      ${dots}
      <g class="crosshair" style="display:none">
        <line x1="0" y1="${pt}" x2="0" y2="${pt + ih}" stroke="var(--faint)" stroke-dasharray="3 3"/>
        <circle class="cross-halo" r="9" fill="var(--accent)" opacity="0.16"/>
        <circle class="cross-dot" r="4.2" fill="var(--accent)" stroke="var(--panel)" stroke-width="2"/>
      </g>
      <rect class="hover-zone" x="${pl}" y="${pt}" width="${iw}" height="${ih}" fill="transparent" style="cursor:crosshair"/>
      ${labels}
    </svg>
    <div class="line-tip"></div>
  </div>`;
}

export function wireLineChart(container, points, period, signal) {
  if (!container || !points.length) return;
  const svg = container.querySelector('svg');
  const zone = svg.querySelector('.hover-zone');
  const cross = svg.querySelector('.crosshair');
  const line = cross.querySelector('line');
  const halo = cross.querySelector('.cross-halo');
  const dot = cross.querySelector('.cross-dot');
  const tip = container.querySelector('.line-tip');
  const W = 900, H = 250, pl = 58, pr = 16, pt = 18, pb = 28;
  const iw = W - pl - pr, ih = H - pt - pb;
  const vals = points.map((p) => p.net_cents / 100);
  const min = Number(container.dataset.min);
  const max = Number(container.dataset.max);
  const y = (v) => pt + ih - ((v - min) / (max - min)) * ih;
  const x = (i) => pl + (iw * i) / Math.max(points.length - 1, 1);

  let cachedRect = null;
  let lastIdx = -1;
  let pendingClientX = 0;
  let rafId = 0;

  const refreshRect = () => { cachedRect = svg.getBoundingClientRect(); };
  window.addEventListener('resize', () => { cachedRect = null; }, { passive: true, signal });

  const renderHover = () => {
    rafId = 0;
    if (!cachedRect) refreshRect();
    const rect = cachedRect;
    if (!rect || !rect.width) return;
    const vx = (pendingClientX - rect.left) * (W / rect.width);
    let idx = Math.round((vx - pl) / (iw / Math.max(points.length - 1, 1)));
    idx = Math.max(0, Math.min(points.length - 1, idx));
    if (idx === lastIdx) return;
    lastIdx = idx;

    const px = x(idx), py = y(vals[idx]);
    line.setAttribute('x1', px);
    line.setAttribute('x2', px);
    dot.setAttribute('cx', px);
    dot.setAttribute('cy', py);
    if (halo) {
      halo.setAttribute('cx', px);
      halo.setAttribute('cy', py);
    }
    cross.style.display = '';
    const p = points[idx];
    const prev = idx > 0 ? points[idx - 1] : null;
    const diff = prev ? p.net_cents - prev.net_cents : 0;
    const dateLabel = period === 'year'
      ? `${p.date.slice(0, 4)}年${Number(p.date.slice(5, 7))}月`
      : `${Number(p.date.slice(5, 7))}月${Number(p.date.slice(8, 10))}日`;
    const deltaStr = prev && diff !== 0
      ? `（${diff > 0 ? '+' : '−'}¥${fmt(Math.abs(diff))}）`
      : '';
    tip.textContent = `${dateLabel}\n净资产 ¥${fmt(p.net_cents)}${deltaStr}\n资产 ¥${fmt(p.assets_cents)} · 负债 ¥${fmt(p.liabilities_cents)}`;
    const tx = Math.max(76, Math.min(rect.width - 76, (px / W) * rect.width));
    const ty = (py / H) * rect.height;
    const flipDown = ty < 72;
    tip.style.transform = flipDown
      ? `translate3d(${tx}px, ${ty}px, 0) translate(-50%, 20%)`
      : `translate3d(${tx}px, ${ty}px, 0) translate(-50%, -120%)`;
    tip.classList.add('show');
  };

  zone.addEventListener('mouseenter', refreshRect, { passive: true, signal });
  zone.addEventListener('mousemove', (e) => {
    pendingClientX = e.clientX;
    if (!rafId) rafId = requestAnimationFrame(renderHover);
  }, { passive: true, signal });
  zone.addEventListener('mouseleave', () => {
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    lastIdx = -1;
    cross.style.display = 'none';
    tip.classList.remove('show');
  }, { passive: true, signal });
}

/** Dynamic-domain monthly net-change bar chart (no wasted 50% empty half when all months are positive!). */
export function changeChart(trend) {
  const W = 900, H = 220, pl = 56, pr = 14, pt = 16, pb = 30;
  const vals = trend.map((t) => t.change_cents / 100);
  const rawMax = Math.max(...vals, 0);
  const rawMin = Math.min(...vals, 0);

  let top = rawMax > 0 ? niceMax(rawMax * 1.1) : 0;
  let bottom = rawMin < 0 ? -niceMax(Math.abs(rawMin) * 1.1) : 0;
  if (top === 0 && bottom === 0) top = 100;

  const span = top - bottom;
  const iw = W - pl - pr, ih = H - pt - pb;
  const y = (v) => pt + ((top - v) / span) * ih;
  const bw = iw / trend.length;
  const barW = Math.min(32, bw * 0.52);
  const zero = y(0);

  // Build crisp 3-tick grid including exact 0 baseline
  const ticks = top > 0 && bottom < 0
    ? [top, 0, bottom]
    : top > 0
      ? [top, top / 2, 0]
      : [0, bottom / 2, bottom];

  let grid = '';
  for (const v of ticks) {
    const yy = y(v);
    const isZero = Math.abs(v) < 1e-6;
    grid += `<line class="${isZero ? 'zero-line' : 'grid-line'}" x1="${pl}" y1="${yy}" x2="${W - pr}" y2="${yy}"/>`;
    const lbl = isZero ? '0' : (Math.abs(v) >= 1000 ? (v / 1000).toFixed(v % 1000 ? 1 : 0) + 'k' : v.toFixed(0));
    grid += `<text class="axis-text" x="${pl - 8}" y="${yy + 3}" text-anchor="end">${lbl}</text>`;
  }

  let bars = '';
  trend.forEach((t, i) => {
    const v = t.change_cents / 100;
    const x = pl + i * bw + (bw - barW) / 2;
    const yy = y(v);
    const h = Math.abs(yy - zero);
    const color = v >= 0 ? 'var(--accent)' : 'var(--danger)';
    const isLast = i === trend.length - 1;
    const tipText = `${t.month.slice(0, 4)}年${Number(t.month.slice(5))}月\n净变化 ${v >= 0 ? '+' : '−'}¥${fmt(Math.abs(t.change_cents))}\n收入 ¥${fmt(t.income_cents)} · 支出 ¥${fmt(t.expense_cents)}`;
    bars += `<g class="bar-group${isLast ? ' is-current' : ''}">
      <rect class="bar-hover-bg" x="${x - 6}" y="${pt}" width="${barW + 12}" height="${ih}" rx="6" data-tip="${esc(tipText)}" data-month="${t.month}"/>
      ${h > 0 ? `<rect class="bar-seg bar-rise" style="transform-origin:${(x + barW / 2).toFixed(1)}px ${zero.toFixed(1)}px;animation-delay:${i * 18}ms" x="${x}" y="${Math.min(yy, zero)}" width="${barW}" height="${Math.max(h, 2)}" rx="3.5" fill="${color}" data-tip="${esc(tipText)}" data-month="${t.month}"/>` : ''}
      <text class="axis-text${isLast ? ' active' : ''}" x="${x + barW / 2}" y="${H - 8}" text-anchor="middle">${(i % 2 === 0 || isLast) ? t.month.slice(5) + '月' : ''}</text>
    </g>`;
  });

  return `<svg class="trend-svg" viewBox="0 0 ${W} ${H}">${grid}${bars}</svg>`;
}
