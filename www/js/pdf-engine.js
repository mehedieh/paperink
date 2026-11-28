// PDF engine: pdf.js renders pages exactly as published, with a selectable text layer.
let pdfjsPromise = null;
function pdfjs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import('../vendor/pdf.min.mjs').then((lib) => {
      lib.GlobalWorkerOptions.workerSrc = new URL('../vendor/pdf.worker.min.mjs', import.meta.url).href;
      return lib;
    });
  }
  return pdfjsPromise;
}

const DPR = () => Math.min(window.devicePixelRatio || 1, 3);

export class PdfEngine {
  constructor(host, ctx) {
    this.host = host;
    this.ctx = ctx;
    this.page = 0;
    this.zoom = 1;
    this.annotations = [];
    this.views = new Map(); // page index -> { el, canvas, text, overlay, rendered, scale }
    this.format = 'PDF';
    this.selection = null;
    this.flash = null;
  }

  async open(blob, locator) {
    const lib = await pdfjs();
    this.lib = lib;
    const data = new Uint8Array(await blob.arrayBuffer());
    try {
      this.task = lib.getDocument({ data, isEvalSupported: false });
      this.doc = await this.task.promise;
    } catch (e) {
      if (e && e.name === 'PasswordException') throw new Error('This PDF is password-protected. Password-protected PDFs are not supported yet.');
      throw new Error('This PDF could not be opened. It may be damaged.');
    }
    this.count = this.doc.numPages;
    const first = await this.doc.getPage(1);
    const vp = first.getViewport({ scale: 1 });
    this.baseSize = { w: vp.width, h: vp.height };
    this.sizes = new Array(this.count).fill(null);
    this.sizes[0] = this.baseSize;
    if (locator && locator.t === 'pdf') this.page = Math.max(0, Math.min(this.count - 1, locator.page || 0));
    this.outline = await this.loadOutline().catch(() => []);
    this.build();
    document.addEventListener('selectionchange', this.onSelChange = () => this.checkSelection());
    return {};
  }

  // ------------------------------------------------------------------ layout
  get layout() { return this.ctx.settings.pdfLayout; }

  build() {
    this.views.forEach((v) => v.cancel && v.cancel());
    this.views.clear();
    if (this.io) this.io.disconnect();
    const s = this.ctx.settings;
    this.host.replaceChildren();
    this.root = document.createElement('div');
    this.root.className = 'pdf-root ' + (this.layout === 'continuous' ? 'pdf-continuous' : 'pdf-paged');
    this.host.appendChild(this.root);
    this.applyTint();
    this.root.addEventListener('click', (e) => this.onClick(e));
    this.root.addEventListener('dblclick', (e) => { e.preventDefault(); this.setZoom(this.zoom > 1.05 ? 1 : 2, e); });
    this.root.addEventListener('wheel', (e) => this.onWheel(e), { passive: false });
    this.attachPinch();
    if (this.layout === 'continuous') {
      this.io = new IntersectionObserver((entries) => {
        for (const en of entries) {
          const i = +en.target.dataset.page;
          if (en.isIntersecting) this.renderPage(i); else this.unrender(i);
        }
      }, { root: this.root, rootMargin: '150% 0px' });
      for (let i = 0; i < this.count; i++) {
        const v = this.makeView(i);
        this.root.appendChild(v.el);
        this.io.observe(v.el);
      }
      this.sizeViews();
      requestAnimationFrame(() => this.scrollToPage(this.page, false));
      this.root.addEventListener('scroll', () => this.onScroll(), { passive: true });
    } else {
      this.stage = document.createElement('div');
      this.stage.className = 'pdf-stage';
      this.root.appendChild(this.stage);
      this.showPaged(this.page, 0);
    }
    void s;
  }

  applyTint() {
    const s = this.ctx.settings;
    this.root.dataset.tint = s.pdfTint ? (this.ctx.theme.dark ? 'dark' : (this.ctx.theme.id === 'white' ? 'none' : 'paper')) : 'none';
  }

  spreadOf(page) { return page === 0 ? [0] : [page % 2 === 1 ? page : page - 1, page % 2 === 1 ? page + 1 : page].filter((p) => p < this.count); }
  pagesFor(page) { return this.layout === 'spread' ? this.spreadOf(page) : [page]; }

