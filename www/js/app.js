// PAPER web app: library, notes, statistics, settings, import, install.
import { db, uid, requestPersistence } from './db.js';
import { fonts, GOOGLE_FONTS_CSS } from './fonts.js';
import { $, $$, dialog, download, esc, fmtMinutes, h, icon, native, pickFiles, sheet, toast } from './ui.js';
import { EpubBook } from './epub.js';
import { pdfImportInfo } from './pdf-engine.js';
import { COLORS, openReader } from './reader.js';

const view = $('#view');
const state = { books: [], collections: [], app: {}, filter: 'all', query: '', reader: null, installEvent: null };
const SAMPLE_ENG = 'The office of the “first” affinity: fluffy fields, the ffl and fi ligatures, quotes, dashes — and figures 1234567890.';
const SAMPLE_BN = 'বাংলা লিপির সৌন্দর্য তার যুক্তাক্ষরে: ক্ষ, জ্ঞ, ঙ্ক, ন্ত্র, স্ত্র, ক্ত, ষ্ণ, হ্ম, শ্চ, দ্ধ। কার ও ফলা: কি কী কু কূ কৃ কে কৈ কো কৌ, প্র ক্র ত্য ম্ল র্ক। বিজ্ঞান, স্বাতন্ত্র্য, উজ্জ্বল, সম্প্রদায়, রাষ্ট্র।';

// ---------------------------------------------------------------- boot
async function boot() {
  state.app = ((await db.get('kv', 'app')) || {}).value || { theme: 'system', layout: 'grid', sort: 'opened', reduceMotion: false, samplesOffered: false };
  applyAppTheme();
  await fonts.load();
  await refresh();
  window.addEventListener('hashchange', route);
  route();
  if (native()) setupNativeApp();
  if (!native() && 'serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => { /* not available in previews */ });
  }
  requestPersistence();
  window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); state.installEvent = e; renderNav(); if (location.hash === '#settings') route(); });
  window.addEventListener('appinstalled', () => { state.installEvent = null; toast('PAPER is installed.'); });
  if ('launchQueue' in window) {
    window.launchQueue.setConsumer(async (params) => {
      if (!params.files || !params.files.length) return;
      const files = await Promise.all(params.files.map((f) => f.getFile()));
      const added = await importFiles(files);
      if (added.length === 1) openBook(added[0].id);
    });
  }
  document.addEventListener('dragover', (e) => { if (!state.reader) { e.preventDefault(); document.body.classList.add('dropping'); } });
  document.addEventListener('dragleave', (e) => { if (!e.relatedTarget) document.body.classList.remove('dropping'); });
  document.addEventListener('drop', (e) => {
    document.body.classList.remove('dropping');
    if (state.reader) return;
    e.preventDefault();
    const files = Array.from(e.dataTransfer.files || []);
    if (files.length) importFiles(files);
  });
}

/** Android app (Capacitor): hardware Back closes panels, then the book, then goes Home, then exits. */
function setupNativeApp() {
  const { App } = window.Capacitor.Plugins;
  if (!App) return;
  App.addListener('backButton', () => {
    const panel = document.querySelector('.dialog-wrap, .sheet-wrap.open');
    if (panel) { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); if (panel.isConnected && panel.classList.contains('dialog-wrap')) panel.remove(); return; }
    if (state.reader) { state.reader.close(); return; }
    const cur = (location.hash || '#home').slice(1);
    if (cur !== 'home') { go(cur === 'typography' ? 'settings' : 'home'); return; }
    App.exitApp();
  });
}

async function saveApp(patch) {
  state.app = { ...state.app, ...patch };
  await db.put('kv', { key: 'app', value: state.app });
  applyAppTheme();
}

