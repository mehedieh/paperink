// EPUB engine: one chapter at a time in an iframe, paginated by the shared PAPER runtime.
import { EpubBook, buildReaderCss } from './epub.js';
import { fonts, GOOGLE_FONTS_CSS } from './fonts.js';

let runtimeText = null;
async function runtime() {
  if (!runtimeText) runtimeText = await (await fetch(new URL('./frame-runtime.js', import.meta.url))).text();
  return runtimeText;
}

export class EpubEngine {
  constructor(host, ctx) {
    this.host = host;
    this.ctx = ctx; // { settings, theme, insets(), on: {...} }
    this.spine = 0;
    this.pending = { offset: 0 };
    this.pos = { spine: 0, page: 0, pages: 1, fraction: 0, start: 0, end: 0, overall: 0 };
    this.annotations = [];
    this.ready = false;
    this.selection = null;
    this.format = 'EPUB';
  }

  async open(blob, locator) {
    this.book = await EpubBook.open(blob);
    this.iframe = document.createElement('iframe');
    this.iframe.className = 'r-frame';
    this.iframe.title = 'Book page';
    this.host.replaceChildren(this.iframe);
    if (locator && locator.t === 'epub') {
      this.spine = Math.min(locator.spine || 0, this.book.spine.length - 1);
      this.pending = { offset: locator.offset || 0 };
    }
    this.installBridge();
    await this.load(this.spine);
    return this.book.metadata;
  }

  installBridge() {
    const self = this;
    window.__paperBridge = {
      config: () => JSON.stringify({
        mode: self.ctx.settings.flow === 'paged' ? 'paged' : 'scroll',
        animate: self.ctx.settings.pageTurn !== 'none' && !self.ctx.settings.eink && !self.ctx.reduceMotion,
        lang: self.book.metadata.language || '',
        marginPx: self.insets.margin, topPx: self.insets.top, bottomPx: self.insets.bottom,
        fontPx: Math.round(self.ctx.settings.fontSize),
      }),
      initialPosition: () => JSON.stringify({ offset: -1, fraction: -1, ...self.pending }),
      highlights: () => JSON.stringify(self.highlightsFor(self.spine)),
      onReady: () => { self.ready = true; self.ctx.on.ready && self.ctx.on.ready(); },
      onPosition: (page, pages, fraction, start, end) => {
        if (!self.ready) return;
        const f = Math.max(0, Math.min(1, fraction));
        self.pos = {
          spine: self.spine, page, pages, fraction: f,
          start: start >= 0 ? start : self.pos.start, end: end >= 0 ? end : self.pos.end,
          overall: self.book.progress(self.spine, f),
        };
        self.pending = { offset: self.pos.start };
        self.ctx.on.position();
      },
      onTurn: () => self.ctx.on.turn(),
      onEdge: (dir) => setTimeout(() => {
        if (dir === 'next') {
          if (self.spine < self.book.spine.length - 1) { self.ctx.on.turn(); self.go(self.spine + 1, { offset: 0 }); } else self.ctx.on.message('You’ve reached the end of the book.');
        } else if (self.spine > 0) { self.ctx.on.turn(); self.go(self.spine - 1, { fraction: 1 }); }
      }),
      onSelection: (json) => {
        const s = JSON.parse(json);
        self.selection = s;
        self.ctx.on.selection({ text: s.text, top: s.top / s.height, bottom: s.bottom / s.height });
      },
      onSelectionCleared: () => { self.selection = null; self.ctx.on.selection(null); },
      onTap: (zone) => setTimeout(() => self.ctx.on.tap(zone)),
      onHighlightTap: (id) => setTimeout(() => self.ctx.on.annotationTap(id)),
      onFootnote: (text) => setTimeout(() => self.ctx.on.footnote(text)),
      onLink: (href) => setTimeout(() => self.followLink(href)),
    };
  }

  get insets() { return this.ctx.insets(); }

  async load(index) {
    this.ready = false;
    this.spine = index;
    this.selection = null;
    const s = this.ctx.settings;
    const css = fonts.faceCss() + '\n' + buildReaderCss(s, this.ctx.theme, this.insets, fonts);
    const headExtra = `<link rel="stylesheet" href="${GOOGLE_FONTS_CSS}">`;
    const html = await this.book.chapterHtml(index, { css, runtime: await runtime(), headExtra });
    this.iframe.srcdoc = html;
    this.iframe.onload = () => {
      try {
        const w = this.iframe.contentWindow;
        w.addEventListener('keydown', (e) => this.ctx.on.key(e));
        w.addEventListener('wheel', (e) => {
          if (this.ctx.settings.flow !== 'paged' || Math.abs(e.deltaY) < 30 || this._wheelLock) return;
          this._wheelLock = true;
          setTimeout(() => { this._wheelLock = false; }, 350);
          if (e.deltaY > 0) this.next(); else this.prev();
        }, { passive: true });
      } catch (e) { /* cross-origin should not happen with srcdoc */ }
    };
  }

  js(script) {
    try { return this.iframe.contentWindow.paper ? this.iframe.contentWindow.eval(script) : undefined; } catch (e) { return undefined; }
  }

  go(index, pending) {
    const target = Math.max(0, Math.min(this.book.spine.length - 1, index));
    if (target === this.spine && this.ready) {
      const p = this.iframe.contentWindow.paper;
      if (pending.search) p.findOccurrence(pending.search, pending.occurrence || 0);
      else if (pending.fragment) p.goToFragment(pending.fragment);
      else if (pending.offset >= 0) p.goToOffset(pending.offset);
      else if (pending.fraction >= 0) p.goToFraction(pending.fraction);
      return;
    }
    this.pending = { offset: -1, fraction: -1, ...pending };
    this.load(target);
  }