  fitScale(i, availW, availH) {
    const sz = this.sizes[i] || this.baseSize;
    const fit = this.layout === 'spread' ? 'page' : this.ctx.settings.pdfFit;
    if (fit === 'actual') return 96 / 72;
    if (fit === 'width' || this.layout === 'continuous') return availW / sz.w;
    return Math.min(availW / sz.w, availH / sz.h);
  }

  available() {
    const r = this.host.getBoundingClientRect();
    const pad = 16;
    const n = this.layout === 'spread' ? 2 : 1;
    const maxW = this.layout === 'continuous' ? Math.min(r.width - pad * 2, 980) : r.width - pad * 2;
    return { w: Math.max(100, (maxW - (n - 1) * 8) / n), h: Math.max(100, r.height - pad * 2) };
  }

  makeView(i) {
    const el = document.createElement('div');
    el.className = 'pdf-page';
    el.dataset.page = i;
    el.setAttribute('aria-label', `Page ${i + 1}`);
    const canvas = document.createElement('canvas');
    const text = document.createElement('div');
    text.className = 'textLayer';
    const overlay = document.createElement('div');
    overlay.className = 'pdf-overlay';
    el.append(canvas, overlay, text);
    const v = { el, canvas, text, overlay, rendered: 0, task: null };
    this.views.set(i, v);
    return v;
  }

  sizeView(v, i, scale) {
    const sz = this.sizes[i] || this.baseSize;
    v.el.style.width = Math.floor(sz.w * scale) + 'px';
    v.el.style.height = Math.floor(sz.h * scale) + 'px';
    v.scale = scale;
  }

  sizeViews() {
    const a = this.available();
    for (const [i, v] of this.views) this.sizeView(v, i, this.fitScale(i, a.w, a.h) * this.zoom);
  }

  async renderPage(i) {
    const v = this.views.get(i);
    if (!v) return;
    const page = await this.doc.getPage(i + 1);
    const vp1 = page.getViewport({ scale: 1 });
    if (!this.sizes[i]) {
      this.sizes[i] = { w: vp1.width, h: vp1.height };
      const a = this.available();
      this.sizeView(v, i, this.fitScale(i, a.w, a.h) * this.zoom);
    }
    const scale = v.scale;
    if (v.rendered === scale) return;
    if (v.task) { try { v.task.cancel(); } catch (e) { /* ignore */ } }
    const vp = page.getViewport({ scale });
    const ratio = DPR();
    const c = v.canvas;
    c.width = Math.floor(vp.width * ratio);
    c.height = Math.floor(vp.height * ratio);
    c.style.width = Math.floor(vp.width) + 'px';
    c.style.height = Math.floor(vp.height) + 'px';
    const ctx2d = c.getContext('2d');
    v.task = page.render({ canvasContext: ctx2d, viewport: vp, transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : null });
    try {
      await v.task.promise;
    } catch (e) {
      return; // cancelled
    }
    v.rendered = scale;
    v.el.style.setProperty('--total-scale-factor', scale);
    v.el.style.setProperty('--scale-factor', scale);
    v.text.replaceChildren();
    try {
      const tl = new this.lib.TextLayer({ textContentSource: page.streamTextContent(), container: v.text, viewport: vp });
      await tl.render();
      v.hasText = v.text.textContent.trim().length > 0;
    } catch (e) { v.hasText = false; }
    this.drawOverlay(i);
    if (this.pendingFlash && this.pendingFlash.page === i) { const f = this.pendingFlash; this.pendingFlash = null; this.flashText(i, f.q, f.n); }
  }

  unrender(i) {
    const v = this.views.get(i);
    if (!v || !v.rendered) return;
    if (Math.abs(i - this.page) < 3) return;
    v.canvas.width = 0; v.canvas.height = 0;
    v.text.replaceChildren();
    v.rendered = 0;
  }

  showPaged(page, dir) {
    const pages = this.pagesFor(page);
    this.page = pages[0];
    const spread = document.createElement('div');
    spread.className = 'pdf-spread';
    const a = this.available();
    for (const i of pages) {
      const v = this.makeView(i);
      this.sizeView(v, i, this.fitScale(i, a.w, a.h) * this.zoom);
      spread.appendChild(v.el);
      this.renderPage(i);
    }
    const old = this.stage.querySelector('.pdf-spread:not(.leaving)');
    const turn = this.ctx.settings.eink || this.ctx.reduceMotion ? 'none' : this.ctx.settings.pageTurn;
    if (old && dir && turn !== 'none') {
      old.classList.add('leaving', turn === 'flip' ? (dir > 0 ? 'flip-next' : 'flip-prev') : (dir > 0 ? 'slide-next' : 'slide-prev'));
      spread.classList.add(turn === 'flip' ? 'under' : (dir > 0 ? 'enter-next' : 'enter-prev'));
      this.stage.insertBefore(spread, old);
      old.addEventListener('animationend', () => this.dropOld(old), { once: true });
      setTimeout(() => this.dropOld(old), 700);
    } else {
      this.stage.replaceChildren(spread);
      for (const [i] of this.views) if (!pages.includes(i)) this.views.delete(i);
    }
    this.stage.classList.toggle('zoomed', this.zoom > 1.01);
    this.ctx.on.position();
  }

