/*
 * PAPER EPUB reader runtime (web). Injected into every chapter document.
 *
 * Positions are character offsets into document.body.textContent, so they survive reflow when the
 * reader changes font, size or margins. Highlights are applied by wrapping text ranges in spans and
 * re-anchored by quote + prefix if the stored offsets no longer match the text.
 */
(function () {
  'use strict';
  if (window.paper) return;
  var B = window.PaperBridge;
  if (!B) return;
  var cfg = JSON.parse(B.config());
  var P = (window.paper = {});

  var pageWidth = 0;
  var totalPages = 1;
  var current = 0;
  var ready = false;

  function paged() { return cfg.mode === 'paged'; }
  function scroller() { return document.scrollingElement || document.documentElement; }

  // ---------------------------------------------------------------- text offsets
  function textNodes() {
    var out = [];
    if (!document.body) return out;
    var w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
    var n;
    while ((n = w.nextNode())) out.push(n);
    return out;
  }
  function fullText() { return document.body ? document.body.textContent : ''; }

  function offsetOf(node, offset) {
    if (!document.body) return -1;
    var r = document.createRange();
    r.setStart(document.body, 0);
    try { r.setEnd(node, offset); } catch (e) { return -1; }
    return r.toString().length;
  }

  function locate(offset) {
    var nodes = textNodes();
    var acc = 0;
    for (var i = 0; i < nodes.length; i++) {
      var len = nodes[i].nodeValue.length;
      if (offset <= acc + len) return { node: nodes[i], offset: Math.max(0, offset - acc) };
      acc += len;
    }
    var last = nodes[nodes.length - 1];
    return last ? { node: last, offset: last.nodeValue.length } : null;
  }

  // Offset of the caret at a viewport point, or -1 if the point does not resolve to text that is
  // actually on the current screen (points in margins can snap to text on another page).
  function caretOffsetAt(x, y) {
    if (!document.caretRangeFromPoint) return -1;
    var r = document.caretRangeFromPoint(x, y);
    if (!r || r.startContainer.nodeType !== 3) return -1;
    var rect = r.getBoundingClientRect();
    if (!(rect.left || rect.top || rect.width || rect.height)) {
      var rects = r.getClientRects();
      if (rects.length) rect = rects[0];
    }
    if (rect.left < -1 || rect.left > window.innerWidth + 1 || rect.top < -1 || rect.top > window.innerHeight + 1) return -1;
    if (Math.abs(rect.top - y) > Math.max(48, cfg.fontPx * 3)) return -1;
    return offsetOf(r.startContainer, r.startOffset);
  }

  function firstVisibleOffset() {
    var stepY = Math.max(10, Math.round(cfg.fontPx * 0.8));
    var maxY = window.innerHeight - cfg.bottomPx;
    for (var yy = cfg.topPx + Math.round(cfg.fontPx * 0.7); yy < maxY; yy += stepY) {
      for (var xx = cfg.marginPx + 4; xx < window.innerWidth - cfg.marginPx; xx += 36) {
        var off = caretOffsetAt(xx, yy);
        if (off >= 0) return off;
      }
    }
    return -1;
  }

  function lastVisibleOffset() {
    var stepY = Math.max(10, Math.round(cfg.fontPx * 0.8));
    for (var yy = window.innerHeight - cfg.bottomPx - Math.round(cfg.fontPx * 0.7); yy > cfg.topPx; yy -= stepY) {
      for (var xx = window.innerWidth - cfg.marginPx - 4; xx > cfg.marginPx; xx -= 36) {
        var off = caretOffsetAt(xx, yy);
        if (off >= 0) return off;
      }
    }
    return -1;
  }

  // The last CSS column ends one margin short of a full screen, so the browser would clamp the
  // final scroll position. An invisible absolutely-positioned spacer extends the scroll width to an
  // exact multiple of the page width so every page lines up.
  var spacer = null;
  function layout() {
    pageWidth = window.innerWidth;
    if (paged()) {
      if (spacer) spacer.style.left = '0px';
      var w = scroller().scrollWidth;
      totalPages = Math.max(1, Math.ceil((w - 4) / pageWidth));
      if (!spacer) {
        spacer = document.createElement('div');
        spacer.setAttribute('aria-hidden', 'true');
        spacer.style.cssText = 'position:absolute;top:0;width:1px;height:1px;pointer-events:none;';
        document.documentElement.appendChild(spacer);
      }
      spacer.style.left = (totalPages * pageWidth - 1) + 'px';
    } else {
      totalPages = 1;
    }
  }

  function fraction() {
    if (paged()) return totalPages <= 1 ? 1 : current / (totalPages - 1);
    var r = scroller();
    var max = r.scrollHeight - window.innerHeight;
    return max <= 0 ? 1 : Math.min(1, r.scrollTop / max);
  }

  var reportTimer = null;
  function report() {
    clearTimeout(reportTimer);
    reportTimer = setTimeout(function () {
      if (!paged()) {
        var r = scroller();
        current = Math.round(r.scrollTop / Math.max(1, window.innerHeight));
        totalPages = Math.max(1, Math.ceil(r.scrollHeight / Math.max(1, window.innerHeight)));
      }
      B.onPosition(current, totalPages, fraction(), firstVisibleOffset(), lastVisibleOffset());
    }, cfg.animate ? 320 : 60);
  }

  P.goToPage = function (n, animate) {
    if (!paged()) return;
    n = Math.max(0, Math.min(totalPages - 1, n | 0));
    current = n;
    window.scrollTo({ left: n * pageWidth, top: 0, behavior: animate && cfg.animate ? 'smooth' : 'auto' });
    report();
  };

  P.next = function () {
    if (paged()) {
      if (current < totalPages - 1) { P.goToPage(current + 1, true); B.onTurn(); }
      else B.onEdge('next');
    } else {
      var r = scroller();
      var max = r.scrollHeight - window.innerHeight;
      if (r.scrollTop >= max - 2) { B.onEdge('next'); return; }
      window.scrollBy({ top: window.innerHeight - cfg.topPx - cfg.bottomPx - cfg.fontPx, behavior: cfg.animate ? 'smooth' : 'auto' });
      B.onTurn();
    }
  };

  P.prev = function () {
    if (paged()) {
      if (current > 0) { P.goToPage(current - 1, true); B.onTurn(); }
      else B.onEdge('prev');
    } else {
      var r = scroller();
      if (r.scrollTop <= 2) { B.onEdge('prev'); return; }
      window.scrollBy({ top: -(window.innerHeight - cfg.topPx - cfg.bottomPx - cfg.fontPx), behavior: cfg.animate ? 'smooth' : 'auto' });
      B.onTurn();
    }
  };

  P.goToFraction = function (f) {
    f = Math.max(0, Math.min(1, f));
    if (paged()) P.goToPage(Math.round(f * (totalPages - 1)), false);
    else { var r = scroller(); window.scrollTo(0, f * (r.scrollHeight - window.innerHeight)); report(); }
  };

  function goToRect(rect) {
    if (paged()) {
      var absX = rect.left + window.scrollX;
      P.goToPage(Math.floor((absX + 1) / pageWidth), false);
    } else {
      window.scrollTo(0, Math.max(0, rect.top + window.scrollY - cfg.topPx - 8));
      report();
    }
  }

  function rectAt(node, offset) {
    var len = node.nodeValue.length;
    if (!len) return null;
    var s = Math.min(offset, len - 1);
    var r = document.createRange();
    r.setStart(node, s);
    r.setEnd(node, s + 1);
    var rects = r.getClientRects();
    if (rects.length) return rects[0];
    var b = r.getBoundingClientRect();
    return b.width || b.height ? b : null;
  }

  P.goToOffset = function (off) {
    var loc = locate(off);
    if (!loc) { P.goToPage(0, false); return; }
    var rect = rectAt(loc.node, loc.offset);
    if (!rect) {
      // Whitespace between blocks has no box: fall back to the nearest preceding visible text.
      var nodes = textNodes();
      for (var i = nodes.indexOf(loc.node) - 1; i >= 0 && !rect; i--) {
        if (/\S/.test(nodes[i].nodeValue)) rect = rectAt(nodes[i], nodes[i].nodeValue.length - 1);
      }
    }
    if (!rect) { P.goToPage(0, false); return; }
    goToRect(rect);
  };

  P.goToFragment = function (id) {
    var el = document.getElementById(id);
    if (!el) { P.goToPage(0, false); return; }
    goToRect(el.getBoundingClientRect());
  };

  P.findOccurrence = function (query, n) {
    var txt = fullText().toLowerCase();
    var q = String(query).toLowerCase();
    var idx = -1;
    for (var i = 0; i <= n; i++) {
      idx = txt.indexOf(q, idx + 1);
      if (idx < 0) break;
    }
    if (idx < 0) idx = txt.indexOf(q);
    if (idx < 0) return;
    P.goToOffset(idx);
    flash(idx, idx + q.length);
  };

  // ---------------------------------------------------------------- highlights
  function wrapRange(start, end, decorate) {
    var nodes = textNodes();
    var acc = 0;
    var targets = [];
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      var len = n.nodeValue.length;
      var s = Math.max(start, acc);
      var e = Math.min(end, acc + len);
      if (s < e) targets.push([n, s - acc, e - acc]);
      acc += len;
      if (acc >= end) break;
    }
    targets.forEach(function (t) {
      var node = t[0];
      var s = t[1];
      var e = t[2];
      if (!node.parentNode) return;
      if (s > 0) node = node.splitText(s);
      if (e - s < node.nodeValue.length) node.splitText(e - s);
      var span = document.createElement('span');
      decorate(span);
      node.parentNode.insertBefore(span, node);
      span.appendChild(node);
    });
  }

  function unwrap(el) {
    var parent = el.parentNode;
    if (!parent) return;
    while (el.firstChild) parent.insertBefore(el.firstChild, el);
    parent.removeChild(el);
    parent.normalize();
  }

  function addHighlight(h) {
    var start = h.start;
    var end = h.end;
    var txt = fullText();
    if (h.text && txt.substring(start, end) !== h.text) {
      var idx = -1;
      if (h.prefix) {
        idx = txt.indexOf(h.prefix + h.text);
        if (idx >= 0) idx += h.prefix.length;
      }
      if (idx < 0) idx = txt.indexOf(h.text);
      if (idx < 0) return;
      start = idx;
      end = idx + h.text.length;
    }
    wrapRange(start, end, function (el) {
      el.className = 'paper-hl k-' + h.kind + ' c-' + h.color + (h.note ? ' has-note' : '');
      el.setAttribute('data-pid', String(h.id));
    });
  }

  P.setHighlights = function (list) {
    var off = firstVisibleOffset();
    var spans = document.querySelectorAll('.paper-hl');
    for (var i = 0; i < spans.length; i++) unwrap(spans[i]);
    (list || []).forEach(addHighlight);
    if (ready && off >= 0) { layout(); P.goToOffset(off); }
  };

  function flash(s, e) {
    var old = document.querySelectorAll('.paper-flash');
    for (var i = 0; i < old.length; i++) unwrap(old[i]);
    wrapRange(s, e, function (el) { el.className = 'paper-flash'; });
    setTimeout(function () {
      var f = document.querySelectorAll('.paper-flash');
      for (var j = 0; j < f.length; j++) unwrap(f[j]);
    }, 2600);
  }

  // ---------------------------------------------------------------- selection
  var selTimer = null;
  document.addEventListener('selectionchange', function () {
    clearTimeout(selTimer);
    selTimer = setTimeout(reportSelection, 220);
  });

  function reportSelection() {
    var s = window.getSelection();
    if (!s || s.isCollapsed || s.rangeCount === 0) { B.onSelectionCleared(); return; }
    var r = s.getRangeAt(0);
    var text = r.toString();
    if (!text.trim()) { B.onSelectionCleared(); return; }
    var start = offsetOf(r.startContainer, r.startOffset);
    if (start < 0) return;
    var end = start + text.length;
    var full = fullText();
    var rect = r.getBoundingClientRect();
    B.onSelection(JSON.stringify({
      text: text,
      start: start,
      end: end,
      prefix: full.substring(Math.max(0, start - 32), start),
      suffix: full.substring(end, end + 32),
      top: rect.top,
      bottom: rect.bottom,
      height: window.innerHeight
    }));
  }

  P.clearSelection = function () {
    var s = window.getSelection();
    if (s) s.removeAllRanges();
  };

  P.pageText = function () {
    var s = firstVisibleOffset();
    var e = lastVisibleOffset();
    var t = fullText();
    if (s < 0) s = 0;
    if (e < 0 || e < s) e = Math.min(t.length, s + 1200);
    // Extend to the end of the current word/sentence fragment so speech does not cut mid-word.
    while (e < t.length && /\S/.test(t.charAt(e))) e++;
    return t.substring(s, e);
  };

  // ---------------------------------------------------------------- input
  var tx = 0, ty = 0, tt = 0;
  document.addEventListener('touchstart', function (e) {
    var t = e.touches[0];
    tx = t.clientX; ty = t.clientY; tt = Date.now();
  }, { passive: true });

  document.addEventListener('touchend', function (e) {
    if (!paged()) return;
    var t = e.changedTouches[0];
    var dx = t.clientX - tx;
    var dy = t.clientY - ty;
    var sel = window.getSelection();
    if (sel && !sel.isCollapsed) return;
    if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.4 && Date.now() - tt < 900) {
      if (dx < 0) P.next(); else P.prev();
    }
  }, { passive: true });

  // Links: in-document anchors and footnotes are handled here; other links go to the app.
  document.addEventListener('click', function (e) {
    var a = e.target.closest ? e.target.closest('a[href]') : null;
    if (!a) return;
    var href = a.getAttribute('href') || '';
    var type = (a.getAttributeNS('http://www.idpf.org/2007/ops', 'type') || a.getAttribute('epub:type') || '') + ' ' + (a.getAttribute('role') || '');
    var isNote = /noteref|doc-noteref/.test(type);
    if (href.charAt(0) !== '#') {
      // Links to other chapters or outside the book are handled by the app.
      e.preventDefault();
      e.stopPropagation();
      if (B.onLink) B.onLink(a.getAttribute('data-paper-href') || href);
      return;
    }
    if (href.charAt(0) === '#') {
      var target = document.getElementById(href.slice(1));
      e.preventDefault();
      e.stopPropagation();
      if (!target) return;
      var asideType = (target.getAttributeNS('http://www.idpf.org/2007/ops', 'type') || target.getAttribute('epub:type') || '') + ' ' + (target.getAttribute('role') || '');
      if (isNote || /footnote|endnote|rearnote|doc-footnote|doc-endnote/.test(asideType)) {
        B.onFootnote(target.textContent.replace(/\s+/g, ' ').trim());
      } else {
        P.goToFragment(href.slice(1));
      }
    }
  }, true);

  document.addEventListener('click', function (e) {
    if (e.defaultPrevented) return;
    if (e.target.closest && e.target.closest('a[href]')) return;
    var hl = e.target.closest ? e.target.closest('.paper-hl') : null;
    if (hl) { B.onHighlightTap(hl.getAttribute('data-pid')); return; }
    var sel = window.getSelection();
    if (sel && !sel.isCollapsed) { sel.removeAllRanges(); return; }
    var x = e.clientX / window.innerWidth;
    B.onTap(x < 0.3 ? 'left' : x > 0.7 ? 'right' : 'center');
  });

  window.addEventListener('scroll', function () { if (ready) report(); }, { passive: true });

  // ---------------------------------------------------------------- startup
  function restore() {
    var pos = JSON.parse(B.initialPosition());
    if (pos.search) P.findOccurrence(pos.search, pos.occurrence || 0);
    else if (pos.fragment) P.goToFragment(pos.fragment);
    else if (pos.offset >= 0) P.goToOffset(pos.offset);
    else if (pos.fraction >= 0) P.goToFraction(pos.fraction);
    else P.goToPage(0, false);
  }

  function init() {
    if (cfg.lang && !document.documentElement.getAttribute('lang')) {
      document.documentElement.setAttribute('lang', cfg.lang);
    }
    try { JSON.parse(B.highlights()).forEach(addHighlight); } catch (e) { /* ignore */ }
    var go = function () {
      layout();
      restore();
      ready = true;
      B.onReady(totalPages);
      report();
    };
    var fontsReady = document.fonts && document.fonts.ready ? document.fonts.ready : Promise.resolve();
    fontsReady.then(function () { requestAnimationFrame(function () { requestAnimationFrame(go); }); });

    var relayout = function () {
      if (!ready) return;
      var off = firstVisibleOffset();
      layout();
      if (off >= 0) P.goToOffset(off); else report();
    };
    window.addEventListener('resize', relayout);
    window.addEventListener('load', relayout);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