  next() { const p = this.ready && this.iframe.contentWindow.paper; if (p) p.next(); }
  prev() { const p = this.ready && this.iframe.contentWindow.paper; if (p) p.prev(); }
  nextChapter() { if (this.spine < this.book.spine.length - 1) this.go(this.spine + 1, { offset: 0 }); }
  prevChapter() { if (this.spine > 0) this.go(this.spine - 1, { offset: 0 }); }

  goToProgress(p) { const [i, f] = this.book.locate(p); this.go(i, { fraction: f }); }
  goToLocator(l) { if (l && l.t === 'epub') this.go(l.spine, { offset: l.offset }); }
  goToAnnotation(a) { if (a.anchor.t === 'epub') this.go(a.anchor.spine, { offset: a.anchor.start }); }
  goToToc(t) { this.go(t.spine, { fragment: t.fragment, offset: 0 }); }

  followLink(href) {
    if (/^[a-z]+:/i.test(href)) {
      if (/^https?:/i.test(href)) this.ctx.on.external(href);
      return;
    }
    const [path, frag] = href.split('#');
    const i = this.book.spine.findIndex((s) => s.path === path);
    if (i < 0) { this.ctx.on.message('That link points outside the book’s reading order.'); return; }
    this.go(i, { fragment: frag || null, offset: 0 });
  }

  /** Re-render with new settings, keeping the reader on the same passage. */
  applySettings() {
    if (!this.book) return;
    this.pending = { offset: Math.max(0, this.pos.start) };
    this.load(this.spine);
  }

  locator() { return { t: 'epub', spine: this.pos.spine, offset: Math.max(0, this.pos.start), fraction: this.pos.fraction }; }
  progress() { return this.pos.overall; }
  chapterTitle() { return this.book ? this.book.chapterTitle(this.pos.spine) : ''; }
  label() { return [this.chapterTitle(), Math.round(this.progress() * 100) + '%'].filter(Boolean).join(' · '); }
  positionText() {
    const left = Math.max(0, this.pos.pages - this.pos.page - 1);
    return [this.chapterTitle(), Math.round(this.progress() * 100) + '%', left ? `${left} ${left === 1 ? 'page' : 'pages'} left in chapter` : 'End of chapter'].filter(Boolean).join(' · ');
  }
  pageInfo() { return Math.round(this.progress() * 100) + '%'; }
  isBookmarked(bms) {
    return bms.some((b) => b.locator.t === 'epub' && b.locator.spine === this.pos.spine && b.locator.offset >= this.pos.start && b.locator.offset <= Math.max(this.pos.start, this.pos.end));
  }
  bookmarkAt(bms) {
    return bms.find((b) => b.locator.t === 'epub' && b.locator.spine === this.pos.spine && b.locator.offset >= this.pos.start && b.locator.offset <= Math.max(this.pos.start, this.pos.end));
  }
  toc() { return this.book.toc.map((t) => ({ title: t.title, depth: t.depth, current: t.spine === this.pos.spine, open: () => this.goToToc(t) })); }

  async pageText() { const p = this.ready && this.iframe.contentWindow.paper; return p ? p.pageText() : ''; }

  // Annotations -------------------------------------------------------------
  setAnnotations(list) {
    this.annotations = list;
    const p = this.ready && this.iframe.contentWindow.paper;
    if (p) p.setHighlights(this.highlightsFor(this.spine));
  }

  highlightsFor(spine) {
    return this.annotations.filter((a) => a.anchor.t === 'epub' && a.anchor.spine === spine).map((a) => ({
      id: a.id, start: a.anchor.start, end: a.anchor.end, text: a.text, prefix: a.anchor.prefix,
      kind: a.kind, color: a.color, note: !!a.note,
    }));
  }

  /** Anchor for the current selection, or null. */
  selectionAnchor() {
    const s = this.selection;
    if (!s) return null;
    return { text: s.text.trim(), anchor: { t: 'epub', spine: this.spine, start: s.start, end: s.end, prefix: s.prefix, suffix: s.suffix }, label: this.label(), position: this.progress() };
  }
  clearSelection() { this.selection = null; const p = this.ready && this.iframe.contentWindow.paper; if (p) p.clearSelection(); }

  // Search -------------------------------------------------------------------
  async search(query, onHits, signal) {
    const q = query.trim().toLowerCase();
    const hits = [];
    for (const item of this.book.spine) {
      if (signal.aborted) return;
      const text = await this.book.chapterText(item.index);
      const lower = text.toLowerCase();
      let from = 0;
      let n = 0;
      while (hits.length < 500) {
        const i = lower.indexOf(q, from);
        if (i < 0) break;
        const s = Math.max(0, i - 40);
        hits.push({
          label: this.book.chapterTitle(item.index) || `Section ${item.index + 1}`,
          before: text.slice(s, i).replace(/\s+/g, ' '), match: text.slice(i, i + q.length), after: text.slice(i + q.length, i + q.length + 60).replace(/\s+/g, ' '),
          spine: item.index, n, q,
        });
        n++;
        from = i + q.length;
      }
      onHits(hits.slice(), (item.index + 1) / this.book.spine.length);
    }
  }
  openHit(h) { this.go(h.spine, { search: h.q, occurrence: h.n }); }

  destroy() {
    if (window.__paperBridge) delete window.__paperBridge;
    if (this.book) this.book.close();
    this.host.replaceChildren();
  }
}