  dropOld(old) {
    if (!old.isConnected) return;
    old.remove();
    const keep = this.pagesFor(this.page);
    for (const [i] of this.views) if (!keep.includes(i)) this.views.delete(i);
  }

  scrollToPage(i, smooth) {
    const v = this.views.get(i);
    if (v) this.root.scrollTo({ top: v.el.offsetTop - 8, behavior: smooth ? 'smooth' : 'auto' });
  }

  onScroll() {
    clearTimeout(this._st);
    this._st = setTimeout(() => {
      const mid = this.root.scrollTop + this.root.clientHeight / 3;
      let best = 0;
      for (const [i, v] of this.views) if (v.el.offsetTop <= mid) best = Math.max(best, i);
      if (best !== this.page) { this.page = best; this.ctx.on.turn(); this.ctx.on.position(); }
    }, 80);
  }

  goTo(page, dir = 0) {
    const p = Math.max(0, Math.min(this.count - 1, page));
    if (this.layout === 'continuous') { this.page = p; this.scrollToPage(p, false); this.ctx.on.position(); return; }
    if (this.pagesFor(p)[0] === this.page && !dir) { this.showPaged(p, 0); return; }
    this.showPaged(p, dir || (p > this.page ? 1 : -1));
  }

  next() {
    if (this.layout === 'continuous') { this.root.scrollBy({ top: this.root.clientHeight * 0.88, behavior: this.ctx.settings.pageTurn === 'none' ? 'auto' : 'smooth' }); return; }
    const pages = this.pagesFor(this.page);
    const n = pages[pages.length - 1] + 1;
    if (n >= this.count) { this.ctx.on.message('You’ve reached the end of the document.'); return; }
    this.ctx.on.turn();
    this.goTo(n, 1);
  }

  prev() {
    if (this.layout === 'continuous') { this.root.scrollBy({ top: -this.root.clientHeight * 0.88, behavior: this.ctx.settings.pageTurn === 'none' ? 'auto' : 'smooth' }); return; }
    if (this.page <= 0) return;
    this.ctx.on.turn();
    const target = this.layout === 'spread' ? this.spreadOf(this.page - 1)[0] : this.page - 1;
    this.goTo(target, -1);
  }

  // ------------------------------------------------------------------ zoom & input
  setZoom(z, ev) {
    const nz = Math.max(0.5, Math.min(5, z));
    if (Math.abs(nz - this.zoom) < 0.001) return;
    const anchorPage = this.page;
    this.zoom = nz;
    if (this.layout === 'continuous') {
      const frac = this.root.scrollTop / Math.max(1, this.root.scrollHeight);
      this.sizeViews();
      for (const [i, v] of this.views) { v.rendered = 0; if (Math.abs(i - this.page) < 3) this.renderPage(i); }
      this.root.scrollTop = frac * this.root.scrollHeight;
    } else {
      this.showPaged(anchorPage, 0);
      if (ev && this.zoom > 1) {
        const r = this.stage.getBoundingClientRect();
        this.stage.scrollLeft = (ev.clientX - r.left) * (this.zoom - 1);
        this.stage.scrollTop = (ev.clientY - r.top) * (this.zoom - 1);
      }
    }
    this.ctx.on.zoom && this.ctx.on.zoom(this.zoom);
  }

  onWheel(e) {
    if (e.ctrlKey) { e.preventDefault(); this.setZoom(this.zoom * (e.deltaY < 0 ? 1.1 : 0.9)); return; }
    if (this.layout !== 'continuous' && this.zoom <= 1.01 && Math.abs(e.deltaY) > 30) {
      e.preventDefault();
      if (this._wheelLock) return;
      this._wheelLock = true;
      setTimeout(() => { this._wheelLock = false; }, 350);
      if (e.deltaY > 0) this.next(); else this.prev();
    }
  }