function applyAppTheme() {
  const t = state.app.theme || 'system';
  if (t === 'system') document.documentElement.removeAttribute('data-theme'); else document.documentElement.setAttribute('data-theme', t);
  const dark = t === 'dark' || (t === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  const meta = document.querySelector('meta[name=theme-color]');
  if (meta && !state.reader) meta.content = dark ? '#151515' : '#F7F6F2';
}

async function refresh() {
  state.books = await db.all('books');
  state.collections = await db.all('collections');
}

// ---------------------------------------------------------------- routing
const ROUTES = { home: renderHome, library: renderLibrary, notes: renderNotes, stats: renderStats, settings: renderSettings, typography: renderTypography };
function route() {
  const name = (location.hash || '#home').slice(1);
  const fn = ROUTES[name] || (name.startsWith('collection-') ? () => renderCollection(name.slice(11)) : renderHome);
  renderNav();
  fn();
  view.focus({ preventScroll: true });
  window.scrollTo(0, 0);
}
function go(name) { if (location.hash === '#' + name) route(); else location.hash = name; }

function renderNav() {
  const cur = (location.hash || '#home').slice(1);
  const items = [['home', 'Home', 'home'], ['library', 'Library', 'library'], ['notes', 'Notes', 'notes'], ['stats', 'Stats', 'stats'], ['settings', 'Settings', 'settings']];
  $('#nav').innerHTML = items.map(([id, label, ic]) => `<a href="#${id}" class="${cur === id || (id === 'settings' && cur === 'typography') ? 'on' : ''}" aria-label="${label}" ${cur === id ? 'aria-current="page"' : ''}>${icon(ic)}<span>${label}</span></a>`).join('');
}

// ---------------------------------------------------------------- import
async function sha256(buf) {
  const d = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(d)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function importFiles(files) {
  const added = [];
  const bar = $('#busy');
  bar.hidden = false;
  let dup = 0;
  for (const f of files) {
    try {
      const buf = await f.arrayBuffer();
      const head = new Uint8Array(buf.slice(0, 5));
      const sig = String.fromCharCode(...head);
      const format = sig.startsWith('%PDF') ? 'PDF' : sig.startsWith('PK') ? 'EPUB' : /\.pdf$/i.test(f.name) ? 'PDF' : /\.epub$/i.test(f.name) ? 'EPUB' : null;
      if (!format) { toast(`${f.name}: only PDF and EPUB files are supported.`); continue; }
      const hash = await sha256(buf);
      const existing = state.books.find((b) => b.hash === hash);
      if (existing) { dup++; added.push(existing); continue; }
      const blob = new Blob([buf], { type: format === 'PDF' ? 'application/pdf' : 'application/epub+zip' });
      const clean = f.name.replace(/\.[^.]+$/, '').replace(/[_]+/g, ' ').trim() || 'Untitled';
      let rec = { id: uid(), format, size: buf.byteLength, hash, addedAt: Date.now(), lastOpenedAt: null, progress: 0, locator: null, favourite: false, finished: false, finishedAt: null, settings: null, source: f.name };
      if (format === 'EPUB') {
        const book = await EpubBook.open(blob);
        const m = book.metadata;
        let cover = null;
        if (m.coverPath) cover = await book.zip.blob(m.coverPath, book.mediaType(m.coverPath));
        rec = { ...rec, title: m.title || clean, author: m.authors.join(', '), language: m.language, publisher: m.publisher, description: m.description, cover };
        book.close();
      } else {
        const info = await pdfImportInfo(blob);
        rec = { ...rec, title: info.title || clean, author: info.author || '', cover: info.cover, pages: info.pages };
      }
      await db.put('files', { id: rec.id, blob });
      await db.put('books', rec);
      state.books.push(rec);
      added.push(rec);
    } catch (e) {
      toast(`${f.name}: ${e.message || 'could not be imported.'}`);
    }
  }
  bar.hidden = true;
  const n = added.length - dup;
  if (n > 0 || dup > 0) toast([n > 0 ? `Added ${n} ${n === 1 ? 'book' : 'books'}` : '', dup ? `${dup} already in your library` : ''].filter(Boolean).join(' · '));
  await refresh();
  if (!state.reader) route();
  return added;
}

async function importDialog() {
  const files = await pickFiles('.pdf,.epub,application/pdf,application/epub+zip');
  if (files.length) importFiles(files);
}

async function addSamples() {
  const names = ['the-quiet-page.epub', 'the-paper-primer.pdf'];
  const files = [];
  for (const n of names) {
    try { const r = await fetch(new URL(`../samples/${n}`, import.meta.url)); if (r.ok) files.push(new File([await r.blob()], n)); } catch (e) { /* ignore */ }
  }
  await saveApp({ samplesOffered: true });
  if (files.length) await importFiles(files); else toast('Sample books could not be loaded.');
}

// ---------------------------------------------------------------- shared bits
const coverUrls = new Map();
function coverUrl(b) {
  if (!b.cover) return null;
  if (!coverUrls.has(b.id)) coverUrls.set(b.id, URL.createObjectURL(b.cover));
  return coverUrls.get(b.id);
}

function cover(b, progress = false) {
  const url = coverUrl(b);
  return `<div class="cover${b.finished ? ' done' : ''}">
    ${url ? `<img src="${url}" alt="" loading="lazy">` : `<div class="typeset"><hr><b>${esc(b.title)}</b>${b.author ? `<small>${esc(b.author)}</small>` : ''}<hr><em>${b.format}</em></div>`}
    ${b.finished ? '<span class="badge">Read</span>' : ''}
  </div>${progress ? `<div class="pbar" role="progressbar" aria-valuenow="${Math.round(b.progress * 100)}" aria-label="${Math.round(b.progress * 100)}% read"><i style="width:${(b.progress * 100).toFixed(1)}%"></i></div>` : ''}`;
}

function bookTile(b, progress) {
  return `<button class="tile" data-book="${b.id}" aria-label="${esc(b.title)}${b.author ? ', ' + esc(b.author) : ''}">${cover(b, progress)}<span class="t">${esc(b.title)}</span>${b.author ? `<span class="a">${esc(b.author)}</span>` : ''}</button>`;
}

function wireBooks(root) {
  root.querySelectorAll('[data-book]').forEach((el) => {
    el.addEventListener('click', () => openBook(el.dataset.book));
    el.addEventListener('contextmenu', (e) => { e.preventDefault(); bookActions(el.dataset.book); });
    let t = null;
    el.addEventListener('pointerdown', () => { t = setTimeout(() => { t = 'fired'; bookActions(el.dataset.book); }, 520); });
    const cancel = () => { if (t !== 'fired') clearTimeout(t); };
    el.addEventListener('pointerup', (e) => { if (t === 'fired') { e.preventDefault(); el.addEventListener('click', (ev) => ev.stopImmediatePropagation(), { once: true, capture: true }); } cancel(); t = null; });
    el.addEventListener('pointerleave', cancel);
  });
  root.querySelectorAll('[data-more]').forEach((el) => el.addEventListener('click', (e) => { e.stopPropagation(); bookActions(el.dataset.more); }));
}

const greeting = () => { const hr = new Date().getHours(); return hr < 5 ? 'Reading late' : hr < 12 ? 'Good morning' : hr < 17 ? 'Good afternoon' : hr < 22 ? 'Good evening' : 'Reading late'; };

// ---------------------------------------------------------------- home
function renderHome() {
  const b = state.books;
  const byOpened = b.filter((x) => x.lastOpenedAt).sort((x, y) => y.lastOpenedAt - x.lastOpenedAt);
  const reading = byOpened.filter((x) => x.progress > 0 && !x.finished);
  const recent = [...b].sort((x, y) => y.addedAt - x.addedAt).slice(0, 12);
  const fav = b.filter((x) => x.favourite);
  const done = b.filter((x) => x.finished).sort((x, y) => (y.finishedAt || 0) - (x.finishedAt || 0));
  const row = (title, list, progress, more) => list.length ? `<section class="row"><div class="row-h"><h2>${title}</h2>${more ? `<a href="#library" data-filter="${more}">See all</a>` : ''}</div><div class="shelf-row">${list.map((x) => bookTile(x, progress)).join('')}</div></section>` : '';
  const cur = reading[0];
  view.innerHTML = `<header class="page-h">
      <div><p class="eyebrow">PAPER</p><h1>${greeting()}</h1></div>
      <button class="glass round" data-import aria-label="Import books">${icon('plus')}</button>
    </header>
    ${!b.length ? `<section class="empty-shelf">
        <svg viewBox="0 0 220 120" class="shelf-art" aria-hidden="true"><path d="M10 104h200" stroke="currentColor" stroke-width="2"/><rect x="40" y="34" width="22" height="70" rx="2" fill="currentColor" opacity=".85"/><rect x="66" y="22" width="18" height="82" rx="2" fill="currentColor" opacity=".55"/><rect x="88" y="40" width="26" height="64" rx="2" fill="currentColor" opacity=".3"/><path d="M122 104l18-66 14 4-18 66z" fill="currentColor" opacity=".7"/></svg>
        <h2>Your shelf is empty</h2>
        <p>Add PDF and EPUB books from this device. PAPER keeps a private copy, so they stay readable offline. Nothing is uploaded.</p>
        <div class="btns"><button class="btn primary" data-import>${icon('plus', 18)} Import books</button>${!state.app.samplesOffered ? '<button class="btn ghost" data-samples>Add sample books</button>' : ''}</div>
        <p class="hint">Tip: you can also drag files onto this window.</p>
      </section>` : ''}
    ${cur ? `<button class="continue glass" data-book="${cur.id}" aria-label="Continue reading ${esc(cur.title)}">
        ${cover(cur)}
        <div><p class="eyebrow">Continue reading</p><h2>${esc(cur.title)}</h2>${cur.author ? `<p class="muted">${esc(cur.author)}</p>` : ''}
        <div class="pbar big"><i style="width:${(cur.progress * 100).toFixed(1)}%"></i></div><p class="muted small">${Math.round(cur.progress * 100)}% read</p></div>
      </button>` : ''}
    ${row('Continue reading', reading.slice(1), true)}
    ${row('Recently added', recent, false, 'all')}
    ${row('Recently opened', byOpened.slice(0, 12).length > 1 ? byOpened.slice(0, 12) : [], true)}
    ${state.collections.length ? `<section class="row"><div class="row-h"><h2>Collections</h2></div><div class="shelf-row">${state.collections.map((c) => `<a class="coll glass" href="#collection-${c.id}">${icon('collection')}<b>${esc(c.name)}</b><small>${c.bookIds.filter((id) => b.some((x) => x.id === id)).length} books</small></a>`).join('')}</div></section>` : ''}
    ${row('Favourites', fav, false, 'favourites')}
    ${row('Finished', done, false, 'finished')}
    ${b.length ? `<a class="link-btn" href="#library">Your library · ${b.length} ${b.length === 1 ? 'book' : 'books'}</a>` : ''}`;
  wireBooks(view);
  view.querySelectorAll('[data-import]').forEach((x) => x.addEventListener('click', importDialog));
  const s = view.querySelector('[data-samples]');
  if (s) s.addEventListener('click', addSamples);
  view.querySelectorAll('[data-filter]').forEach((a) => a.addEventListener('click', () => { state.filter = a.dataset.filter; }));
}

// ---------------------------------------------------------------- library
const FILTERS = [['all', 'All'], ['reading', 'Reading'], ['unread', 'Unread'], ['favourites', 'Favourites'], ['finished', 'Finished'], ['pdf', 'PDF'], ['epub', 'EPUB']];
const SORTS = [['opened', 'Last opened'], ['added', 'Date added'], ['title', 'Title'], ['author', 'Author']];

function visibleBooks(list) {
  const q = state.query.trim().toLowerCase();
  const f = state.filter;
  const out = list.filter((b) => (!q || b.title.toLowerCase().includes(q) || (b.author || '').toLowerCase().includes(q) || (b.source || '').toLowerCase().includes(q))
    && (f === 'all' || (f === 'reading' && b.progress > 0 && !b.finished) || (f === 'unread' && !b.progress && !b.finished) || (f === 'favourites' && b.favourite)
      || (f === 'finished' && b.finished) || (f === 'pdf' && b.format === 'PDF') || (f === 'epub' && b.format === 'EPUB')));
  const s = state.app.sort || 'opened';
  const by = {
    opened: (a, b) => (b.lastOpenedAt || b.addedAt) - (a.lastOpenedAt || a.addedAt),
    added: (a, b) => b.addedAt - a.addedAt,
    title: (a, b) => a.title.localeCompare(b.title),
    author: (a, b) => (a.author || '￿').localeCompare(b.author || '￿') || a.title.localeCompare(b.title),
  }[s];
  return out.sort(by);
}

function booksMarkup(list) {
  const layout = state.app.layout || 'grid';
  if (!list.length) return `<p class="empty">${state.books.length ? 'No books match.' : 'No books yet. Use + to import PDF or EPUB files.'}</p>`;
  if (layout === 'list') {
    return `<ul class="list">${list.map((b) => `<li><button class="lrow" data-book="${b.id}">${cover(b)}<span><b>${esc(b.title)}</b>${b.author ? `<small>${esc(b.author)}</small>` : ''}
      <span class="meta"><span class="pbar"><i style="width:${(b.progress * 100).toFixed(1)}%"></i></span>${b.finished ? 'Finished' : b.progress ? Math.round(b.progress * 100) + '%' : 'New'} · ${b.format}${b.pages ? ` · ${b.pages} pages` : ''}</span></span></button>
      <button class="icon-btn" data-more="${b.id}" aria-label="More for ${esc(b.title)}">${icon('more')}</button></li>`).join('')}</ul>`;
  }
  if (layout === 'shelf') {
    const rows = [];
    for (let i = 0; i < list.length; i += 4) rows.push(list.slice(i, i + 4));
    return `<div class="shelves">${rows.map((r) => `<div class="shelf">${r.map((b) => `<button class="tile" data-book="${b.id}" aria-label="${esc(b.title)}">${cover(b)}</button>`).join('')}</div>`).join('')}</div>`;
  }
  return `<div class="grid">${list.map((b) => bookTile(b, b.progress > 0 && !b.finished)).join('')}</div>`;
}

function renderLibrary() {
  const layout = state.app.layout || 'grid';
  view.innerHTML = `<header class="page-h"><div><h1>Library</h1><p class="muted">${state.books.length} ${state.books.length === 1 ? 'book' : 'books'}</p></div>
      <div class="actions">
        <label class="sortsel">${icon('sort', 20)}<select aria-label="Sort by">${SORTS.map(([v, l]) => `<option value="${v}" ${state.app.sort === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
        <div class="seg small" role="radiogroup" aria-label="Layout">${[['grid', 'grid'], ['list', 'list'], ['shelf', 'shelf']].map(([v, ic]) => `<button role="radio" aria-checked="${layout === v}" class="${layout === v ? 'on' : ''}" data-layout="${v}" aria-label="${v}">${icon(ic, 18)}</button>`).join('')}</div>
        <button class="glass round" data-import aria-label="Import books">${icon('plus')}</button>
      </div></header>
    <div class="searchbar glass">${icon('search', 20)}<input type="search" placeholder="Search title or author" value="${esc(state.query)}" aria-label="Search library"></div>
    <div class="chips filters">${FILTERS.map(([v, l]) => `<button class="chip ${state.filter === v ? 'on' : ''}" data-f="${v}">${l}</button>`).join('')}</div>
    <div class="books">${booksMarkup(visibleBooks(state.books))}</div>`;
  const books = view.querySelector('.books');
  wireBooks(books);
  view.querySelector('[data-import]').addEventListener('click', importDialog);
  view.querySelector('select').addEventListener('change', async (e) => { await saveApp({ sort: e.target.value }); renderLibrary(); });
  view.querySelectorAll('[data-layout]').forEach((b) => b.addEventListener('click', async () => { await saveApp({ layout: b.dataset.layout }); renderLibrary(); }));
  view.querySelectorAll('[data-f]').forEach((b) => b.addEventListener('click', () => { state.filter = b.dataset.f; renderLibrary(); }));
  const input = view.querySelector('.searchbar input');
  input.addEventListener('input', () => { state.query = input.value; books.innerHTML = booksMarkup(visibleBooks(state.books)); wireBooks(books); });
}

function renderCollection(id) {
  const c = state.collections.find((x) => x.id === id);
  if (!c) { go('home'); return; }
  const list = state.books.filter((b) => c.bookIds.includes(b.id));
  view.innerHTML = `<header class="page-h"><div><a class="back" href="#home">${icon('back', 18)} Home</a><h1>${esc(c.name)}</h1><p class="muted">${list.length} books</p></div>
    <div class="actions"><button class="btn ghost" data-rename>Rename</button><button class="btn ghost" data-delete>Delete</button></div></header>
    <div class="books">${list.length ? `<div class="grid">${list.map((b) => bookTile(b, b.progress > 0)).join('')}</div>` : '<p class="empty">This collection is empty. Long-press (or right-click) a book and choose Collections to add it.</p>'}</div>`;
  wireBooks(view);
  view.querySelector('[data-rename]').addEventListener('click', async () => {
    const v = await dialog({ title: 'Rename collection', input: { value: c.name }, buttons: [{ label: 'Cancel', value: null }, { label: 'Save', value: true, primary: true }] });
    if (v && v.trim()) { await db.put('collections', { ...c, name: v.trim() }); await refresh(); renderCollection(id); }
  });
  view.querySelector('[data-delete]').addEventListener('click', async () => {
    const ok = await dialog({ title: 'Delete collection?', body: '<p>The books stay in your library.</p>', buttons: [{ label: 'Cancel', value: false }, { label: 'Delete', value: true, primary: true }] });
    if (ok) { await db.del('collections', id); await refresh(); go('home'); }
  });
}

// ---------------------------------------------------------------- book actions
async function bookActions(id) {
  const b = state.books.find((x) => x.id === id);
  if (!b) return;
  const s = sheet({ title: b.title });
  const kb = (b.size / 1048576).toFixed(1);
  s.body.innerHTML = `<div class="book-head">${cover(b)}<div><p>${esc(b.author || 'Unknown author')}</p><p class="muted small">${b.format} · ${kb} MB${b.pages ? ` · ${b.pages} pages` : ''} · ${b.finished ? 'Finished' : Math.round(b.progress * 100) + '% read'}</p>
      <p class="muted small">Added ${new Date(b.addedAt).toLocaleDateString()}${b.language ? ` · ${esc(b.language)}` : ''}${b.publisher ? ` · ${esc(b.publisher)}` : ''}</p></div></div>
    ${b.description ? `<p class="desc">${esc(b.description)}</p>` : ''}
    <div class="menu">
      <button data-a="open">${icon('library')} ${b.progress ? 'Continue reading' : 'Start reading'}</button>
      <button data-a="fav">${icon(b.favourite ? 'starOn' : 'star')} ${b.favourite ? 'Remove from favourites' : 'Add to favourites'}</button>
      <button data-a="coll">${icon('collection')} Collections…</button>
      <button data-a="done">${icon('check')} ${b.finished ? 'Mark as unread' : 'Mark as finished'}</button>
      <button data-a="edit">${icon('note')} Edit title & author</button>
      <button data-a="del">${icon('trash')} Remove from library</button>
    </div>`;
  s.body.addEventListener('click', async (e) => {
    const a = e.target.closest('[data-a]');
    if (!a) return;
    const act = a.dataset.a;
    if (act === 'open') { s.close(); openBook(id); return; }
    if (act === 'fav') await db.update('books', id, { favourite: !b.favourite });
    if (act === 'done') await db.update('books', id, { finished: !b.finished, finishedAt: b.finished ? null : Date.now(), progress: b.finished ? b.progress : Math.max(b.progress, 1) });
    if (act === 'edit') {
      s.close();
      const t = await dialog({ title: 'Title', input: { value: b.title }, buttons: [{ label: 'Cancel', value: null }, { label: 'Next', value: true, primary: true }] });
      if (t === null) return;
      const au = await dialog({ title: 'Author', input: { value: b.author || '' }, buttons: [{ label: 'Cancel', value: null }, { label: 'Save', value: true, primary: true }] });
      if (au === null) return;
      await db.update('books', id, { title: t.trim() || b.title, author: au.trim() });
    }
    if (act === 'coll') { s.close(); collectionPicker(b); return; }
    if (act === 'del') {
      s.close();
      const ok = await dialog({ title: 'Remove this book?', body: `<p>“${esc(b.title)}” and its highlights, notes and bookmarks will be deleted from PAPER on this device. The original file is not affected.</p>`, buttons: [{ label: 'Cancel', value: false }, { label: 'Remove', value: true, primary: true }] });
      if (!ok) return;
      await db.del('books', id); await db.del('files', id);
      await db.delWhere('annotations', 'bookId', id); await db.delWhere('bookmarks', 'bookId', id); await db.delWhere('sessions', 'bookId', id);
      toast(`Removed “${b.title}”`);
    }
    if (act !== 'edit' && act !== 'del') s.close();
    await refresh();
    route();
  });
}

async function collectionPicker(b) {
  const s = sheet({ title: 'Collections' });
  const render = () => {
    s.body.innerHTML = `${state.collections.length ? `<div class="menu">${state.collections.map((c) => `<label class="tg"><span>${esc(c.name)}</span><input type="checkbox" data-c="${c.id}" ${c.bookIds.includes(b.id) ? 'checked' : ''}><i></i></label>`).join('')}</div>` : '<p class="empty">No collections yet.</p>'}
      <form class="search-form"><input placeholder="New collection name" aria-label="New collection name"><button class="btn primary">Create</button></form>`;
  };
  render();
  s.body.addEventListener('change', async (e) => {
    const c = state.collections.find((x) => x.id === e.target.dataset.c);
    if (!c) return;
    const ids = e.target.checked ? [...new Set([...c.bookIds, b.id])] : c.bookIds.filter((x) => x !== b.id);
    await db.put('collections', { ...c, bookIds: ids });
    await refresh();
  });
  s.body.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = s.body.querySelector('form input').value.trim();
    if (!name) return;
    await db.put('collections', { id: uid(), name, bookIds: [b.id], createdAt: Date.now() });
    await refresh();
    render();
  });
}

// ---------------------------------------------------------------- reader
async function openBook(id, annotationId) {
  const b = state.books.find((x) => x.id === id) || (await db.get('books', id));
  if (!b || state.reader) return;
  state.reader = await openReader(b, { onReaderClosed: async () => { state.reader = null; applyAppTheme(); await refresh(); route(); } });
  if (state.reader && annotationId) state.reader.jumpTo(annotationId);
}

// ---------------------------------------------------------------- notes
async function renderNotes() {
  const anns = await db.all('annotations');
  const titles = new Map(state.books.map((b) => [b.id, b.title]));
  const books = [...new Set(anns.map((a) => a.bookId))].filter((id) => titles.has(id));
  let q = '';
  let book = 'all';
  let onlyNotes = false;
  view.innerHTML = `<header class="page-h"><div><h1>Notes &amp; Highlights</h1><p class="muted"><span class="count"></span></p></div>
      <div class="actions"><button class="btn ghost" data-export="md">${icon('download', 18)} Markdown</button><button class="btn ghost" data-export="txt">${icon('download', 18)} Text</button><button class="btn ghost" data-copy>${icon('copy', 18)} Copy</button></div></header>
    <div class="searchbar glass">${icon('search', 20)}<input type="search" placeholder="Search highlights and notes" aria-label="Search notes"></div>
    <div class="chips filters"><button class="chip" data-only>With notes</button><button class="chip on" data-b="all">All books</button>${books.map((id) => `<button class="chip" data-b="${id}">${esc(titles.get(id))}</button>`).join('')}</div>
    <ul class="notes"></ul>`;
  const list = view.querySelector('.notes');
  const draw = () => {
    const n = q.toLowerCase();
    const items = anns.filter((a) => titles.has(a.bookId) && (book === 'all' || a.bookId === book) && (!onlyNotes || a.note)
      && (!n || a.text.toLowerCase().includes(n) || (a.note || '').toLowerCase().includes(n) || titles.get(a.bookId).toLowerCase().includes(n)))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    view.querySelector('.count').textContent = `${items.length} ${items.length === 1 ? 'item' : 'items'}`;
    list.innerHTML = items.length ? items.map((a) => `<li><i style="background:${(COLORS.find((c) => c.id === a.color) || COLORS[2]).hex}"></i>
      <button class="note-body" data-open="${a.id}"><small>${esc(titles.get(a.bookId))} · ${esc(a.label)}</small><q>${esc(a.text)}</q>${a.note ? `<p>${esc(a.note)}</p>` : ''}</button>
      <span class="note-actions"><button class="icon-btn" data-edit="${a.id}" aria-label="Edit note">${icon('note', 18)}</button><button class="icon-btn" data-del="${a.id}" aria-label="Delete">${icon('trash', 18)}</button></span></li>`).join('')
      : '<p class="empty">Highlights and notes you make while reading appear here. Select text in a book to start.</p>';
  };
  draw();
  view.querySelector('.searchbar input').addEventListener('input', (e) => { q = e.target.value; draw(); });
  view.querySelectorAll('[data-b]').forEach((c) => c.addEventListener('click', () => { book = c.dataset.b; view.querySelectorAll('[data-b]').forEach((x) => x.classList.toggle('on', x === c)); draw(); }));
  view.querySelector('[data-only]').addEventListener('click', (e) => { onlyNotes = !onlyNotes; e.currentTarget.classList.toggle('on', onlyNotes); draw(); });
  list.addEventListener('click', async (e) => {
    const o = e.target.closest('[data-open]');
    if (o) { const a = anns.find((x) => x.id === o.dataset.open); openBook(a.bookId, a.id); return; }
    const ed = e.target.closest('[data-edit]');
    if (ed) {
      const a = anns.find((x) => x.id === ed.dataset.edit);
      const v = await dialog({ title: 'Note', body: `<blockquote>${esc(a.text.slice(0, 240))}</blockquote>`, input: { rows: 5, value: a.note || '' }, buttons: [{ label: 'Cancel', value: null }, { label: 'Save', value: true, primary: true }] });
      if (v === null) return;
      Object.assign(a, await db.update('annotations', a.id, { note: v.trim() || null, updatedAt: Date.now() }));
      draw();
    }
    const del = e.target.closest('[data-del]');
    if (del) { await db.del('annotations', del.dataset.del); anns.splice(anns.findIndex((x) => x.id === del.dataset.del), 1); draw(); }
  });
  const exportText = (md) => {
    const items = anns.filter((a) => titles.has(a.bookId) && (book === 'all' || a.bookId === book));
    const date = new Date().toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' });
    let out = md ? `# Highlights & Notes\n\n_Exported from PAPER on ${date}_\n\n` : `HIGHLIGHTS & NOTES\nExported from PAPER on ${date}\n\n`;
    for (const b of state.books.filter((x) => items.some((a) => a.bookId === x.id)).sort((x, y) => x.title.localeCompare(y.title))) {
      out += md ? `## ${b.title}${b.author ? ' — ' + b.author : ''}\n\n` : `${b.title.toUpperCase()}${b.author ? ' by ' + b.author : ''}\n${'='.repeat(40)}\n\n`;
      for (const a of items.filter((x) => x.bookId === b.id).sort((x, y) => x.position - y.position)) {
        out += md ? `**${a.label}**\n\n${a.text.split('\n').map((l) => '> ' + l).join('\n')}\n${a.note ? `\nNote: ${a.note}\n` : ''}\n---\n\n` : `[${a.label}]\n"${a.text}"\n${a.note ? `Note: ${a.note}\n` : ''}\n`;
      }
    }
    if (!items.length) out += md ? '_No highlights or notes yet._\n' : 'No highlights or notes yet.\n';
    return out;
  };
  view.querySelectorAll('[data-export]').forEach((b) => b.addEventListener('click', () => {
    const md = b.dataset.export === 'md';
    download(`PAPER highlights.${md ? 'md' : 'txt'}`, new Blob([exportText(md)], { type: md ? 'text/markdown' : 'text/plain' }));
  }));
  view.querySelector('[data-copy]').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(exportText(true)); toast('Copied as Markdown'); } catch (e) { toast('Copy isn’t allowed here.'); }
  });
}

