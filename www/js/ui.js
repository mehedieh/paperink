// Small DOM helpers shared by the app and the reader.
export const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function h(html) {
  const t = document.createElement('template');
  t.innerHTML = html.trim();
  return t.content.firstElementChild;
}

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

let toastTimer = null;
export function toast(msg) {
  let el = $('#toast');
  if (!el) { el = h('<div id="toast" role="status" aria-live="polite"></div>'); document.body.appendChild(el); }
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3600);
}

/** Bottom sheet. Returns { el, body, close }. */
export function sheet({ title, tabs, className = '', onClose, tone } = {}) {
  const el = h(`<div class="sheet-wrap ${className}" role="dialog" aria-modal="true" aria-label="${esc(title || 'Panel')}">
    <div class="sheet-scrim"></div>
    <div class="sheet" ${tone ? `style="${tone}"` : ''}>
      <div class="sheet-grip" aria-hidden="true"></div>
      ${title ? `<div class="sheet-head"><h2>${esc(title)}</h2><button class="icon-btn sheet-x" aria-label="Close">${icon('close')}</button></div>` : ''}
      ${tabs ? `<div class="tabs" role="tablist">${tabs.map((t, i) => `<button role="tab" class="tab${i ? '' : ' on'}" data-tab="${i}">${esc(t)}</button>`).join('')}</div>` : ''}
      <div class="sheet-body"></div>
    </div>
  </div>`);
  document.body.appendChild(el);
  requestAnimationFrame(() => el.classList.add('open'));
  const close = () => {
    el.classList.remove('open');
    setTimeout(() => el.remove(), 220);
    document.removeEventListener('keydown', onKey);
    onClose && onClose();
  };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  el.querySelector('.sheet-scrim').addEventListener('click', close);
  const x = el.querySelector('.sheet-x');
  if (x) x.addEventListener('click', close);
  return { el, body: el.querySelector('.sheet-body'), close };
}

/** Modal dialog with buttons. Resolves with the clicked button's value (or null). */
export function dialog({ title, body, buttons = [{ label: 'OK', value: true, primary: true }], input }) {
  return new Promise((resolve) => {
    const el = h(`<div class="dialog-wrap" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <div class="dialog">
        <h2>${esc(title)}</h2>
        ${body ? `<div class="dialog-body">${body}</div>` : ''}
        ${input ? `<textarea class="dialog-input" rows="${input.rows || 1}" placeholder="${esc(input.placeholder || '')}">${esc(input.value || '')}</textarea>` : ''}
        <div class="dialog-actions">${buttons.map((b, i) => `<button class="btn ${b.primary ? 'primary' : 'ghost'}" data-i="${i}">${esc(b.label)}</button>`).join('')}</div>
      </div></div>`);
    document.body.appendChild(el);
    const ta = el.querySelector('.dialog-input');
    if (ta) setTimeout(() => ta.focus(), 50);
    const done = (v) => { el.remove(); document.removeEventListener('keydown', onKey); resolve(v); };
    const onKey = (e) => { if (e.key === 'Escape') done(null); };
    document.addEventListener('keydown', onKey);
    el.addEventListener('click', (e) => {
      if (e.target === el) return done(null);
      const b = e.target.closest('[data-i]');
      if (!b) return;
      const def = buttons[+b.dataset.i];
      done(input && def.value === true ? (ta ? ta.value : '') : def.value);
    });
  });
}

/** True when running inside the Android app (Capacitor), not a browser. */
export const native = () => !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());

const blobToBase64 = (blob) => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(String(r.result).split(',')[1] || '');
  r.onerror = () => reject(r.error);
  r.readAsDataURL(blob);
});

