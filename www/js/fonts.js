// Reading fonts: Google Fonts families (cached offline by the service worker), the system's Georgia,
// and fonts the reader imports. Bangla support is read from each font's character map, never assumed.
import { db, uid } from './db.js';

export const GOOGLE_FONTS_CSS = 'https://fonts.googleapis.com/css2?' + [
  'family=Literata:ital,opsz,wght@0,7..72,300..700;1,7..72,300..700',
  'family=Source+Serif+4:ital,opsz,wght@0,8..60,300..700;1,8..60,300..700',
  'family=Noto+Serif:ital,wght@0,300..700;1,300..700',
  'family=Atkinson+Hyperlegible:ital,wght@0,400;0,700;1,400',
  'family=Noto+Serif+Bengali:wght@300..700',
  'family=Noto+Sans+Bengali:wght@300..700',
  'family=Hind+Siliguri:wght@300;400;500;600;700',
].join('&') + '&display=swap';

export const BUILTIN_FONTS = [
  { id: 'Literata', name: 'Literata', css: '"Literata"', latin: true, bengali: false, source: 'Google Fonts (OFL)' },
  { id: 'Source Serif 4', name: 'Source Serif 4', css: '"Source Serif 4"', latin: true, bengali: false, source: 'Google Fonts (OFL)' },
  { id: 'Noto Serif', name: 'Noto Serif', css: '"Noto Serif"', latin: true, bengali: false, source: 'Google Fonts (OFL)' },
  { id: 'Georgia', name: 'Georgia', css: 'Georgia', latin: true, bengali: false, source: 'Installed on your device, if available' },
  { id: 'Atkinson Hyperlegible', name: 'Atkinson Hyperlegible', css: '"Atkinson Hyperlegible"', latin: true, bengali: false, source: 'Google Fonts (OFL)' },
  { id: 'Noto Serif Bengali', name: 'Noto Serif Bengali', css: '"Noto Serif Bengali"', latin: false, bengali: true, source: 'Google Fonts (OFL)' },
  { id: 'Noto Sans Bengali', name: 'Noto Sans Bengali', css: '"Noto Sans Bengali"', latin: false, bengali: true, source: 'Google Fonts (OFL)' },
  { id: 'Hind Siliguri', name: 'Hind Siliguri', css: '"Hind Siliguri"', latin: true, bengali: true, source: 'Google Fonts (OFL)' },
];

export const fonts = {
  imported: [],
  urls: new Map(),

  async load() {
    this.imported = await db.all('fonts').catch(() => []);
    for (const f of this.imported) {
      if (!this.urls.has(f.id)) this.urls.set(f.id, URL.createObjectURL(f.blob));
      try {
        const face = new FontFace(f.family, `url(${this.urls.get(f.id)})`);
        await face.load();
        document.fonts.add(face);
      } catch (e) { /* unreadable font: still listed with a warning */ }
    }
  },

  list() {
    return [...BUILTIN_FONTS, ...this.imported.map((f) => ({
      id: f.id, name: f.name, css: `"${f.family}"`, latin: f.latin, bengali: f.bengali, imported: true, source: 'Imported',
    }))];
  },

  find(id) { return this.list().find((f) => f.id === id); },
  latinCss(id) { const f = this.find(id); return f ? f.css : '"Literata"'; },
  bengaliCss(id) { const f = this.find(id); return f ? f.css : '"Noto Serif Bengali"'; },

  /** @font-face rules for imported fonts, for use inside reader iframes. */
  faceCss() {
    return this.imported.map((f) => `@font-face{font-family:"${f.family}";src:url(${this.urls.get(f.id)});font-display:block;}`).join('\n');
  },

  async import(file) {
    const buf = new Uint8Array(await file.arrayBuffer());
    const cov = inspectFont(buf);
    if (!cov) throw new Error('This is not a TrueType or OpenType font.');
    const name = file.name.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ').replace(/\[.*\]/, '').trim() || 'Imported font';
    const id = 'imp-' + uid();
    const rec = { id, name, family: 'PaperImported-' + id.slice(4, 12), blob: new Blob([buf], { type: 'font/ttf' }), ...cov };
    await db.put('fonts', rec);
    await this.load();
    return rec;
  },

  async remove(id) {
    await db.del('fonts', id);
    const u = this.urls.get(id);
    if (u) URL.revokeObjectURL(u);
    this.urls.delete(id);
    await this.load();
  },
};

/** Minimal OpenType reader: Latin/Bengali coverage from cmap, plus presence of GSUB shaping tables. */
export function inspectFont(b) {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (b.length < 12) return null;
  const tag = (i) => String.fromCharCode(b[i], b[i + 1], b[i + 2], b[i + 3]);
  let base = 0;
  if (tag(0) === 'ttcf') base = v.getUint32(12);
  const ver = v.getUint32(base);
  if (ver !== 0x00010000 && tag(base) !== 'OTTO' && tag(base) !== 'true') return null;
  const n = v.getUint16(base + 4);
  let cmap = -1;
  let gsub = false;
  for (let i = 0; i < n; i++) {
    const rec = base + 12 + i * 16;
    if (rec + 16 > b.length) return null;
    const t = tag(rec);
    if (t === 'cmap') cmap = v.getUint32(rec + 8);
    if (t === 'GSUB') gsub = true;
  }
  if (cmap < 0) return null;
  const ranges = [];
  const sub = v.getUint16(cmap + 2);
  let best = -1;
  let score = -1;
  for (let i = 0; i < sub; i++) {
    const rec = cmap + 4 + i * 8;
    const plat = v.getUint16(rec);
    const enc = v.getUint16(rec + 2);
    const off = cmap + v.getUint32(rec + 4);
    if (off + 2 > b.length) continue;
    const fmt = v.getUint16(off);
    const sc = fmt === 12 && (plat === 3 || plat === 0) ? 3 : fmt === 4 && plat === 3 && enc === 1 ? 2 : fmt === 4 && plat === 0 ? 1 : -1;
    if (sc > score) { score = sc; best = off; }
  }
  if (best >= 0) {
    const fmt = v.getUint16(best);
    if (fmt === 4) {
      const segX2 = v.getUint16(best + 6);
      const ends = best + 14;
      const starts = ends + segX2 + 2;
      for (let s = 0; s < segX2 / 2; s++) {
        const start = v.getUint16(starts + s * 2);
        if (start !== 0xffff) ranges.push([start, v.getUint16(ends + s * 2)]);
      }
    } else if (fmt === 12) {
      const groups = v.getUint32(best + 12);
      for (let g = 0; g < groups && best + 16 + g * 12 + 12 <= b.length; g++) {
        const p = best + 16 + g * 12;
        ranges.push([v.getUint32(p), v.getUint32(p + 4)]);
      }
    }
  }
  const has = (c) => ranges.some(([s, e]) => c >= s && c <= e);
  return {
    latin: has(0x61) && has(0x5a),
    bengali: has(0x0995) && has(0x09cd) && has(0x09bf) && has(0x09cb) && gsub,
    gsub,
  };
}
