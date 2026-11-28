// The reading screen: paper surface, quiet chrome, selection toolbar, panels, sessions.
import { db, uid } from './db.js';
import { fonts } from './fonts.js';
import { $, $$, dialog, esc, h, icon, sheet, toast } from './ui.js';
import { EpubEngine } from './epub-engine.js';
import { PdfEngine } from './pdf-engine.js';

export const THEMES = {
  white: { id: 'white', label: 'Pure White', bg: '#FFFFFF', ink: '#111111', secondary: '#666666', dark: false },
  warm: { id: 'warm', label: 'Warm White', bg: '#F7F6F2', ink: '#171717', secondary: '#858585', dark: false },
  ivory: { id: 'ivory', label: 'Ivory', bg: '#F1EFE8', ink: '#171717', secondary: '#858585', dark: false },
  sepia: { id: 'sepia', label: 'Sepia', bg: '#EFE5D2', ink: '#2E261C', secondary: '#7D6E5B', dark: false },
  dark: { id: 'dark', label: 'Dark', bg: '#151515', ink: '#E6E5E0', secondary: '#A6A6A6', dark: true },
};

export const DEFAULTS = {
  theme: 'warm', textColor: null, texture: false, eink: false, pdfTint: true,
  font: 'Literata', bengaliFont: 'Noto Serif Bengali', fontSize: 19, fontWeight: 400, lineHeight: 1.65,
  letterSpacing: 0, paragraphSpacing: 0.6, align: 'justify', hyphenation: true,
  margin: 7.5, readingWidth: 720, flow: 'paged', pdfLayout: 'single', pdfFit: 'page',
  pageTurn: 'slide', tapZones: true, showProgress: true, showClock: false, showChapter: false, showPage: false,
};

export const COLORS = [
  { id: 'BLACK', label: 'Black underline', hex: '#171717' },
  { id: 'GREY', label: 'Light grey', hex: '#D9D9D9' },
  { id: 'YELLOW', label: 'Soft yellow', hex: '#FFE58A' },
  { id: 'BLUE', label: 'Soft blue', hex: '#B9D3FF' },
  { id: 'GREEN', label: 'Soft green', hex: '#C4E8C2' },
  { id: 'PINK', label: 'Soft pink', hex: '#F8C6D8' },
];

const dayKey = (t) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