  attachPinch() {
    const pts = new Map();
    let startDist = 0;
    let startZoom = 1;
    let sx = 0;
    let sy = 0;
    let st = 0;
    const el = this.root;
    el.addEventListener('pointerdown', (e) => {
      pts.set(e.pointerId, e);
      if (pts.size === 2) { const [a, b] = [...pts.values()]; startDist = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY); startZoom = this.zoom; }
      if (pts.size === 1) { sx = e.clientX; sy = e.clientY; st = Date.now(); }
    });
    el.addEventListener('pointermove', (e) => {
      if (!pts.has(e.pointerId)) return;
      pts.set(e.pointerId, e);
      if (pts.size === 2 && startDist > 0) {
        const [a, b] = [...pts.values()];
        const d = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
        const target = startZoom * d / startDist;
        el.style.setProperty('--pinch', (target / this.zoom).toFixed(3));
        el.classList.add('pinching');
        this._pinchTarget = target;
      }
    });
    const end = (e) => {
      const wasPinch = pts.size === 2;
      pts.delete(e.pointerId);
      if (wasPinch && this._pinchTarget) {
        el.classList.remove('pinching');
        el.style.removeProperty('--pinch');
        this.setZoom(this._pinchTarget);
        this._pinchTarget = 0;
        startDist = 0;
        this._suppressClick = true;
        setTimeout(() => { this._suppressClick = false; }, 300);
        return;
      }
      if (pts.size === 0 && e.type === 'pointerup' && this.layout !== 'continuous' && this.zoom <= 1.01 && e.pointerType !== 'mouse') {
        const dx = e.clientX - sx;
        const dy = e.clientY - sy;
        const sel = document.getSelection();
        if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.4 && Date.now() - st < 800 && (!sel || sel.isCollapsed)) {
          this._suppressClick = true;
          setTimeout(() => { this._suppressClick = false; }, 300);
          if (dx < 0) this.next(); else this.prev();
        }
      }
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
  }

  onClick(e) {
    if (this._suppressClick) return;
    const sel = document.getSelection();
    if (sel && !sel.isCollapsed && this.root.contains(sel.anchorNode)) return;
    const hl = e.target.closest('.pdf-hl');
    if (hl) { this.ctx.on.annotationTap(hl.dataset.id); return; }
    const r = this.host.getBoundingClientRect();
    const x = (e.clientX - r.left) / r.width;
    this.ctx.on.tap(x < 0.3 ? 'left' : x > 0.7 ? 'right' : 'center');
  }

  // ------------------------------------------------------------------ selection & annotations
  checkSelection() {
    const sel = document.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) { if (this.selection) { this.selection = null; this.ctx.on.selection(null); } return; }
    const range = sel.getRangeAt(0);
    const pageEl = (range.commonAncestorContainer.nodeType === 1 ? range.commonAncestorContainer : range.commonAncestorContainer.parentElement).closest('.pdf-page');
    if (!pageEl || !this.root.contains(pageEl)) return;
    const text = sel.toString().replace(/\s+/g, ' ').trim();
    if (!text) return;
    const pr = pageEl.getBoundingClientRect();
    const rects = mergeRects([...range.getClientRects()].filter((r) => r.width > 1 && r.height > 1).map((r) => ({
      l: (r.left - pr.left) / pr.width, t: (r.top - pr.top) / pr.height, r: (r.right - pr.left) / pr.width, b: (r.bottom - pr.top) / pr.height,
    })));
    if (!rects.length) return;
    this.selection = { page: +pageEl.dataset.page, text, rects };
    const hr = this.host.getBoundingClientRect();
    const rr = range.getBoundingClientRect();
    this.ctx.on.selection({ text, top: (rr.top - hr.top) / hr.height, bottom: (rr.bottom - hr.top) / hr.height });
  }

  selectionAnchor() {
    const s = this.selection;
    if (!s) return null;
    const ch = this.chapterAt(s.page);
    return { text: s.text, anchor: { t: 'pdf', page: s.page, rects: s.rects }, label: [ch, `Page ${s.page + 1}`].filter(Boolean).join(' · '), position: this.count <= 1 ? 1 : s.page / (this.count - 1) };
  }

  clearSelection() { this.selection = null; const s = document.getSelection(); if (s) s.removeAllRanges(); }

  setAnnotations(list) { this.annotations = list; for (const [i] of this.views) this.drawOverlay(i); }

  drawOverlay(i) {
    const v = this.views.get(i);
    if (!v) return;
    const eink = this.ctx.settings.eink;
    v.overlay.replaceChildren(...this.annotations.filter((a) => a.anchor.t === 'pdf' && a.anchor.page === i).flatMap((a) =>
      a.anchor.rects.map((r) => {
        const d = document.createElement('div');
        d.className = `pdf-hl k-${a.kind} c-${a.color}${eink ? ' eink' : ''}${a.note ? ' has-note' : ''}`;
        d.dataset.id = a.id;
        Object.assign(d.style, { left: r.l * 100 + '%', top: r.t * 100 + '%', width: (r.r - r.l) * 100 + '%', height: (r.b - r.t) * 100 + '%' });
        return d;
      })));
  }

  // ------------------------------------------------------------------ navigation info
  chapterAt(page) { let t = null; for (const o of this.outline) if (o.page <= page) t = o.title; return t; }
  locator() { return { t: 'pdf', page: this.page }; }
  progress() { return this.count <= 1 ? 1 : this.page / (this.count - 1); }
  chapterTitle() { return this.chapterAt(this.page); }
  label() { return [this.chapterTitle(), `Page ${this.page + 1}`].filter(Boolean).join(' · '); }
  positionText() { return [this.chapterTitle(), `Page ${this.page + 1} of ${this.count}`].filter(Boolean).join(' · '); }
  pageInfo() { return `${this.page + 1} / ${this.count}`; }
  goToProgress(p) { this.goTo(Math.round(p * (this.count - 1))); }
  goToLocator(l) { if (l && l.t === 'pdf') this.goTo(l.page); }
  goToAnnotation(a) { if (a.anchor.t === 'pdf') this.goTo(a.anchor.page); }
  isBookmarked(bms) { return !!this.bookmarkAt(bms); }
  bookmarkAt(bms) { return bms.find((b) => b.locator.t === 'pdf' && b.locator.page === this.page); }
  toc() {
    return this.outline.map((o, i) => {
      const next = this.outline[i + 1] ? this.outline[i + 1].page : Infinity;
      return { title: o.title, depth: o.depth, trailing: String(o.page + 1), current: this.page >= o.page && this.page < next, open: () => this.goTo(o.page) };
    });
  }

  async loadOutline() {
    const out = [];
    const items = await this.doc.getOutline();
    const walk = async (list, depth) => {
      for (const it of list || []) {
        let dest = it.dest;
        try {
          if (typeof dest === 'string') dest = await this.doc.getDestination(dest);
          if (Array.isArray(dest) && dest[0]) {
            const idx = typeof dest[0] === 'number' ? dest[0] : await this.doc.getPageIndex(dest[0]);
            out.push({ title: it.title, page: idx, depth });
          }
        } catch (e) { /* skip broken entries */ }
        if (depth < 6) await walk(it.items, depth + 1);
      }
    };
    await walk(items, 0);
    return out;
  }

  async pageText() {
    const page = await this.doc.getPage(this.page + 1);
    const tc = await page.getTextContent();
    const text = tc.items.map((i) => i.str + (i.hasEOL ? '\n' : ' ')).join('');
    if (!text.trim()) this.ctx.on.message('This page has no text layer to read aloud (it may be a scanned image).');
    return text;
  }

  async search(query, onHits, signal) {
    const q = query.trim().toLowerCase();
    const hits = [];
    let anyText = false;
    for (let i = 0; i < this.count; i++) {
      if (signal.aborted) return;
      const page = await this.doc.getPage(i + 1);
      const tc = await page.getTextContent();
      const flat = tc.items.map((it) => it.str).join('');
      if (flat.trim()) anyText = true;
      const lower = flat.toLowerCase();
      let from = 0;
      let n = 0;
      while (hits.length < 1000) {
        const idx = lower.indexOf(q, from);
        if (idx < 0) break;
        const s = Math.max(0, idx - 40);
        hits.push({ label: `Page ${i + 1}`, before: flat.slice(s, idx), match: flat.slice(idx, idx + q.length), after: flat.slice(idx + q.length, idx + q.length + 60), page: i, n, q });
        n++;
        from = idx + q.length;
      }
      if (i % 5 === 4 || i === this.count - 1) onHits(hits.slice(), (i + 1) / this.count);
    }
    if (!anyText) this.ctx.on.message('This PDF has no text layer, so it can’t be searched. OCR is not available yet.');
  }

  openHit(h) {
    this.pendingFlash = { page: h.page, q: h.q, n: h.n };
    this.goTo(h.page);
    const v = this.views.get(h.page);
    if (v && v.rendered) { this.pendingFlash = null; this.flashText(h.page, h.q, h.n); }
  }

  flashText(i, q, n) {
    const v = this.views.get(i);
    if (!v) return;
    const nodes = [];
    const w = document.createTreeWalker(v.text, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = w.nextNode())) nodes.push(node);
    const full = nodes.map((x) => x.nodeValue).join('').toLowerCase();
    let idx = -1;
    for (let k = 0; k <= n; k++) { idx = full.indexOf(q, idx + 1); if (idx < 0) break; }
    if (idx < 0) idx = full.indexOf(q);
    if (idx < 0) return;
    const range = document.createRange();
    let acc = 0;
    for (const x of nodes) {
      const len = x.nodeValue.length;
      if (idx >= acc && idx <= acc + len) range.setStart(x, idx - acc);
      if (idx + q.length >= acc && idx + q.length <= acc + len) { range.setEnd(x, idx + q.length - acc); break; }
      acc += len;
    }
    const pr = v.el.getBoundingClientRect();
    for (const r of range.getClientRects()) {
      const d = document.createElement('div');
      d.className = 'pdf-flash';
      Object.assign(d.style, { left: (r.left - pr.left) + 'px', top: (r.top - pr.top) + 'px', width: r.width + 'px', height: r.height + 'px' });
      v.overlay.appendChild(d);
      setTimeout(() => d.remove(), 2600);
    }
    const first = range.getClientRects()[0];
    if (first && this.layout === 'continuous') this.root.scrollBy({ top: first.top - this.root.getBoundingClientRect().top - 120 });
  }

  /** Thumbnail canvas for the page grid. */
  async thumbnail(i, canvas, width = 120) {
    const page = await this.doc.getPage(i + 1);
    const vp1 = page.getViewport({ scale: 1 });
    const vp = page.getViewport({ scale: width / vp1.width });
    canvas.width = vp.width * 2; canvas.height = vp.height * 2;
    canvas.style.width = vp.width + 'px';
    await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp, transform: [2, 0, 0, 2, 0, 0] }).promise;
  }

  applySettings() { const keep = this.page; this.build(); this.page = keep; if (this.layout === 'continuous') requestAnimationFrame(() => this.scrollToPage(keep, false)); }
  relayout() { this.applySettings(); }

  destroy() {
    document.removeEventListener('selectionchange', this.onSelChange);
    if (this.io) this.io.disconnect();
    if (this.task) this.task.destroy();
    this.host.replaceChildren();
  }
}