// ---------------------------------------------------------------- stats
async function renderStats() {
  const sessions = await db.all('sessions');
  const day = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const minutesBy = new Map();
  for (const s of sessions) minutesBy.set(s.day, (minutesBy.get(s.day) || 0) + s.ms / 60000);
  const today = new Date();
  const back = (n) => { const d = new Date(today); d.setDate(d.getDate() - n); return d; };
  const mins = (d) => Math.round(minutesBy.get(day(d)) || 0);
  let streak = 0;
  let k = mins(today) >= 1 ? 0 : 1;
  while (mins(back(k)) >= 1) { streak++; k++; }
  const active = [...minutesBy.entries()].filter(([, m]) => m >= 1).map(([d]) => d).sort();
  let longest = 0;
  let run = 0;
  let prev = null;
  for (const d of active) {
    const t = new Date(d + 'T12:00:00');
    run = prev && (t - prev) / 86400000 < 1.5 ? run + 1 : 1;
    longest = Math.max(longest, run);
    prev = t;
  }
  const total = Math.round(sessions.reduce((a, s) => a + s.ms, 0) / 60000);
  const week = Array.from({ length: 7 }, (_, i) => back(6 - i));
  const weekMax = Math.max(10, ...week.map(mins));
  const weeks = Array.from({ length: 12 }, (_, i) => { let sum = 0; for (let d = 0; d < 7; d++) sum += mins(back((11 - i) * 7 + d)); return sum; });
  const wMax = Math.max(30, ...weeks);
  const heat = Array.from({ length: 35 }, (_, i) => back(34 - i));
  const hMax = Math.max(30, ...heat.map(mins));
  const perBook = state.books.map((b) => [b, Math.round(sessions.filter((s) => s.bookId === b.id).reduce((a, s) => a + s.ms, 0) / 60000)]).filter(([, m]) => m > 0).sort((a, b) => b[1] - a[1]);
  const bMax = Math.max(1, ...perBook.map(([, m]) => m));
  const turns = sessions.reduce((a, s) => a + (s.turns || 0), 0);
  const pts = weeks.map((v, i) => `${(i / 11) * 100},${100 - (v / wMax) * 92 - 4}`).join(' ');
  view.innerHTML = `<header class="page-h"><div><h1>Reading</h1><p class="muted">Time spent reading, measured while a book is open on this device.</p></div></header>
    <div class="cards">
      <div class="card glass"><small>Today</small><b>${fmtMinutes(mins(today))}</b></div>
      <div class="card glass"><small>Streak</small><b>${streak} ${streak === 1 ? 'day' : 'days'}</b></div>
      <div class="card glass"><small>Total time</small><b>${fmtMinutes(total)}</b></div>
      <div class="card glass"><small>Longest streak</small><b>${longest} d</b></div>
      <div class="card glass"><small>Reading</small><b>${state.books.filter((b) => b.progress > 0 && !b.finished).length}</b></div>
      <div class="card glass"><small>Finished</small><b>${state.books.filter((b) => b.finished).length}</b></div>
      <div class="card glass"><small>Library</small><b>${state.books.length}</b></div>
      <div class="card glass"><small>Page turns</small><b>${turns}</b></div>
    </div>
    <p class="hint pad">Page turns count PDF pages and EPUB screens. EPUBs reflow, so screens are not book pages and no page counts are invented.</p>
    <section class="panel glass"><h2>This week</h2><p class="muted small">Minutes per day</p>
      <div class="bars" role="img" aria-label="${week.map((d) => `${d.toLocaleDateString(undefined, { weekday: 'short' })} ${mins(d)} minutes`).join(', ')}">${week.map((d) => `<div><span style="height:${(mins(d) / weekMax) * 100}%"></span><small>${d.toLocaleDateString(undefined, { weekday: 'narrow' })}</small></div>`).join('')}</div></section>
    <section class="panel glass"><h2>Last 12 weeks</h2><p class="muted small">Minutes per week</p>
      <svg class="trend" viewBox="0 0 100 100" preserveAspectRatio="none" role="img" aria-label="Weekly minutes: ${weeks.join(', ')}"><polyline points="${pts}" fill="none" stroke="currentColor" stroke-width="1.6" vector-effect="non-scaling-stroke"/></svg></section>
    <section class="panel glass"><h2>Last 5 weeks</h2><p class="muted small">Each square is a day; darker means more reading</p>
      <div class="heat">${heat.map((d) => { const m = mins(d); return `<i title="${d.toLocaleDateString()}: ${m} min" style="opacity:${m ? 0.2 + 0.8 * Math.min(1, m / hMax) : 0.07}"></i>`; }).join('')}</div></section>
    ${perBook.length ? `<section class="panel glass"><h2>By book</h2>${perBook.slice(0, 8).map(([b, m]) => `<div class="hbar"><span><b>${esc(b.title)}</b><small>${fmtMinutes(m)}</small></span><i><em style="width:${(m / bMax) * 100}%"></em></i></div>`).join('')}</section>` : ''}`;
}