export async function openReader(book, app) {
  const file = await db.get('files', book.id);
  if (!file) { toast('This book’s file is missing. Remove it and import it again.'); return; }
  const defaults = { ...DEFAULTS, ...((await db.get('kv', 'readerDefaults')) || {}).value };
  let settings = { ...defaults, ...(book.settings || {}) };
  let annotations = await db.byIndex('annotations', 'bookId', book.id);
  let bookmarks = await db.byIndex('bookmarks', 'bookId', book.id);
  const appSettings = ((await db.get('kv', 'app')) || {}).value || {};

  const root = h(`<section class="reader" aria-label="Reader">
    <div class="r-paper">
      <div class="r-content"></div>
      <div class="r-amb r-amb-top" aria-hidden="true"><span class="r-clock"></span><span class="r-chap"></span><span></span></div>
      <div class="r-amb r-amb-bottom"><span class="r-pageinfo"></span><div class="r-line" role="progressbar" aria-label="Reading progress"><i></i></div></div>
      <div class="r-ruler" hidden><div class="r-ruler-band"></div><button class="r-ruler-handle" aria-label="Drag to move the reading ruler"></button></div>
      <div class="r-loading">Opening…</div>
    </div>
    <header class="r-top">
      <button class="icon-btn" data-act="back" aria-label="Back to library">${icon('back')}</button>
      <div class="r-title"><b>${esc(book.title)}</b><small>${esc(book.author || '')}</small></div>
      <button class="icon-btn" data-act="search" aria-label="Search in book">${icon('search')}</button>
      <button class="icon-btn" data-act="bookmark" aria-label="Bookmark this page">${icon('bookmark')}</button>
    </header>
    <footer class="r-bottom">
      <div class="r-pos"></div>
      <input class="r-slider" type="range" min="0" max="1000" value="0" aria-label="Reading position">
      <div class="r-tools">
        <button data-act="toc">${icon('toc')}<span>Contents</span></button>
        ${book.format === 'PDF' ? `<button data-act="pages">${icon('pages')}<span>Pages</span></button><button data-act="zoomout">${icon('zoomOut')}<span>Smaller</span></button><button data-act="zoomin">${icon('zoomIn')}<span>Larger</span></button>` : ''}
        <button data-act="speak">${icon('speak')}<span>Listen</span></button>
        <button data-act="ruler">${icon('ruler')}<span>Ruler</span></button>
        <button data-act="focus">${icon('focus')}<span>Focus</span></button>
        <button data-act="settings">${icon('text')}<span>Aa</span></button>
      </div>
    </footer>
    <div class="r-sel" hidden></div>
    <button class="r-exitfocus" hidden>Exit focus</button>
  </section>`);
  document.body.appendChild(root);
  document.body.classList.add('reading');

  const content = $('.r-content', root);
  let chrome = false;
  let focus = false;
  let tapped = null; // existing annotation shown in the toolbar
  let speaking = false;
  let sessionStart = Date.now();
  let turns = 0;
  let saveTimer = null;
  let closed = false;

  const theme = () => (settings.eink ? THEMES.white : THEMES[settings.theme] || THEMES.warm);
  const insets = () => {
    const w = content.clientWidth || window.innerWidth;
    const hgt = content.clientHeight || window.innerHeight;
    // Wide landscape screens show two facing pages, like an open book; otherwise keep the line
    // length comfortable (about 70 characters) by widening the margins.
    const spread = settings.flow === 'paged' && w >= 1000 && w > hgt * 1.15;
    let margin = Math.max(14, Math.round(w * settings.margin / 100));
    if (spread) margin = Math.max(margin, 40);
    else margin = Math.max(margin, Math.round((w - 760) / 2));
    return { margin, spread, top: focus ? 28 : 44, bottom: focus ? 28 : 46 };
  };

  const ctx = {
    get settings() { return settings; },
    get theme() { return theme(); },
    reduceMotion: appSettings.reduceMotion || matchMedia('(prefers-reduced-motion: reduce)').matches,
    insets,
    on: {
      ready: () => { $('.r-loading', root).hidden = true; update(); },
      position: () => { update(); scheduleSave(); },
      turn: () => { turns++; },
      message: (m) => toast(m),
      tap: (zone) => {
        if (tapped) { hideToolbar(); return; }
        if (chrome) { setChrome(false); return; }
        if (settings.tapZones && zone === 'left') engine.prev();
        else if (settings.tapZones && zone === 'right') engine.next();
        else setChrome(true);
      },
      selection: (sel) => { if (sel) { tapped = null; showToolbar(sel); } else if (!tapped) hideToolbar(); },
      annotationTap: (id) => { const a = annotations.find((x) => String(x.id) === String(id)); if (a) { tapped = a; showToolbar({ text: a.text, top: 0.5, bottom: 0.5 }); } },
      footnote: (text) => dialog({ title: 'Note', body: `<p>${esc(text)}</p>`, buttons: [{ label: 'Close', value: true, primary: true }] }),
      external: (href) => { window.open(href, '_blank', 'noopener'); },
      key: (e) => onKey(e),
      zoom: () => {},
    },
  };

  const engine = book.format === 'PDF' ? new PdfEngine(content, ctx) : new EpubEngine(content, ctx);
  applyLook();

  try {
    await engine.open(file.blob, book.locator);
    if (book.format === 'PDF') $('.r-loading', root).hidden = true;
  } catch (e) {
    $('.r-loading', root).innerHTML = `${esc(e.message || 'This book could not be opened.')}<br><button class="btn" data-act="back">Back to library</button>`;
  }
  engine.setAnnotations && engine.setAnnotations(annotations);
  await db.update('books', book.id, { lastOpenedAt: Date.now() });
  update();

  // ------------------------------------------------------------------ look & chrome
  function applyLook() {
    const t = theme();
    root.style.setProperty('--paper', t.bg);
    root.style.setProperty('--ink', settings.textColor || t.ink);
    root.style.setProperty('--ink2', t.secondary);
    root.classList.toggle('dark', t.dark);
    root.classList.toggle('texture', settings.texture && !settings.eink);
    root.classList.toggle('eink', settings.eink);
    const meta = document.querySelector('meta[name=theme-color]');
    if (meta) meta.content = t.bg;
  }

  function setChrome(on) {
    chrome = on && !focus;
    root.classList.toggle('chrome', chrome);
    if (chrome) update();
  }

  function update() {
    if (closed) return;
    const p = engine.progress ? engine.progress() : 0;
    $('.r-pos', root).textContent = engine.positionText ? engine.positionText() : '';
    const slider = $('.r-slider', root);
    if (document.activeElement !== slider) slider.value = Math.round(p * 1000);
    $('.r-line i', root).style.width = (p * 100).toFixed(2) + '%';
    $('.r-line', root).setAttribute('aria-valuenow', Math.round(p * 100));
    $('.r-amb-bottom', root).hidden = !(settings.showProgress || settings.showPage) || focus;
    $('.r-line', root).hidden = !settings.showProgress;
    $('.r-pageinfo', root).textContent = settings.showPage ? engine.pageInfo() : '';
    $('.r-chap', root).textContent = settings.showChapter && !focus ? (engine.chapterTitle() || '') : '';
    $('.r-clock', root).textContent = settings.showClock && !focus ? new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '';
    const bm = engine.isBookmarked(bookmarks);
    const bmBtn = $('[data-act=bookmark]', root);
    bmBtn.innerHTML = icon(bm ? 'bookmarkOn' : 'bookmark');
    bmBtn.setAttribute('aria-label', bm ? 'Remove bookmark' : 'Bookmark this page');
  }
  const clock = setInterval(() => { if (settings.showClock) update(); }, 30000);

  function scheduleSave() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(save, 700);
  }
  async function save() {
    if (!engine.locator) return;
    const progress = engine.progress();
    const patch = { locator: engine.locator(), progress, lastOpenedAt: Date.now() };
    if (progress >= 0.995 && !book.finished) { patch.finished = true; patch.finishedAt = Date.now(); book.finished = true; toast('Finished! Marked as read.'); }
    await db.update('books', book.id, patch);
  }

  async function saveSettings(next, rerender = true) {
    settings = next;
    applyLook();
    await db.update('books', book.id, { settings });
    if (rerender) engine.applySettings();
    update();
  }

  // ------------------------------------------------------------------ selection toolbar
  function showToolbar(sel) {
    const bar = $('.r-sel', root);
    const cur = tapped ? tapped.color : null;
    bar.innerHTML = `<div class="sel-colors">${COLORS.map((c) => `<button class="swatch${c.id === 'BLACK' ? ' ul' : ''}${cur === c.id ? ' on' : ''}" style="--c:${c.hex}" data-color="${c.id}" aria-label="Highlight ${c.label}"></button>`).join('')}</div>
      <div class="sel-tools">
        <button data-kind="UNDERLINE" aria-label="Underline">${icon('underline')}</button>
        <button data-kind="STRIKE" aria-label="Strikethrough">${icon('strike')}</button>
        <button data-tool="note" aria-label="Note">${icon('note')}</button>
        <span class="sep"></span>
        <button data-tool="copy" aria-label="Copy">${icon('copy')}</button>
        <button data-tool="share" aria-label="Share">${icon('share')}</button>
        ${tapped ? `<button data-tool="delete" aria-label="Delete">${icon('trash')}</button>` : `<button data-tool="search" aria-label="Search for this">${icon('search')}</button>`}
      </div>
      ${tapped && tapped.note ? `<p class="sel-note">${esc(tapped.note)}</p>` : ''}`;
    bar.hidden = false;
    bar.classList.toggle('top', sel.bottom > 0.62);
  }
  function hideToolbar() { $('.r-sel', root).hidden = true; tapped = null; }

  async function createAnnotation(kind, color, note) {
    const a = engine.selectionAnchor();
    if (!a) return;
    const now = Date.now();
    const rec = { id: uid(), bookId: book.id, kind, color, text: a.text, note: note || null, anchor: a.anchor, label: a.label, position: a.position, createdAt: now, updatedAt: now };
    await db.put('annotations', rec);
    annotations = [...annotations, rec];
    engine.clearSelection();
    engine.setAnnotations(annotations);
    hideToolbar();
  }
  async function patchAnnotation(a, patch) {
    const next = await db.update('annotations', a.id, { ...patch, updatedAt: Date.now() });
    annotations = annotations.map((x) => (x.id === a.id ? next : x));
    engine.setAnnotations(annotations);
    hideToolbar();
  }

  $('.r-sel', root).addEventListener('click', async (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    const text = tapped ? tapped.text : (engine.selectionAnchor() || {}).text || '';
    if (b.dataset.color) return tapped ? patchAnnotation(tapped, { kind: 'HIGHLIGHT', color: b.dataset.color }) : createAnnotation('HIGHLIGHT', b.dataset.color);
    if (b.dataset.kind) return tapped ? patchAnnotation(tapped, { kind: b.dataset.kind }) : createAnnotation(b.dataset.kind, 'BLACK');
    const tool = b.dataset.tool;
    if (tool === 'note') {
      const target = tapped;
      const v = await dialog({ title: 'Note', body: `<blockquote>${esc(text.slice(0, 240))}${text.length > 240 ? '…' : ''}</blockquote>`, input: { rows: 5, value: target ? target.note || '' : '', placeholder: 'Your thoughts…' }, buttons: [{ label: 'Cancel', value: null }, { label: 'Save', value: true, primary: true }] });
      if (v === null) return;
      if (target) patchAnnotation(target, { note: v.trim() || null }); else createAnnotation('HIGHLIGHT', 'YELLOW', v.trim());
    } else if (tool === 'copy') {
      try { await navigator.clipboard.writeText(text); toast('Copied'); } catch (err) { toast('Copy isn’t allowed here.'); }
      if (!tapped) engine.clearSelection();
      hideToolbar();
    } else if (tool === 'share') {
      const msg = `“${text.trim()}”\n— ${book.title}`;
      if (navigator.share) { try { await navigator.share({ text: msg }); } catch (err) { /* cancelled */ } } else { try { await navigator.clipboard.writeText(msg); toast('Passage copied to share'); } catch (err) { toast('Sharing isn’t available here.'); } }
      hideToolbar();
    } else if (tool === 'delete') {
      await db.del('annotations', tapped.id);
      annotations = annotations.filter((x) => x.id !== tapped.id);
      engine.setAnnotations(annotations);
      hideToolbar();
    } else if (tool === 'search') {
      engine.clearSelection();
      hideToolbar();
      openSearch(text.slice(0, 80));
    }
  });

  // ------------------------------------------------------------------ chrome actions
  root.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const act = b.dataset.act;
    if (act === 'back') close();
    else if (act === 'bookmark') toggleBookmark();
    else if (act === 'search') openSearch('');
    else if (act === 'toc') openNavigator();
    else if (act === 'pages') openPages();
    else if (act === 'zoomin') engine.setZoom(engine.zoom * 1.25);
    else if (act === 'zoomout') engine.setZoom(engine.zoom / 1.25);
    else if (act === 'speak') toggleSpeech();
    else if (act === 'ruler') { const r = $('.r-ruler', root); r.hidden = !r.hidden; b.classList.toggle('on', !r.hidden); }
    else if (act === 'focus') setFocus(true);
    else if (act === 'settings') openSettings();
  });
  $('.r-exitfocus', root).addEventListener('click', () => setFocus(false));
  $('.r-slider', root).addEventListener('change', (e) => engine.goToProgress(+e.target.value / 1000));

  function setFocus(on) {
    focus = on;
    root.classList.toggle('focus', on);
    $('.r-exitfocus', root).hidden = !on;
    setChrome(false);
    if (engine.format === 'EPUB') engine.applySettings();
    update();
  }

  async function toggleBookmark() {
    const existing = engine.bookmarkAt(bookmarks);
    if (existing) {
      await db.del('bookmarks', existing.id);
      bookmarks = bookmarks.filter((b) => b.id !== existing.id);
      toast('Bookmark removed');
    } else {
      const rec = { id: uid(), bookId: book.id, locator: engine.locator(), label: engine.label(), position: engine.progress(), createdAt: Date.now() };
      await db.put('bookmarks', rec);
      bookmarks = [...bookmarks, rec];
      toast('Bookmarked');
    }
    update();
  }

  // ------------------------------------------------------------------ reading ruler
  {
    const ruler = $('.r-ruler', root);
    const band = $('.r-ruler-band', root);
    const handle = $('.r-ruler-handle', root);
    let y = 0.4;
    const place = () => {
      const hgt = ruler.clientHeight;
      const bandH = Math.round(settings.fontSize * settings.lineHeight * 2.4);
      const top = Math.max(0, Math.min(hgt - bandH, y * hgt - bandH / 2));
      band.style.top = top + 'px';
      band.style.height = bandH + 'px';
      handle.style.top = (top + bandH / 2 - 22) + 'px';
    };
    new ResizeObserver(place).observe(ruler);
    handle.addEventListener('pointerdown', (e) => {
      handle.setPointerCapture(e.pointerId);
      const move = (ev) => { const r = ruler.getBoundingClientRect(); y = Math.max(0.05, Math.min(0.95, (ev.clientY - r.top) / r.height)); place(); };
      const up = () => { handle.removeEventListener('pointermove', move); handle.removeEventListener('pointerup', up); };
      handle.addEventListener('pointermove', move);
      handle.addEventListener('pointerup', up);
    });
  }

  // ------------------------------------------------------------------ read aloud
  function toggleSpeech() {
    const btn = $('[data-act=speak]', root);
    if (speaking) { stopSpeech(); return; }
    if (!('speechSynthesis' in window)) { toast('Read aloud isn’t supported in this browser.'); return; }
    speaking = true;
    btn.innerHTML = `${icon('stop')}<span>Stop</span>`;
    speakPage();
  }
  function stopSpeech() {
    speaking = false;
    try { speechSynthesis.cancel(); } catch (e) { /* ignore */ }
    const btn = $('[data-act=speak]', root);
    if (btn) btn.innerHTML = `${icon('speak')}<span>Listen</span>`;
  }
  async function speakPage() {
    if (!speaking) return;
    const text = (await engine.pageText()).replace(/\s+/g, ' ').trim();
    if (!speaking) return;
    const bengali = (text.match(/[ঀ-৿]/g) || []).length;
    const lang = bengali * 2 > text.replace(/[^\p{L}]/gu, '').length ? 'bn-BD' : (book.language || document.documentElement.lang || 'en');
    const voices = speechSynthesis.getVoices();
    const voice = voices.find((v) => v.lang.toLowerCase().startsWith(lang.slice(0, 2).toLowerCase()));
    if (lang.startsWith('bn') && !voice && voices.length) { toast('No Bangla voice is installed on this device.'); stopSpeech(); return; }
    const u = new SpeechSynthesisUtterance(text || ' ');
    u.lang = lang;
    if (voice) u.voice = voice;
    u.onend = () => { if (!speaking) return; engine.next(); setTimeout(speakPage, 700); };
    u.onerror = () => stopSpeech();
    speechSynthesis.speak(u);
  }

  // ------------------------------------------------------------------ keyboard
  function onKey(e) {
    if (closed || document.querySelector('.sheet-wrap, .dialog-wrap')) return;
    if (e.target && /INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) return;
    if (['ArrowRight', 'PageDown', ' '].includes(e.key)) { e.preventDefault(); engine.next(); }
    else if (['ArrowLeft', 'PageUp'].includes(e.key)) { e.preventDefault(); engine.prev(); }
    else if (e.key === 'Escape') { if (focus) setFocus(false); else if (chrome) setChrome(false); else close(); }
  }
  document.addEventListener('keydown', onKey);

  // ------------------------------------------------------------------ panels
  const tone = () => `--paper:${theme().bg};--ink:${settings.textColor || theme().ink};--ink2:${theme().secondary}`;

  function openNavigator() {
    const s = sheet({ title: 'Navigate', tabs: ['Contents', `Bookmarks (${bookmarks.length})`, `Notes (${annotations.length})`], className: 'reader-sheet', tone: tone() });
    const render = (tab) => {
      if (tab === 0) {
        const toc = engine.toc();
        s.body.innerHTML = (book.format === 'PDF' ? '<button class="link-btn" data-goto>Go to page…</button>' : '') +
          (toc.length ? `<ul class="toc">${toc.map((t, i) => `<li><button class="${t.current ? 'cur' : ''}" style="padding-left:${16 + t.depth * 16}px" data-i="${i}"><span>${esc(t.title)}</span>${t.trailing ? `<small>${esc(t.trailing)}</small>` : ''}</button></li>`).join('')}</ul>` : '<p class="empty">This document has no table of contents.</p>');
        s.body.querySelectorAll('[data-i]').forEach((b) => b.addEventListener('click', () => { toc[+b.dataset.i].open(); s.close(); setChrome(false); }));
        const g = s.body.querySelector('[data-goto]');
        if (g) g.addEventListener('click', async () => {
          const v = await dialog({ title: 'Go to page', input: { value: String(engine.page + 1) }, buttons: [{ label: 'Cancel', value: null }, { label: 'Go', value: true, primary: true }] });
          const n = parseInt(v, 10);
          if (n >= 1 && n <= engine.count) { engine.goTo(n - 1); s.close(); setChrome(false); }
        });
        const cur = s.body.querySelector('.cur');
        if (cur) cur.scrollIntoView({ block: 'center' });
      } else if (tab === 1) {
        const list = [...bookmarks].sort((a, b) => a.position - b.position);
        s.body.innerHTML = list.length ? `<ul class="toc">${list.map((b) => `<li><button data-id="${b.id}"><span>${esc(b.label)}</span></button><button class="icon-btn" data-del="${b.id}" aria-label="Remove bookmark">${icon('close', 18)}</button></li>`).join('')}</ul>` : '<p class="empty">No bookmarks yet. Tap the bookmark icon at the top to mark a page.</p>';
        s.body.querySelectorAll('[data-id]').forEach((b) => b.addEventListener('click', () => { engine.goToLocator(bookmarks.find((x) => x.id === b.dataset.id).locator); s.close(); setChrome(false); }));
        s.body.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => { await db.del('bookmarks', b.dataset.del); bookmarks = bookmarks.filter((x) => x.id !== b.dataset.del); render(1); update(); }));
      } else {
        const list = [...annotations].sort((a, b) => a.position - b.position);
        s.body.innerHTML = list.length ? `<ul class="anns">${list.map((a) => `<li><button data-id="${a.id}"><i style="background:${COLORS.find((c) => c.id === a.color).hex}"></i><span><small>${esc(a.label)}</small>${esc(a.text)}${a.note ? `<em>${esc(a.note)}</em>` : ''}</span></button></li>`).join('')}</ul>` : '<p class="empty">Select text to highlight it or add a note.</p>';
        s.body.querySelectorAll('[data-id]').forEach((b) => b.addEventListener('click', () => { engine.goToAnnotation(annotations.find((x) => x.id === b.dataset.id)); s.close(); setChrome(false); }));
      }
    };
    s.el.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => { s.el.querySelectorAll('.tab').forEach((x) => x.classList.toggle('on', x === t)); render(+t.dataset.tab); }));
    render(0);
  }

  function openSearch(seed) {
    const s = sheet({ title: 'Search this book', className: 'reader-sheet', tone: tone() });
    s.body.innerHTML = `<form class="search-form"><input type="search" placeholder="Search for words or phrases" value="${esc(seed)}" aria-label="Search text"><button class="btn primary">Search</button></form><div class="search-status"></div><ul class="hits"></ul>`;
    const input = s.body.querySelector('input');
    let ctrl = null;
    const run = () => {
      const q = input.value.trim();
      if (ctrl) ctrl.abort();
      if (q.length < 2) return;
      ctrl = new AbortController();
      const status = s.body.querySelector('.search-status');
      status.textContent = 'Searching…';
      engine.search(q, (hits, p) => {
        status.textContent = p < 1 ? `Searching… ${hits.length} found` : `${hits.length}${hits.length >= 500 ? '+' : ''} results`;
        const ul = s.body.querySelector('.hits');
        ul.innerHTML = hits.map((hit, i) => `<li><button data-i="${i}"><small>${esc(hit.label)}</small>…${esc(hit.before)}<mark>${esc(hit.match)}</mark>${esc(hit.after)}…</button></li>`).join('');
        ul.querySelectorAll('[data-i]').forEach((b) => b.addEventListener('click', () => { engine.openHit(hits[+b.dataset.i]); s.close(); setChrome(false); }));
      }, ctrl.signal).catch(() => { status.textContent = 'Search failed.'; });
    };
    s.body.querySelector('form').addEventListener('submit', (e) => { e.preventDefault(); run(); });
    if (seed) run(); else setTimeout(() => input.focus(), 120);
  }

  function openPages() {
    const s = sheet({ title: 'Pages', className: 'reader-sheet', tone: tone() });
    s.body.innerHTML = `<div class="thumbs">${Array.from({ length: engine.count }, (_, i) => `<button data-p="${i}" class="${i === engine.page ? 'cur' : ''}"><canvas></canvas><span>${i + 1}</span></button>`).join('')}</div>`;
    const io = new IntersectionObserver((entries) => {
      for (const en of entries) if (en.isIntersecting) { io.unobserve(en.target); engine.thumbnail(+en.target.dataset.p, en.target.querySelector('canvas')); }
    }, { root: s.el.querySelector('.sheet') });
    s.body.querySelectorAll('[data-p]').forEach((b) => { io.observe(b); b.addEventListener('click', () => { engine.goTo(+b.dataset.p); s.close(); setChrome(false); }); });
    const cur = s.body.querySelector('.cur');
    if (cur) setTimeout(() => cur.scrollIntoView({ block: 'center' }), 60);
  }

  function openSettings() {
    const tabs = book.format === 'EPUB' ? ['Text', 'Page', 'Display', 'Reading'] : ['Page', 'Display', 'Reading'];
    const s = sheet({ title: 'Reading settings', tabs, className: 'reader-sheet settings-sheet', tone: tone() });
    let tab = 0;
    const seg = (key, opts) => `<div class="seg" role="radiogroup">${opts.map(([v, l]) => `<button role="radio" aria-checked="${settings[key] === v}" class="${settings[key] === v ? 'on' : ''}" data-set="${key}" data-val='${JSON.stringify(v)}'>${esc(l)}</button>`).join('')}</div>`;
    const slider = (key, label, min, max, step, fmt) => `<label class="sl"><span>${esc(label)}<b>${fmt(settings[key])}</b></span><input type="range" min="${min}" max="${max}" step="${step}" value="${settings[key]}" data-range="${key}"></label>`;
    const toggle = (key, label, hint) => `<label class="tg"><span>${esc(label)}${hint ? `<small>${esc(hint)}</small>` : ''}</span><input type="checkbox" ${settings[key] ? 'checked' : ''} data-toggle="${key}"><i></i></label>`;
    const list = fonts.list();
    const render = () => {
      const name = tabs[tab];
      let html = '';
      if (name === 'Text') {
        html += `<h3>Typeface</h3><div class="chips">${[{ id: 'publisher', name: 'Publisher', css: 'inherit' }, ...list.filter((f) => f.latin)].map((f) => `<button class="fchip ${settings.font === f.id ? 'on' : ''}" data-set="font" data-val='${JSON.stringify(f.id)}'><b style="font-family:${f.css}">Aa</b><small>${esc(f.name)}</small></button>`).join('')}</div>
          <h3>বাংলা typeface</h3><div class="chips">${list.filter((f) => f.bengali).map((f) => `<button class="fchip ${settings.bengaliFont === f.id ? 'on' : ''}" data-set="bengaliFont" data-val='${JSON.stringify(f.id)}'><b style="font-family:${f.css}">অক্ষ</b><small>${esc(f.name)}</small></button>`).join('')}</div>
          ${slider('fontSize', 'Size', 12, 40, 1, (v) => Math.round(v))}
          ${slider('fontWeight', 'Weight', 300, 700, 100, (v) => ({ 300: 'Light', 400: 'Regular', 500: 'Medium', 600: 'Semibold', 700: 'Bold' }[v]))}
          ${slider('lineHeight', 'Line spacing', 1.2, 2.2, 0.05, (v) => (+v).toFixed(2))}
          ${slider('paragraphSpacing', 'Paragraph spacing', 0, 1.6, 0.1, (v) => (+v).toFixed(1) + ' em')}
          ${slider('letterSpacing', 'Letter spacing', -0.02, 0.1, 0.01, (v) => (+v).toFixed(2) + ' em')}
          <h3>Alignment</h3>${seg('align', [['justify', 'Justified'], ['start', 'Left']])}
          ${toggle('hyphenation', 'Hyphenation', 'Breaks long English words at line ends. Bangla is never hyphenated automatically.')}`;
      } else if (name === 'Page') {
        if (book.format === 'EPUB') {
          html += `<h3>Layout</h3>${seg('flow', [['paged', 'Pages'], ['scroll', 'Scroll']])}
            ${slider('margin', 'Margins', 2, 18, 0.5, (v) => Math.round(v) + '%')}
            ${settings.flow === 'scroll' ? slider('readingWidth', 'Reading width', 420, 1000, 20, (v) => v + ' px') : ''}`;
        } else {
          html += `<h3>Layout</h3>${seg('pdfLayout', [['single', 'Single page'], ['spread', 'Two pages'], ['continuous', 'Continuous']])}
            <h3>Zoom</h3>${seg('pdfFit', [['width', 'Fit width'], ['page', 'Fit page'], ['actual', 'Actual size']])}
            <p class="hint">Pinch or Ctrl + scroll to zoom; double-click or double-tap to zoom in and out. Two-page spreads always fit the page.</p>`;
        }
      } else if (name === 'Display') {
        html += `<h3>Paper</h3><div class="papers">${Object.values(THEMES).map((t) => `<button class="paperchip ${settings.theme === t.id ? 'on' : ''}" data-set="theme" data-val='${JSON.stringify(t.id)}' style="--b:${t.bg};--i:${t.ink}" aria-label="${t.label}"><b>Aa</b><small>${t.label}</small></button>`).join('')}</div>
          <h3>Text colour</h3>${seg('textColor', [[null, 'Default'], ['#000000', 'Black'], ['#3A3A3A', 'Soft'], ['#3B2F22', 'Brown']])}
          ${toggle('texture', 'Paper texture', 'A faint grain behind the page.')}
          ${toggle('eink', 'E-Ink mode', 'Pure white page, no animations, highlights as grey patterns.')}
          ${book.format === 'PDF' ? toggle('pdfTint', 'Tint PDF pages', 'Shows pages on the chosen paper. Turn off for exact original colours.') : ''}`;
      } else {
        html += `<h3>Page turn</h3>${seg('pageTurn', [['flip', 'Book flip'], ['slide', 'Slide'], ['none', 'None']])}
          ${book.format === 'EPUB' && settings.pageTurn === 'flip' ? '<p class="hint">Book flip is available for PDFs; EPUB pages slide.</p>' : ''}
          ${toggle('tapZones', 'Tap zones', 'Tap the left or right edge to turn pages; tap the middle for controls.')}
          ${toggle('showProgress', 'Progress line')}
          ${toggle('showPage', book.format === 'PDF' ? 'Page number' : 'Location')}
          ${toggle('showChapter', 'Chapter title')}
          ${toggle('showClock', 'Clock')}`;
      }
      html += `<div class="sheet-foot"><button class="btn ghost" data-reset>Reset this book</button><button class="btn" data-all>Use for all books</button></div>`;
      s.body.innerHTML = html;
    };
    const needsRerender = (key) => !['showProgress', 'showPage', 'showChapter', 'showClock', 'tapZones'].includes(key) && !(book.format === 'PDF' && ['textColor'].includes(key));
    s.body.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-set]');
      if (b) { const key = b.dataset.set; await saveSettings({ ...settings, [key]: JSON.parse(b.dataset.val) }, needsRerender(key)); render(); return; }
      if (e.target.closest('[data-reset]')) { await db.update('books', book.id, { settings: null }); settings = { ...defaults }; applyLook(); engine.applySettings(); render(); update(); return; }
      if (e.target.closest('[data-all]')) { await db.put('kv', { key: 'readerDefaults', value: settings }); toast('These settings are now the default for new books.'); }
    });
    let rangeTimer = null;
    s.body.addEventListener('input', (e) => {
      const r = e.target.closest('[data-range]');
      if (!r) return;
      const key = r.dataset.range;
      settings = { ...settings, [key]: +r.value };
      const lbl = r.parentElement.querySelector('b');
      if (lbl) lbl.textContent = ({ fontSize: (v) => Math.round(v), fontWeight: (v) => ({ 300: 'Light', 400: 'Regular', 500: 'Medium', 600: 'Semibold', 700: 'Bold' }[v]), lineHeight: (v) => (+v).toFixed(2), paragraphSpacing: (v) => (+v).toFixed(1) + ' em', letterSpacing: (v) => (+v).toFixed(2) + ' em', margin: (v) => Math.round(v) + '%', readingWidth: (v) => v + ' px' }[key] || String)(settings[key]);
      clearTimeout(rangeTimer);
      rangeTimer = setTimeout(() => saveSettings(settings, true), 250);
    });
    s.body.addEventListener('change', async (e) => {
      const t = e.target.closest('[data-toggle]');
      if (!t) return;
      const key = t.dataset.toggle;
      await saveSettings({ ...settings, [key]: t.checked }, needsRerender(key));
    });
    s.el.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => { tab = +t.dataset.tab; s.el.querySelectorAll('.tab').forEach((x) => x.classList.toggle('on', x === t)); render(); }));
    render();
  }

  // ------------------------------------------------------------------ resize & sessions
  let rz = null;
  const ro = new ResizeObserver(() => { clearTimeout(rz); rz = setTimeout(() => { if (engine.format === 'PDF' && engine.doc) engine.relayout(); else if (engine.format === 'EPUB' && engine.book) engine.applySettings(); }, 250); });
  ro.observe(content);

  async function endSession() {
    const ms = Date.now() - sessionStart;
    if (ms >= 10000) await db.put('sessions', { id: uid(), bookId: book.id, startedAt: sessionStart, ms, turns, day: dayKey(sessionStart) });
    sessionStart = Date.now();
    turns = 0;
  }
  const onVis = () => { if (document.visibilityState === 'hidden') { endSession(); save(); stopSpeech(); } else sessionStart = Date.now(); };
  document.addEventListener('visibilitychange', onVis);
  window.addEventListener('pagehide', onVis);

  async function close() {
    if (closed) return;
    closed = true;
    stopSpeech();
    clearInterval(clock);
    clearTimeout(saveTimer);
    await save().catch(() => {});
    await endSession().catch(() => {});
    document.removeEventListener('keydown', onKey);
    document.removeEventListener('visibilitychange', onVis);
    window.removeEventListener('pagehide', onVis);
    ro.disconnect();
    engine.destroy();
    root.remove();
    document.body.classList.remove('reading');
    $$('.sheet-wrap').forEach((el) => el.remove());
    app.onReaderClosed();
  }

  // Jump to a passage when opened from Notes.
  return {
    close,
    async jumpTo(annotationId) {
      const a = annotations.find((x) => x.id === annotationId);
      if (!a) return;
      setTimeout(() => engine.goToAnnotation(a), engine.format === 'EPUB' ? 500 : 200);
    },
  };
}