function mergeRects(rects) {
  const out = [];
  rects.sort((a, b) => a.t - b.t || a.l - b.l);
  for (const r of rects) {
    const last = out[out.length - 1];
    if (last && Math.abs((last.t + last.b) / 2 - (r.t + r.b) / 2) < (last.b - last.t) * 0.6 && r.l <= last.r + 0.02) {
      last.l = Math.min(last.l, r.l); last.r = Math.max(last.r, r.r); last.t = Math.min(last.t, r.t); last.b = Math.max(last.b, r.b);
    } else out.push({ ...r });
  }
  return out;
}

/** Renders page 1 to a JPEG blob and reads title/author, for import. */
export async function pdfImportInfo(blob) {
  const lib = await pdfjs();
  let doc;
  const task = lib.getDocument({ data: new Uint8Array(await blob.arrayBuffer()), isEvalSupported: false });
  try {
    doc = await task.promise;
  } catch (e) {
    if (e && e.name === 'PasswordException') throw new Error('Password-protected PDFs are not supported yet.');
    throw new Error('The file appears to be damaged or is not a PDF.');
  }
  const meta = await doc.getMetadata().catch(() => null);
  const info = (meta && meta.info) || {};
  let cover = null;
  try {
    const page = await doc.getPage(1);
    const vp1 = page.getViewport({ scale: 1 });
    const vp = page.getViewport({ scale: 420 / vp1.width });
    const c = document.createElement('canvas');
    c.width = vp.width; c.height = vp.height;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    cover = await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.86));
  } catch (e) { /* no cover */ }
  const pages = doc.numPages;
  await task.destroy();
  const title = typeof info.Title === 'string' && info.Title.trim().length > 1 && !/\.pdf$/i.test(info.Title) ? info.Title.trim() : null;
  return { title, author: typeof info.Author === 'string' ? info.Author.trim() : '', cover, pages };
}