// ---------------------------------------------------------------- settings
async function renderSettings() {
  const est = navigator.storage && navigator.storage.estimate ? await navigator.storage.estimate().catch(() => null) : null;
  const persisted = navigator.storage && navigator.storage.persisted ? await navigator.storage.persisted().catch(() => false) : false;
  const installed = native() || matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  const t = state.app.theme || 'system';
  view.innerHTML = `<header class="page-h"><div><h1>Settings</h1></div></header>
    <h3 class="group-h">Install</h3>
    <section class="panel glass">${installed ? '<p>PAPER is installed on this device.</p>' : state.installEvent
      ? `<p>Install PAPER as an app: it opens in its own window, works offline and can open PDF and EPUB files from your device.</p><button class="btn primary" data-install>${icon('install', 18)} Install PAPER</button>`
      : '<p>To install: in Chrome, open the ⋮ menu and choose <b>Install PAPER</b> (desktop) or <b>Add to Home screen ▸ Install</b> (Android). Installing needs PAPER to be opened from its own web address, not inside a preview.</p>'}</section>
    <h3 class="group-h">Appearance</h3>
    <section class="panel glass"><p>Theme</p><div class="seg" role="radiogroup">${[['system', 'System'], ['light', 'Light'], ['dark', 'Dark']].map(([v, l]) => `<button role="radio" aria-checked="${t === v}" class="${t === v ? 'on' : ''}" data-theme="${v}">${l}</button>`).join('')}</div>
      <p class="hint">The reading page has its own paper colours, set from Aa while reading.</p></section>
    <h3 class="group-h">Reading</h3>
    <section class="panel glass menu">
      <a href="#typography">${icon('text')} Fonts & typography preview <small>Import TTF/OTF fonts, check Bangla rendering</small></a>
      <label class="tg"><span>Reduce motion<small>Turns page animations off everywhere.</small></span><input type="checkbox" data-rm ${state.app.reduceMotion ? 'checked' : ''}><i></i></label>
    </section>
    <h3 class="group-h">Your data</h3>
    <section class="panel glass menu">
      <button data-backup>${icon('download')} Back up library <small>Progress, collections, highlights, notes, bookmarks and stats as JSON. Book files are not included.</small></button>
      <button data-restore>${icon('upload')} Restore from backup <small>Matches records to books already in your library.</small></button>
      <button data-samples>${icon('library')} Add sample books <small>Original test books, including Bangla text.</small></button>
      <p class="hint">Storage: ${est ? `${(est.usage / 1048576).toFixed(1)} MB used` : 'unknown'} · ${persisted ? 'protected from automatic clean-up' : 'the browser may clear it if space runs low; installing PAPER usually prevents that'}.</p>
    </section>
    <h3 class="group-h">About</h3>
    <section class="panel glass"><p><b>PAPER</b> · a calm, paper-like reader for PDF and EPUB.</p>
      <p class="muted small">Your books, notes and settings stay in this browser on this device. No account, no ads, no tracking. PDF pages are drawn by pdf.js (Apache 2.0); reading fonts come from Google Fonts (SIL Open Font License) and are kept offline once loaded.</p></section>`;
  const ins = view.querySelector('[data-install]');
  if (ins) ins.addEventListener('click', async () => { const e = state.installEvent; if (!e) return; e.prompt(); await e.userChoice.catch(() => {}); state.installEvent = null; renderSettings(); });
  view.querySelectorAll('[data-theme]').forEach((b) => b.addEventListener('click', async () => { await saveApp({ theme: b.dataset.theme }); renderSettings(); }));
  view.querySelector('[data-rm]').addEventListener('change', (e) => saveApp({ reduceMotion: e.target.checked }));
  view.querySelector('[data-samples]').addEventListener('click', addSamples);
  view.querySelector('[data-backup]').addEventListener('click', backup);
  view.querySelector('[data-restore]').addEventListener('click', restore);
}