export async function download(name, blob) {
  if (native()) {
    // App WebViews cannot download: write the file to the app cache and open Android's share sheet
    // (Save to Drive, Files, email, etc.).
    try {
      const { Filesystem, Share } = window.Capacitor.Plugins;
      const res = await Filesystem.writeFile({ path: name, data: await blobToBase64(blob), directory: 'CACHE' });
      await Share.share({ title: name, files: [res.uri] });
    } catch (e) {
      if (!/cancel/i.test(String(e && e.message))) toast('Could not share the file: ' + (e && e.message ? e.message : 'unknown error'));
    }
    return;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

export function pickFiles(accept, multiple = true) {
  return new Promise((resolve) => {
    const i = document.createElement('input');
    i.type = 'file';
    i.accept = accept;
    i.multiple = multiple;
    i.style.display = 'none';
    i.addEventListener('change', () => { resolve(Array.from(i.files || [])); i.remove(); });
    document.body.appendChild(i);
    i.click();
  });
}

const ICONS = {
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  back: '<path d="M15 5l-7 7 7 7"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/>',
  bookmark: '<path d="M7 4h10v16l-5-3.5L7 20z"/>',
  bookmarkOn: '<path d="M7 4h10v16l-5-3.5L7 20z" fill="currentColor"/>',
  home: '<path d="M4 11l8-6.5 8 6.5V20h-5.5v-5.5h-5V20H4z"/>',
  library: '<path d="M5 4h4v16H5zM10.5 4h4v16h-4zM16 5.2l3.6-1 3 15.4-3.6.9z" transform="translate(-1.5 0)"/>',
  notes: '<path d="M6 3.5h9l4 4V20.5H6z"/><path d="M14.5 3.5v4.5h4.5M9 12h7M9 15.5h7"/>',
  stats: '<path d="M5 20V11M10 20V6M15 20v-8M20 20V4"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M12 2.8v2.4M12 18.8v2.4M2.8 12h2.4M18.8 12h2.4M5.5 5.5l1.7 1.7M16.8 16.8l1.7 1.7M5.5 18.5l1.7-1.7M16.8 7.2l1.7-1.7"/>',
  list: '<path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01"/>',
  grid: '<rect x="4" y="4" width="7" height="7" rx="1.5"/><rect x="13" y="4" width="7" height="7" rx="1.5"/><rect x="4" y="13" width="7" height="7" rx="1.5"/><rect x="13" y="13" width="7" height="7" rx="1.5"/>',
  shelf: '<path d="M3 20h18M6 19V8M10 19V5M14 19V9M18.5 19l-2.5-11"/>',
  text: '<path d="M4 19l5-14 5 14M6 14h6M15 19l3-8 3 8M16 16.5h4"/>',
  toc: '<path d="M4 6h16M4 12h10M4 18h13"/>',
  pages: '<rect x="4" y="4" width="6.5" height="8" rx="1"/><rect x="13.5" y="4" width="6.5" height="8" rx="1"/><rect x="4" y="14" width="6.5" height="6" rx="1"/><rect x="13.5" y="14" width="6.5" height="6" rx="1"/>',
  speak: '<path d="M4 9.5h3.5L12 6v12l-4.5-3.5H4z"/><path d="M15.5 9a4 4 0 010 6M18 6.5a7.5 7.5 0 010 11"/>',
  stop: '<rect x="6.5" y="6.5" width="11" height="11" rx="2"/>',
  ruler: '<rect x="2.5" y="8" width="19" height="8" rx="1.5"/><path d="M6.5 8v3M10.5 8v4M14.5 8v3M18.5 8v4"/>',
  focus: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/><circle cx="12" cy="12" r="2.5"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5.5A1.5 1.5 0 0014.5 4h-9A1.5 1.5 0 004 5.5v9A1.5 1.5 0 005.5 16H8"/>',
  share: '<circle cx="18" cy="5.5" r="2.5"/><circle cx="6" cy="12" r="2.5"/><circle cx="18" cy="18.5" r="2.5"/><path d="M8.2 10.8l7.6-4M8.2 13.2l7.6 4"/>',
  note: '<path d="M5 19.5l1-4L16.5 5a2.1 2.1 0 013 3L9 18.5z"/>',
  underline: '<path d="M7 4v7a5 5 0 0010 0V4M5 20h14"/>',
  strike: '<path d="M4 12h16M16.5 7.5C16 5.5 14.2 4.5 12 4.5c-2.5 0-4.5 1.3-4.5 3.4 0 1.2.6 2 1.8 2.6M8 16.5c.5 2 2.4 3 4.4 3 2.6 0 4.6-1.4 4.6-3.6"/>',
  trash: '<path d="M5 7h14M10 7V4.5h4V7M7 7l1 13h8l1-13"/>',
  star: '<path d="M12 4l2.4 5 5.4.7-4 3.7 1 5.4L12 16.2 7.2 18.8l1-5.4-4-3.7 5.4-.7z"/>',
  starOn: '<path d="M12 4l2.4 5 5.4.7-4 3.7 1 5.4L12 16.2 7.2 18.8l1-5.4-4-3.7 5.4-.7z" fill="currentColor"/>',
  more: '<circle cx="5.5" cy="12" r="1.4" fill="currentColor"/><circle cx="12" cy="12" r="1.4" fill="currentColor"/><circle cx="18.5" cy="12" r="1.4" fill="currentColor"/>',
  sort: '<path d="M7 5v14M4 16l3 3 3-3M17 19V5M14 8l3-3 3 3"/>',
  download: '<path d="M12 4v11M7.5 10.5L12 15l4.5-4.5M5 19.5h14"/>',
  upload: '<path d="M12 15V4M7.5 8.5L12 4l4.5 4.5M5 19.5h14"/>',
  zoomIn: '<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5M8.5 11h5M11 8.5v5"/>',
  zoomOut: '<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5M8.5 11h5"/>',
  install: '<path d="M12 3.5v10M8 9.5l4 4 4-4"/><rect x="4" y="15.5" width="16" height="5" rx="1.5"/>',
  collection: '<path d="M4 7h16v12.5H4zM6.5 4.5h11"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
};

export function icon(name, size = 22) {
  return `<svg class="ic" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ''}</svg>`;
}

export function fmtMinutes(m) { return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`; }
