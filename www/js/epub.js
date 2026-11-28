// EPUB 2/3 parsing and chapter preparation. Chapters are rebuilt as self-contained HTML with
// their images, stylesheets and fonts turned into blob: URLs, then shown in an iframe.
import { Zip } from './zip.js';

const MIME = {
  css: 'text/css', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', svg: 'image/svg+xml',
  webp: 'image/webp', ttf: 'font/ttf', otf: 'font/otf', woff: 'font/woff', woff2: 'font/woff2',
};

export function resolvePath(base, href) {
  let h = href;
  try { h = decodeURIComponent(href); } catch (e) { /* keep */ }
  const parts = h.startsWith('/') ? [] : base.split('/').slice(0, -1);
  for (const seg of h.replace(/^\//, '').split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') parts.pop(); else parts.push(seg);
  }
  return parts.join('/');
}

const xml = (text) => new DOMParser().parseFromString(text, 'application/xml');
const local = (el) => (el.localName || el.nodeName).replace(/^.*:/, '');
const attr = (el, name) => {
  for (const a of el.attributes) if (a.name.replace(/^.*:/, '') === name) return a.value;
  return null;
};
const all = (doc, name) => Array.from(doc.getElementsByTagName('*')).filter((e) => local(e) === name);

export class EpubBook {
  static async open(blob) {
    let zip;
    try { zip = await Zip.open(blob); } catch (e) { throw new Error('This file is not a valid EPUB.'); }
    const b = new EpubBook(zip);
    await b.parse();
    return b;
  }

  constructor(zip) { this.zip = zip; this.urls = new Map(); }

  async parse() {
    const z = this.zip;
    if (z.has('META-INF/encryption.xml')) {
      const enc = await z.text('META-INF/encryption.xml');
      const uris = [...enc.matchAll(/URI="([^"]+)"/g)].map((m) => m[1].toLowerCase());
      if (uris.some((u) => !/\.(ttf|otf|woff2?)$/.test(u))) throw new Error('This EPUB is DRM-protected and cannot be opened.');
    }
    const container = await z.text('META-INF/container.xml');
    if (!container) throw new Error('This EPUB is missing META-INF/container.xml.');
    const rootfile = all(xml(container), 'rootfile')[0];
    const opfPath = rootfile && attr(rootfile, 'full-path');
    if (!opfPath || !z.has(opfPath)) throw new Error('This EPUB does not declare a package document.');
    this.opfPath = opfPath;
    const opf = xml(await z.text(opfPath));
    const meta = (n) => { const e = all(opf, n)[0]; return e ? e.textContent.trim() : null; };
    const coverMeta = all(opf, 'meta').find((m) => attr(m, 'name') === 'cover');
    this.manifest = all(opf, 'item').map((i) => ({
      id: attr(i, 'id'), path: resolvePath(opfPath, attr(i, 'href') || ''), type: attr(i, 'media-type') || '',
      props: (attr(i, 'properties') || '').split(/\s+/).filter(Boolean),
    }));
    const byId = new Map(this.manifest.map((m) => [m.id, m]));
    const spineEl = all(opf, 'spine')[0];
    this.spine = all(opf, 'itemref').map((r) => byId.get(attr(r, 'idref'))).filter(Boolean)
      .map((m, index) => ({ index, path: m.path, type: m.type, size: Math.max(1, z.size(m.path)) }));
    if (!this.spine.length) throw new Error('This EPUB has no readable chapters.');
    const cover = this.manifest.find((m) => m.props.includes('cover-image'))
      || (coverMeta && byId.get(attr(coverMeta, 'content')))
      || this.manifest.find((m) => m.type.startsWith('image/') && /cover/i.test(m.id + m.path));
    const desc = meta('description');
    this.metadata = {
      title: meta('title'), authors: all(opf, 'creator').map((c) => c.textContent.trim()).filter(Boolean),
      language: meta('language'), publisher: meta('publisher'),
      description: desc ? new DOMParser().parseFromString(desc, 'text/html').body.textContent.trim() : null,
      coverPath: cover ? cover.path : null,
    };
    const nav = this.manifest.find((m) => m.props.includes('nav'));
    const ncx = (spineEl && byId.get(attr(spineEl, 'toc'))) || this.manifest.find((m) => m.type === 'application/x-dtbncx+xml');
    let toc = [];
    if (nav) toc = await this.parseNav(nav.path).catch(() => []);
    if (!toc.length && ncx) toc = await this.parseNcx(ncx.path).catch(() => []);
    toc = toc.map((t) => ({ ...t, spine: this.spine.findIndex((s) => s.path === t.path) })).filter((t) => t.spine >= 0);
    if (!toc.length) toc = this.spine.map((s) => ({ title: s.path.split('/').pop().replace(/\.x?html?$/, ''), path: s.path, fragment: null, depth: 0, spine: s.index }));
    this.toc = toc;
    this.totalWeight = this.spine.reduce((a, s) => a + s.size, 0);
  }

  async parseNav(path) {
    const text = await this.zip.text(path);
    let doc = xml(text);
    if (doc.getElementsByTagName('parsererror').length) doc = new DOMParser().parseFromString(text, 'text/html');
    const navs = all(doc, 'nav');
    const tocNav = navs.find((n) => (attr(n, 'type') || '').split(/\s+/).includes('toc')) || navs[0];
    if (!tocNav) return [];
    const out = [];
    const walk = (ol, depth) => {
      for (const li of Array.from(ol.children).filter((c) => local(c) === 'li')) {
        const a = Array.from(li.children).find((c) => local(c) === 'a');
        if (a && attr(a, 'href')) {
          const href = attr(a, 'href');
          const title = a.textContent.replace(/\s+/g, ' ').trim();
          if (title) out.push({ title, path: resolvePath(path, href.split('#')[0]), fragment: href.split('#')[1] || null, depth });
        }
        const sub = Array.from(li.children).find((c) => local(c) === 'ol');
        if (sub) walk(sub, depth + 1);
      }
    };
    const ol = Array.from(tocNav.getElementsByTagName('*')).find((c) => local(c) === 'ol');
    if (ol) walk(ol, 0);
    return out;
  }

  async parseNcx(path) {
    const doc = xml(await this.zip.text(path));
    const out = [];
    const walk = (parent, depth) => {
      for (const np of Array.from(parent.children).filter((c) => local(c) === 'navPoint')) {
        const label = all(np, 'text')[0];
        const content = Array.from(np.children).find((c) => local(c) === 'content');
        const src = content && attr(content, 'src');
        if (label && src) out.push({ title: label.textContent.trim(), path: resolvePath(path, src.split('#')[0]), fragment: src.split('#')[1] || null, depth });
        walk(np, depth + 1);
      }
    };
    const map = all(doc, 'navMap')[0];
    if (map) walk(map, 0);
    return out;
  }

  progress(spine, fraction) {
    const before = this.spine.slice(0, spine).reduce((a, s) => a + s.size, 0);
    const here = this.spine[Math.min(spine, this.spine.length - 1)].size;
    return Math.min(1, Math.max(0, (before + here * Math.min(1, Math.max(0, fraction))) / this.totalWeight));
  }

  locate(p) {
    const target = Math.min(1, Math.max(0, p)) * this.totalWeight;
    let acc = 0;
    for (const s of this.spine) {
      if (target < acc + s.size) return [s.index, (target - acc) / s.size];
      acc += s.size;
    }
    return [this.spine.length - 1, 1];
  }

  chapterTitle(spine) {
    const exact = this.toc.filter((t) => t.spine === spine);
    if (exact.length) return exact[0].title;
    const before = this.toc.filter((t) => t.spine <= spine);
    return before.length ? before[before.length - 1].title : null;
  }

  mediaType(path) {
    const m = this.manifest.find((x) => x.path === path);
    return (m && m.type) || MIME[path.split('.').pop().toLowerCase()] || 'application/octet-stream';
  }

  async url(path) {
    if (this.urls.has(path)) return this.urls.get(path);
    const blob = await this.zip.blob(path, this.mediaType(path));
    const u = blob ? URL.createObjectURL(blob) : '';
    this.urls.set(path, u);
    return u;
  }

  async cssWithUrls(cssText, basePath) {
    const refs = [...cssText.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g)];
    let out = cssText;
    for (const m of refs) {
      const ref = m[2];
      if (/^(data:|blob:|https?:)/.test(ref)) continue;
      const u = await this.url(resolvePath(basePath, ref.split('#')[0]));
      out = out.split(m[0]).join(`url("${u}")`);
    }
    return out.replace(/@import[^;]+;/g, '');
  }

  /** Plain text of a chapter, matching the reader runtime's textContent (for whole-book search). */
  async chapterText(index) {
    const t = await this.zip.text(this.spine[index].path);
    const doc = parseDoc(t);
    doc.querySelectorAll('script,style').forEach((s) => s.remove());
    return doc.body ? doc.body.textContent : '';
  }

  /**
   * Builds the chapter as an HTML document string with book styles inlined, resources as blob URLs,
   * book scripts removed, and PAPER's stylesheet and runtime appended.
   */
  async chapterHtml(index, { css, runtime, headExtra }) {
    const path = this.spine[index].path;
    const src = parseDoc(await this.zip.text(path));
    const out = document.implementation.createHTMLDocument('');
    const lang = src.documentElement.getAttribute('lang') || src.documentElement.getAttribute('xml:lang') || this.metadata.language || '';
    if (lang) out.documentElement.setAttribute('lang', lang);
    const dir = src.documentElement.getAttribute('dir');
    if (dir) out.documentElement.setAttribute('dir', dir);
    let styles = '';
    for (const el of src.querySelectorAll('link, style')) {
      if (el.localName === 'style') styles += await this.cssWithUrls(el.textContent, path) + '\n';
      else if (/stylesheet/i.test(el.getAttribute('rel') || '') && el.getAttribute('href')) {
        const p = resolvePath(path, el.getAttribute('href'));
        const t = await this.zip.text(p);
        if (t) styles += await this.cssWithUrls(t, p) + '\n';
      }
    }
    const body = src.body || src.documentElement;
    body.querySelectorAll('script, style, link').forEach((s) => s.remove());
    for (const el of body.querySelectorAll('[src]')) {
      const v = el.getAttribute('src');
      if (v && !/^(data:|blob:|https?:)/.test(v)) el.setAttribute('src', await this.url(resolvePath(path, v)));
    }
    for (const el of body.querySelectorAll('image, use')) {
      for (const a of ['href', 'xlink:href']) {
        const v = el.getAttribute(a);
        if (v && !v.startsWith('#') && !/^(data:|blob:|https?:)/.test(v)) {
          el.setAttribute('href', await this.url(resolvePath(path, v.split('#')[0])));
          if (a === 'xlink:href') el.removeAttribute(a);
        }
      }
    }
    for (const el of body.querySelectorAll('[style]')) {
      const v = el.getAttribute('style');
      if (/url\(/.test(v)) el.setAttribute('style', await this.cssWithUrls(v, path));
    }
    // Remember where relative links point, for the runtime's link handler.
    for (const a of body.querySelectorAll('a[href]')) {
      const h = a.getAttribute('href');
      if (h && !h.startsWith('#') && !/^[a-z]+:/i.test(h)) a.setAttribute('data-paper-href', resolvePath(path, h.split('#')[0]) + (h.includes('#') ? '#' + h.split('#')[1] : ''));
    }
    const newBody = out.importNode(body, true);
    if (local(newBody) !== 'body') {
      out.body.append(...Array.from(newBody.childNodes));
    } else {
      for (const a of Array.from(body.attributes)) out.body.setAttribute(a.name, a.value);
      out.body.replaceChildren(...Array.from(newBody.childNodes));
    }
    const head = `<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${headExtra || ''}` +
      `<style>${styles}</style><style id="paper-css">${css}</style>` +
      `<script>window.PaperBridge = parent.__paperBridge;</script><script>${runtime}</script>`;
    out.head.innerHTML = head;
    return '<!DOCTYPE html>' + out.documentElement.outerHTML;
  }

  close() { for (const u of this.urls.values()) if (u) URL.revokeObjectURL(u); this.urls.clear(); }
}

function parseDoc(text) {
  let doc = new DOMParser().parseFromString(text, 'application/xhtml+xml');
  if (doc.getElementsByTagName('parsererror').length) doc = new DOMParser().parseFromString(text, 'text/html');
  return doc;
}

// ------------------------------------------------------------------ reader stylesheet

export function buildReaderCss(s, theme, insets, fonts) {
  const ink = s.textColor || theme.ink;
  const m = insets.margin;
  const paged = s.flow === 'paged';
  const fam = [];
  if (s.font !== 'publisher') fam.push(fonts.latinCss(s.font));
  fam.push(fonts.bengaliCss(s.bengaliFont), '"Noto Serif Bengali"', '"Noto Sans Bengali"', 'serif');
  const hyph = s.hyphenation ? 'auto' : 'manual';
  const lh = s.lineHeight;
  let c = `:root{color-scheme:${theme.dark ? 'dark' : 'light'};}
html{margin:0!important;background:transparent!important;color:${ink}!important;font-size:${s.fontSize}px!important;-webkit-text-size-adjust:100%;box-sizing:border-box;-webkit-tap-highlight-color:transparent;}
`;
  if (paged) {
    c += `html{height:100vh!important;width:100vw!important;overflow:hidden!important;padding:${insets.top}px ${m}px ${insets.bottom}px ${m}px!important;${insets.spread ? 'column-count:2!important;' : `column-width:calc(100vw - ${2 * m}px)!important;`}column-gap:${2 * m}px!important;column-fill:auto!important;}
body{max-width:none!important;}
img,svg,video,figure,table{max-height:calc(100vh - ${insets.top + insets.bottom + 8}px)!important;break-inside:avoid;}
`;
  } else {
    c += `html{padding:${insets.top}px ${m}px ${insets.bottom + 40}px ${m}px!important;overflow-x:hidden!important;}
body{max-width:${s.readingWidth}px!important;margin-left:auto!important;margin-right:auto!important;}
`;
  }
  c += `body{margin-top:0!important;margin-bottom:0!important;padding:0!important;background:transparent!important;color:inherit!important;line-height:${lh}!important;letter-spacing:${s.letterSpacing}em;font-weight:${s.fontWeight};text-align:${s.align};hyphens:${hyph};-webkit-hyphens:${hyph};overflow-wrap:break-word;text-rendering:optimizeLegibility;font-kerning:normal;font-variant-ligatures:common-ligatures;}
${s.font !== 'publisher' ? `body{font-family:${fam.join(',')}!important;}
body *:not(pre):not(code):not(kbd):not(samp):not(tt):not(math):not(math *){font-family:inherit!important;}` : ''}
p{text-align:${s.align};margin-top:0!important;margin-bottom:${s.paragraphSpacing}em!important;line-height:inherit!important;orphans:2;widows:2;}
h1,h2,h3,h4,h5,h6{line-height:1.3!important;hyphens:manual;text-align:center;break-after:avoid;font-weight:600;}
h1{font-size:1.5em;margin:1.2em 0 .9em;}h2{font-size:1.3em;margin:1.1em 0 .8em;}h3{font-size:1.12em;}
img,svg,video{max-width:100%!important;height:auto;object-fit:contain;}
table{max-width:100%;border-collapse:collapse;font-size:.9em;}td,th{padding:.25em .5em;border-bottom:1px solid ${theme.secondary}55;}
pre{white-space:pre-wrap;font-size:.85em;}
a{color:inherit!important;text-decoration-color:${theme.secondary}!important;}
aside[epub\\:type~=footnote],aside[epub\\:type~=endnote]{font-size:.85em;color:${theme.secondary};}
hr{border:0;border-top:1px solid ${theme.secondary}66;margin:1.5em 20%;}
:lang(bn),:lang(bn) *{hyphens:manual!important;-webkit-hyphens:manual!important;line-height:${Math.max(lh, 1.75)};}
[dir=rtl],:lang(ar),:lang(fa),:lang(ur),:lang(he){text-align:right;}
::selection{background:${theme.dark ? 'rgba(255,255,255,.28)' : 'rgba(0,0,0,.16)'};}
.paper-flash{background:${theme.dark ? 'rgba(255,255,255,.35)' : 'rgba(0,0,0,.22)'};border-radius:2px;}
.paper-hl{border-radius:2px;-webkit-box-decoration-break:clone;box-decoration-break:clone;cursor:pointer;}
.paper-hl.has-note{border-bottom-style:dotted;}
`;
  const a = theme.dark ? '.30' : '.55';
  if (s.eink) {
    c += `.paper-hl.k-HIGHLIGHT.c-BLACK{background:none;border-bottom:2px solid #111;}
.paper-hl.k-HIGHLIGHT.c-GREY{background:#E6E6E6;}.paper-hl.k-HIGHLIGHT.c-YELLOW{background:#D9D9D9;}
.paper-hl.k-HIGHLIGHT.c-BLUE{background:#D9D9D9;border-bottom:2px dotted #111;}
.paper-hl.k-HIGHLIGHT.c-GREEN{background:#E6E6E6;border-bottom:2px dashed #111;}
.paper-hl.k-HIGHLIGHT.c-PINK{background:#CCCCCC;border-bottom:3px double #111;}
`;
  } else {
    c += `.paper-hl.k-HIGHLIGHT.c-BLACK{background:none;border-bottom:2px solid ${ink};}
.paper-hl.k-HIGHLIGHT.c-GREY{background:rgba(160,160,160,${a});}.paper-hl.k-HIGHLIGHT.c-YELLOW{background:rgba(255,222,110,${a});}
.paper-hl.k-HIGHLIGHT.c-BLUE{background:rgba(150,190,255,${a});}.paper-hl.k-HIGHLIGHT.c-GREEN{background:rgba(160,220,160,${a});}
.paper-hl.k-HIGHLIGHT.c-PINK{background:rgba(245,170,200,${a});}
`;
  }
  c += `.paper-hl.k-UNDERLINE{background:none!important;text-decoration:underline;text-decoration-thickness:2px;text-underline-offset:3px;}
.paper-hl.k-STRIKE{background:none!important;text-decoration:line-through;text-decoration-thickness:2px;}
`;
  return c;
}