async function backup() {
  const books = await db.all('books');
  const hash = new Map(books.map((b) => [b.id, b.hash]));
  const strip = (list) => list.filter((x) => hash.has(x.bookId)).map(({ bookId, ...rest }) => ({ ...rest, book: hash.get(bookId) }));
  const data = {
    app: 'PAPER', version: 1, exportedAt: Date.now(),
    books: books.map((b) => ({ hash: b.hash, title: b.title, author: b.author, progress: b.progress, locator: b.locator, favourite: b.favourite, finished: b.finished, finishedAt: b.finishedAt, lastOpenedAt: b.lastOpenedAt, settings: b.settings })),
    annotations: strip(await db.all('annotations')), bookmarks: strip(await db.all('bookmarks')), sessions: strip(await db.all('sessions')),
    collections: (await db.all('collections')).map((c) => ({ name: c.name, createdAt: c.createdAt, books: c.bookIds.map((id) => hash.get(id)).filter(Boolean) })),
    readerDefaults: ((await db.get('kv', 'readerDefaults')) || {}).value || null,
  };
  download(`PAPER backup ${new Date().toISOString().slice(0, 10)}.json`, new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
}

async function restore() {
  const [f] = await pickFiles('.json,application/json', false);
  if (!f) return;
  try {
    const data = JSON.parse(await f.text());
    if (data.app !== 'PAPER') throw new Error('This is not a PAPER backup file.');
    const books = await db.all('books');
    const idBy = new Map(books.map((b) => [b.hash, b.id]));
    let matched = 0;
    let missing = 0;
    for (const b of data.books || []) {
      const id = idBy.get(b.hash);
      if (!id) { missing++; continue; }
      matched++;
      const { hash, title, author, ...rest } = b;
      await db.update('books', id, rest);
    }
    const existing = new Set((await db.all('annotations')).map((a) => a.id));
    let anns = 0;
    for (const a of data.annotations || []) { const bookId = idBy.get(a.book); if (!bookId || existing.has(a.id)) continue; const { book, ...rest } = a; await db.put('annotations', { ...rest, bookId }); anns++; }
    const marks = new Set((await db.all('bookmarks')).map((a) => a.id));
    for (const a of data.bookmarks || []) { const bookId = idBy.get(a.book); if (!bookId || marks.has(a.id)) continue; const { book, ...rest } = a; await db.put('bookmarks', { ...rest, bookId }); }
    const sess = new Set((await db.all('sessions')).map((a) => a.id));
    for (const a of data.sessions || []) { const bookId = idBy.get(a.book); if (!bookId || sess.has(a.id)) continue; const { book, ...rest } = a; await db.put('sessions', { ...rest, bookId }); }
    const cols = await db.all('collections');
    for (const c of data.collections || []) {
      const ids = c.books.map((hsh) => idBy.get(hsh)).filter(Boolean);
      const cur = cols.find((x) => x.name === c.name);
      await db.put('collections', cur ? { ...cur, bookIds: [...new Set([...cur.bookIds, ...ids])] } : { id: uid(), name: c.name, createdAt: c.createdAt, bookIds: ids });
    }
    if (data.readerDefaults) await db.put('kv', { key: 'readerDefaults', value: data.readerDefaults });
    await refresh();
    toast(`Restored ${matched} books and ${anns} highlights.${missing ? ` ${missing} books in the backup aren’t in this library: import them, then restore again.` : ''}`);
    route();
  } catch (e) { toast(e.message || 'Restore failed.'); }
}

// ---------------------------------------------------------------- typography
async function renderTypography() {
  const defaults = ((await db.get('kv', 'readerDefaults')) || {}).value || {};
  const list = fonts.list();
  view.innerHTML = `<header class="page-h"><div><a class="back" href="#settings">${icon('back', 18)} Settings</a><h1>Typography</h1>
      <p class="muted">Bangla support is read from each imported font’s character map. A font counts as Bangla only if it has Bengali letters, the hasanta, vowel signs and the shaping tables that form conjuncts.</p></div>
      <div class="actions"><button class="btn primary" data-import-font>${icon('plus', 18)} Import font</button></div></header>
    <label class="sl pad"><span>Preview size <b class="sz">20</b></span><input type="range" min="14" max="32" value="20" data-size></label>
    <div class="fonts">${list.map((f) => `<article class="panel glass font-card">
      <header><div><h2>${esc(f.name)}</h2><p class="muted small">${f.latin && f.bengali ? 'Latin + Bangla' : f.bengali ? 'Bangla' : 'Latin only'} · ${esc(f.source)}</p></div>
      ${f.imported ? `<button class="icon-btn" data-rm-font="${f.id}" aria-label="Delete font">${icon('trash', 18)}</button>` : ''}</header>
      ${f.latin ? `<p class="sample" style="font-family:${f.css}">${SAMPLE_ENG}</p>` : ''}
      ${f.bengali ? `<p class="sample bn" lang="bn" style="font-family:${f.css}">${SAMPLE_BN}</p>` : '<p class="muted small">No Bangla glyphs: Bangla text uses your Bangla font.</p>'}
      <div class="chips">${f.latin ? `<button class="chip ${defaults.font === f.id || (!defaults.font && f.id === 'Literata') ? 'on' : ''}" data-def-latin="${esc(f.id)}">Default text font</button>` : ''}
      ${f.bengali ? `<button class="chip ${defaults.bengaliFont === f.id || (!defaults.bengaliFont && f.id === 'Noto Serif Bengali') ? 'on' : ''}" data-def-bn="${esc(f.id)}">Default Bangla font</button>` : ''}</div>
    </article>`).join('')}</div>`;
  view.querySelector('[data-size]').addEventListener('input', (e) => { view.querySelector('.sz').textContent = e.target.value; view.querySelectorAll('.sample').forEach((p) => { p.style.fontSize = e.target.value + 'px'; }); });
  view.querySelector('[data-import-font]').addEventListener('click', async () => {
    const [f] = await pickFiles('.ttf,.otf,font/ttf,font/otf', false);
    if (!f) return;
    try { const r = await fonts.import(f); toast(`Imported ${r.name}: ${r.latin && r.bengali ? 'Latin + Bangla' : r.bengali ? 'Bangla' : r.latin ? 'Latin only' : 'unknown coverage'}.`); renderTypography(); } catch (e) { toast(e.message); }
  });
  view.querySelectorAll('[data-rm-font]').forEach((b) => b.addEventListener('click', async () => { await fonts.remove(b.dataset.rmFont); renderTypography(); }));
  const setDef = async (patch) => { const cur = ((await db.get('kv', 'readerDefaults')) || {}).value || {}; await db.put('kv', { key: 'readerDefaults', value: { ...cur, ...patch } }); toast('Default updated for books without their own settings.'); renderTypography(); };
  view.querySelectorAll('[data-def-latin]').forEach((b) => b.addEventListener('click', () => setDef({ font: b.dataset.defLatin })));
  view.querySelectorAll('[data-def-bn]').forEach((b) => b.addEventListener('click', () => setDef({ bengaliFont: b.dataset.defBn })));
}

// Load the reading fonts for previews in the app shell too.
{
  const l = document.createElement('link');
  l.rel = 'stylesheet';
  l.href = GOOGLE_FONTS_CSS;
  document.head.appendChild(l);
}

boot().catch((e) => { view.innerHTML = `<p class="empty">PAPER could not start: ${esc(e.message)}. Your browser may block storage for this page (private mode or a sandboxed preview).</p>`; });
