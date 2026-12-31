/* 糊涂账 — grouped virtual scroll list engine (120fps, constant ~35 visible rows) */

const OVERSCAN = 12;

/**
 * Virtualizes heterogeneous fixed-height rows inside an external scroll container (`.views`).
 * Supports month separators, day headers, and entry rows with O(log N) viewport slicing
 * and zero O(N^2) innerHTML rebuilds on infinite scroll or selection updates.
 */
export class GroupedVirtualList {
  constructor({ scroller, container, renderRow, onNearEnd, signal }) {
    this.scroller = scroller;
    this.container = container;
    this.renderRow = renderRow;
    this.onNearEnd = onNearEnd;

    this.rows = [];
    this.offsets = new Float64Array(0);
    this.totalHeight = 0;
    this.lastRangeKey = '';
    this.rafId = 0;
    this.containerTopInScroller = 0;

    this.spacer = document.createElement('div');
    this.spacer.className = 'vlist-spacer';
    this.viewport = document.createElement('div');
    this.viewport.className = 'vlist-viewport';
    this.spacer.appendChild(this.viewport);
    this.container.innerHTML = '';
    this.container.appendChild(this.spacer);

    this._ctrl = new AbortController();
    const sig = this._ctrl.signal;
    if (signal) {
      signal.addEventListener('abort', () => this.destroy(), { once: true });
    }

    const schedule = () => {
      if (!this.rafId) {
        this.rafId = requestAnimationFrame(() => {
          this.rafId = 0;
          this.paint(false);
        });
      }
    };

    this.scroller.addEventListener('scroll', schedule, { passive: true, signal: sig });
    window.addEventListener('resize', () => {
      this._measureTop();
      this.lastRangeKey = '';
      schedule();
    }, { passive: true, signal: sig });

    this._measureTop();
  }

  _measureTop() {
    if (!this.container.isConnected || !this.scroller.isConnected) return;
    const scRect = this.scroller.getBoundingClientRect();
    const cRect = this.container.getBoundingClientRect();
    this.containerTopInScroller = (cRect.top - scRect.top) + this.scroller.scrollTop;
  }

  setRows(rows) {
    this.rows = rows;
    const n = rows.length;
    const offsets = new Float64Array(n + 1);
    let y = 0;
    for (let i = 0; i < n; i++) {
      offsets[i] = y;
      y += rows[i].h;
    }
    offsets[n] = y;
    this.offsets = offsets;
    this.totalHeight = y;
    this.spacer.style.height = y + 'px';
    this._measureTop();
    this.lastRangeKey = '';
    this.paint(true);
  }

  _findIndex(y) {
    let lo = 0;
    let hi = this.rows.length;
    const off = this.offsets;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (off[mid + 1] <= y) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  paint(force = false) {
    const n = this.rows.length;
    if (!n) {
      this.viewport.innerHTML = '';
      this.lastRangeKey = '';
      return;
    }

    const scrollTop = this.scroller.scrollTop;
    const viewH = this.scroller.clientHeight || 800;
    const relTop = Math.max(0, scrollTop - this.containerTopInScroller);
    const relBottom = relTop + viewH;

    const first = Math.max(0, this._findIndex(relTop) - OVERSCAN);
    const last = Math.min(n - 1, this._findIndex(relBottom) + OVERSCAN);
    const rangeKey = `${first}:${last}:${n}`;

    if (force || rangeKey !== this.lastRangeKey) {
      this.lastRangeKey = rangeKey;
      const topY = this.offsets[first];
      let html = '';
      for (let i = first; i <= last; i++) {
        html += this.renderRow(this.rows[i]);
      }
      this.viewport.style.transform = `translate3d(0, ${topY}px, 0)`;
      this.viewport.innerHTML = html;
    }

    if (this.onNearEnd && relBottom >= this.totalHeight - 480) {
      this.onNearEnd();
    }
  }

  /** Fast O(visible) selection toggle with 0 DOM rebuilds. */
  syncSelection(selectionSet) {
    const nodes = this.viewport.querySelectorAll('.entry[data-id]');
    for (let i = 0; i < nodes.length; i++) {
      const el = nodes[i];
      el.classList.toggle('checked', selectionSet.has(Number(el.dataset.id)));
    }
  }

  destroy() {
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    this._ctrl.abort();
  }
}
