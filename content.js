/*
 * Smart Dark — content script
 *
 * 1. Nhận diện: lấy mẫu 25 điểm trong khung nhìn, đo độ chói (relative luminance)
 *    của nền thực sự nằm dưới mỗi điểm. Trung vị sáng → trang light theme.
 * 2. Trang sáng → làm tối từng nền sáng (giữ sắc độ để còn phân lớp giao diện),
 *    đẩy chữ lên trắng tuyệt đối (alpha = 1). Chữ có màu giữ tông nhưng được
 *    đẩy lên rất sáng (luminance ≥ 0.5), tuyệt đối không để chữ xám mờ.
 * 3. Trang vốn tối → không chỉnh sửa gì.
 *
 * Mọi thay đổi là inline style `!important` có lưu giá trị gốc, nên có thể gỡ sạch.
 */
(() => {
  'use strict';

  if (window.__smartDarkLoaded) return;
  window.__smartDarkLoaded = true;
  // Nếu extension vừa được reload, bản cũ còn sót trong trang sẽ tự gỡ.
  document.dispatchEvent(new CustomEvent('smart-dark-takeover'));

  // ───────────────────────── Cấu hình ─────────────────────────
  const IS_TOP = window === window.top;
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const DEFAULTS = { enabled: true, pureWhite: false, oled: false, canvasAll: false };
  // Trang vẽ nội dung chính bằng <canvas> → bật đổi màu canvas mặc định (Google Sheets, Docs, Slides).
  const CANVAS_HOSTS = /(^|\.)docs\.google\.com$/;

  const BG_LIGHT = 0.2;    // nền có luminance > ngưỡng này sẽ bị làm tối
  const PAGE_LIGHT = 0.4;  // trung vị luminance nền ≥ ngưỡng → trang sáng
  const PAGE_DARK = 0.15;  // ≤ ngưỡng → trang tối
  const CHUNK = 4000;      // số phần tử xử lý mỗi lượt

  const SKIP = new Set(['script', 'style', 'link', 'meta', 'head', 'title', 'noscript', 'template',
    'br', 'wbr', 'base', 'param', 'source', 'track', 'img', 'picture', 'video', 'audio', 'canvas',
    'embed', 'object']);
  const SVG_SHAPES = new Set(['path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon',
    'text', 'tspan', 'textPath', 'use']);
  const SIDES = ['top', 'right', 'bottom', 'left'];
  const WHITE = { r: 255, g: 255, b: 255, a: 1 };
  const OBS_OPTS = {
    childList: true, subtree: true, attributes: true,
    attributeFilter: ['class', 'style', 'data-theme', 'data-color-mode', 'data-mode', 'theme'],
  };

  const COMMON_CSS = `
    *::before, *::after { color: inherit !important; }
    ::placeholder { color: #b4b4b4 !important; opacity: 1 !important; }
    ::selection { background-color: #3a6fd8 !important; color: #fff !important; -webkit-text-fill-color: #fff !important; }
    input, textarea, [contenteditable] { caret-color: #fff !important; }
  `;

  // ───────────────────────── Trạng thái ─────────────────────────
  let settings = { ...DEFAULTS };
  let sites = {};
  let state = 'detecting';       // detecting | applied | native-dark | off
  let lastMeasure = null;
  let paintRoot = true;          // có tô nền cho <html> hay không (iframe trong suốt thì không)
  let alive = true;

  const recs = new Map();        // el → { orig: {prop: [value, priority]}, written: {prop: value}, hover: Set|null }
  const shadowRoots = new Set();
  const pendingCE = new Map();   // custom element chưa có shadow root → số lần đã kiểm tra
  const hoverEls = new Set();
  const queue = new Set();
  let initialList = null, initialIdx = 0;
  let flushTimer = 0, evalTimer = 0, tickTimer = 0;
  let hoverTimers = [];
  let observer = null, observing = false;
  let lastHref = location.href;

  const mainSheet = makeSheet('html { color-scheme: dark !important; }' + COMMON_CSS);
  const shadowSheet = makeSheet(COMMON_CSS);
  const noTransSheet = makeSheet('*, *::before, *::after { transition: none !important; }');
  let provSheet = null;

  const siteKey = (() => {
    try {
      const ao = location.ancestorOrigins;
      if (!IS_TOP && ao && ao.length) return new URL(ao[ao.length - 1]).hostname;
    } catch { /* ignore */ }
    return location.hostname || location.protocol;
  })();

  // ───────────────────────── Màu sắc ─────────────────────────
  const colorCache = new Map();
  let ctx2d = null;

  function parseColor(str) {
    if (!str) return null;
    let c = colorCache.get(str);
    if (c !== undefined) return c;
    c = null;
    const m = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)\s*(?:[,/]\s*([\d.]+)(%?))?\s*\)$/.exec(str);
    if (m) {
      const a = m[4] === undefined ? 1 : parseFloat(m[4]) / (m[5] ? 100 : 1);
      c = { r: +m[1], g: +m[2], b: +m[3], a };
    } else if (str === 'transparent') {
      c = { r: 0, g: 0, b: 0, a: 0 };
    } else if (str !== 'none' && !str.startsWith('url(')) {
      c = canvasParse(str); // oklch(), lab(), color(display-p3 …) …
    }
    if (colorCache.size > 4000) colorCache.clear();
    colorCache.set(str, c);
    return c;
  }

  function canvasParse(str) {
    try {
      if (!ctx2d) ctx2d = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true });
      ctx2d.fillStyle = '#010203';
      const sentinel = ctx2d.fillStyle;
      ctx2d.fillStyle = str;
      if (ctx2d.fillStyle === sentinel) return null; // không phải màu hợp lệ
      ctx2d.clearRect(0, 0, 1, 1);
      ctx2d.fillRect(0, 0, 1, 1);
      const d = ctx2d.getImageData(0, 0, 1, 1).data;
      return { r: d[0], g: d[1], b: d[2], a: d[3] / 255 };
    } catch {
      return null;
    }
  }

  const lin = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
  const lum = (c) => 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);

  function rgbToHsl({ r, g, b }) {
    r /= 255; g /= 255; b /= 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2;
    let h = 0, s = 0;
    if (max !== min) {
      const d = max - min;
      s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
      else if (max === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h /= 6;
    }
    return [h, s, l];
  }

  function hslToRgb(h, s, l) {
    if (s === 0) { const v = Math.round(l * 255); return { r: v, g: v, b: v, a: 1 }; }
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s, p = 2 * l - q;
    const f = (t) => {
      if (t < 0) t += 1; if (t > 1) t -= 1;
      if (t < 1 / 6) return p + (q - p) * 6 * t;
      if (t < 1 / 2) return q;
      if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
      return p;
    };
    return { r: Math.round(f(h + 1 / 3) * 255), g: Math.round(f(h) * 255), b: Math.round(f(h - 1 / 3) * 255), a: 1 };
  }

  function fmt(c) {
    const r = Math.round(c.r), g = Math.round(c.g), b = Math.round(c.b);
    return c.a >= 1 ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${+c.a.toFixed(3)})`;
  }

  const baseL = () => (settings.oled ? 0 : 0.07); // #121212 hoặc #000

  function baseColor() {
    const v = Math.round(baseL() * 255);
    return { r: v, g: v, b: v, a: 1 };
  }

  /** Nền sáng → nền tối, giữ tông màu & thứ bậc (trắng → đậm nhất, xám nhạt → nhỉnh hơn chút). */
  function mapBg(c) {
    const [h, s, l] = rgbToHsl(c);
    const o = hslToRgb(h, s * 0.75, baseL() + (1 - l) * 0.5);
    o.a = c.a;
    return o;
  }

  /** Chữ → sáng tối đa. Xám/đen → trắng tuyệt đối. Chữ có màu → giữ tông, đẩy sáng (luminance ≥ 0.5). Luôn alpha = 1. */
  function mapText(c) {
    const [h, s] = rgbToHsl(c);
    const chroma = (Math.max(c.r, c.g, c.b) - Math.min(c.r, c.g, c.b)) / 255;
    if (settings.pureWhite || s < 0.25 || chroma < 0.15) return WHITE;
    const ns = Math.min(s, 0.95);
    let o = null;
    for (let l = 0.75; l <= 0.951; l += 0.025) {
      o = hslToRgb(h, ns, l);
      if (lum(o) >= 0.5) break;
    }
    return o;
  }

  function mapBorder(c) {
    const [h, s, l] = rgbToHsl(c);
    const o = hslToRgb(h, s * 0.6, (settings.oled ? 0.13 : 0.18) + (1 - l) * 0.25);
    o.a = c.a;
    return o;
  }

  const COLOR_TOKEN = /(?:rgba?|hsla?|hwb|oklab|oklch|lab|lch|color)\([^()]*\)/g;
  function mapColorsIn(str, fn) {
    return str.replace(COLOR_TOKEN, (tok) => {
      const c = parseColor(tok);
      const m = c && fn(c);
      return m ? fmt(m) : tok;
    });
  }

  // ───────────────────────── Stylesheet ─────────────────────────
  function makeSheet(css) {
    try { const s = new CSSStyleSheet(); s.replaceSync(css); return s; } catch { return null; }
  }
  function adopt(target, sheet) {
    if (!sheet) return;
    try {
      const list = target.adoptedStyleSheets;
      if (!list.includes(sheet)) target.adoptedStyleSheets = [...list, sheet];
    } catch { /* ignore */ }
  }
  function unadopt(target, sheet) {
    if (!sheet) return;
    try {
      const list = target.adoptedStyleSheets;
      if (list.includes(sheet)) target.adoptedStyleSheets = list.filter((s) => s !== sheet);
    } catch { /* ignore */ }
  }

  function addProvisional() {
    const b = fmt(baseColor());
    provSheet = makeSheet(`html { color-scheme: dark !important; }
      html, body { background-color: ${b} !important; color: #fff !important; }`);
    adopt(document, provSheet);
  }
  function removeProvisional() {
    if (provSheet) { unadopt(document, provSheet); provSheet = null; }
  }

  // ───────────────────────── Ghi / khôi phục inline style ─────────────────────────
  function setProp(el, prop, value, hover = false) {
    let rec = recs.get(el);
    if (!rec) { rec = { orig: Object.create(null), written: Object.create(null), hover: null }; recs.set(el, rec); }
    const st = el.style;
    if (!(prop in rec.orig)) rec.orig[prop] = [st.getPropertyValue(prop), st.getPropertyPriority(prop)];
    st.setProperty(prop, value, 'important');
    rec.written[prop] = st.getPropertyValue(prop);
    if (hover) (rec.hover || (rec.hover = new Set())).add(prop);
    else if (rec.hover) rec.hover.delete(prop);
  }

  function restoreProp(el, rec, prop) {
    const st = el.style;
    // Chỉ trả lại giá trị gốc nếu trang chưa tự ghi đè thuộc tính này sau chúng ta.
    if (st.getPropertyValue(prop) === rec.written[prop] && st.getPropertyPriority(prop) === 'important') {
      const [v, p] = rec.orig[prop];
      if (v) st.setProperty(prop, v, p); else st.removeProperty(prop);
    }
    delete rec.orig[prop];
    delete rec.written[prop];
    if (rec.hover) rec.hover.delete(prop);
  }

  function restoreEl(el, rec = recs.get(el)) {
    if (!rec) return;
    for (const p of Object.keys(rec.written)) restoreProp(el, rec, p);
    recs.delete(el);
  }

  function restoreHover(el) {
    const rec = recs.get(el);
    if (!rec || !rec.hover) return;
    for (const p of [...rec.hover]) restoreProp(el, rec, p);
    rec.hover = null;
    if (!Object.keys(rec.written).length) recs.delete(el);
  }

  /** Chạy fn mà không để MutationObserver của chính mình bắt các thay đổi do fn gây ra. */
  function ourWrite(fn) {
    const pending = observing ? observer.takeRecords() : null;
    try { fn(); } finally { if (observing) observer.takeRecords(); }
    if (pending && pending.length) onMutations(pending);
  }

  // ───────────────────────── Duyệt DOM ─────────────────────────
  function getShadow(el) {
    let sr = el.shadowRoot;
    if (!sr && el.localName.includes('-') && chrome.dom && chrome.dom.openOrClosedShadowRoot) {
      try { sr = chrome.dom.openOrClosedShadowRoot(el); } catch { /* ignore */ }
    }
    return sr || null;
  }

  function hookShadow(sr) {
    if (shadowRoots.has(sr)) return;
    shadowRoots.add(sr);
    adopt(sr, shadowSheet);
    if (observing) observer.observe(sr, OBS_OPTS);
  }

  function collect(node, sink, cap = Infinity) {
    let count = 0;
    const walk = (root) => {
      const list = root.querySelectorAll('*');
      for (let i = 0; i < list.length && count < cap; i++, count++) visit(list[i]);
    };
    const visit = (el) => {
      sink(el);
      const sr = getShadow(el);
      if (sr) { hookShadow(sr); walk(sr); }
    };
    if (node.nodeType === 1) visit(node);
    if (node.querySelectorAll) walk(node);
  }

  const toQueue = (el) => queue.add(el);

  function eligible(el) {
    if (!el.isConnected || !el.style) return false;
    if (el.namespaceURI === SVG_NS) return el.localName === 'svg' || SVG_SHAPES.has(el.localName);
    return !SKIP.has(el.localName);
  }

  // ───────────────────────── Xử lý phần tử ─────────────────────────
  function readInfo(el) {
    const cs = getComputedStyle(el);
    if (el.namespaceURI === SVG_NS && el.localName !== 'svg') {
      return { el, svg: true, fill: cs.fill, stroke: cs.stroke };
    }
    return {
      el,
      bg: cs.backgroundColor,
      bgi: cs.backgroundImage,
      color: cs.color,
      tfc: cs.webkitTextFillColor,
      bc: [
        cs.borderTopWidth !== '0px' ? cs.borderTopColor : null,
        cs.borderRightWidth !== '0px' ? cs.borderRightColor : null,
        cs.borderBottomWidth !== '0px' ? cs.borderBottomColor : null,
        cs.borderLeftWidth !== '0px' ? cs.borderLeftColor : null,
      ],
      shadow: cs.boxShadow,
      opacity: cs.opacity,
      anim: cs.animationName,
      // Với <html>: đọc luôn nền <body> ở pha đọc (khi lớp tạm đang tắt) để quyết định có tô canvas không.
      bodyBg: el === document.documentElement && document.body
        ? getComputedStyle(document.body).backgroundColor : null,
    };
  }

  function writeInfo(info) {
    const el = info.el;
    if (info.svg) { writeSvg(info); return; }

    // Nền
    const bg = parseColor(info.bg);
    if (bg && bg.a > 0 && lum(bg) > BG_LIGHT) {
      setProp(el, 'background-color', fmt(mapBg(bg)));
    } else if (el === document.documentElement && paintRoot && (!bg || bg.a < 1)) {
      const bb = parseColor(info.bodyBg);
      // Body có nền riêng thì để nó tự lan ra canvas; chỉ tô <html> khi cả hai đều trong suốt.
      if (!bb || bb.a < 1) setProp(el, 'background-color', fmt(baseColor()));
    }
    if (info.bgi && info.bgi !== 'none' && info.bgi.includes('gradient') && !info.bgi.includes('url(')) {
      const v = mapColorsIn(info.bgi, (c) => (c.a > 0 && lum(c) > BG_LIGHT ? mapBg(c) : null));
      if (v !== info.bgi) setProp(el, 'background-image', v);
    }

    // Chữ — sáng tối đa, alpha = 1
    const col = parseColor(info.color);
    if (col && col.a > 0) {
      const t = fmt(mapText(col));
      if (t !== info.color) setProp(el, 'color', t);
    }
    if (info.tfc && info.tfc !== info.color) {
      const c = parseColor(info.tfc);
      if (c && c.a > 0) {
        const t = fmt(mapText(c));
        if (t !== info.tfc) setProp(el, '-webkit-text-fill-color', t);
      }
    }

    // Viền & bóng sáng → tối
    for (let i = 0; i < 4; i++) {
      const c = parseColor(info.bc[i]);
      if (c && c.a > 0 && lum(c) > 0.25) setProp(el, `border-${SIDES[i]}-color`, fmt(mapBorder(c)));
    }
    if (info.shadow && info.shadow !== 'none') {
      const v = mapColorsIn(info.shadow, (c) => (c.a > 0.2 && lum(c) > 0.45 ? mapBorder(c) : null));
      if (v !== info.shadow) setProp(el, 'box-shadow', v);
    }

    // Chữ bị làm mờ bằng opacity (kiểu "chữ phụ" opacity: .6) → đưa về 1
    const op = parseFloat(info.opacity);
    if (op >= 0.35 && op < 1 && info.anim === 'none' && isTextOnly(el)) setProp(el, 'opacity', '1');
  }

  function writeSvg(info) {
    const el = info.el;
    const f = parseColor(info.fill);
    if (f && f.a > 0) {
      const L = lum(f);
      if (L < 0.18) setProp(el, 'fill', fmt(mapText(f)));
      else if (L > 0.75 && el.localName === 'rect' && isBackdropRect(el)) setProp(el, 'fill', fmt(mapBg(f)));
    }
    const s = parseColor(info.stroke);
    if (s && s.a > 0 && lum(s) < 0.18) setProp(el, 'stroke', fmt(mapText(s)));
  }

  function isBackdropRect(el) {
    try {
      const svg = el.ownerSVGElement;
      if (!svg) return false;
      const a = el.getBoundingClientRect(), b = svg.getBoundingClientRect();
      return b.width * b.height > 0 && a.width * a.height >= 0.5 * b.width * b.height;
    } catch {
      return false;
    }
  }

  function isTextOnly(el) {
    if (el.closest('[disabled], [aria-disabled="true"]')) return false;
    const text = el.textContent;
    if (!text || text.length > 3000 || !/\S/.test(text)) return false;
    return !el.querySelector('img, svg, video, canvas, picture, iframe');
  }

  function processBatch(batch, guardTransitions) {
    batch = batch.filter(eligible);
    if (!batch.length) return;
    ourWrite(() => {
      // Tắt transition để đọc được giá trị cuối cùng (không phải giá trị đang chuyển động).
      const saved = guardTransitions ? batch.map((el) => {
        const st = el.style;
        const v = [st.getPropertyValue('transition-property'), st.getPropertyPriority('transition-property')];
        st.setProperty('transition-property', 'none', 'important');
        return v;
      }) : null;

      for (const el of batch) { const rec = recs.get(el); if (rec) restoreEl(el, rec); }
      // Lớp nền tối tạm (chống chớp trắng) phải tắt khi đọc màu gốc, nếu không <html>/<body>
      // sẽ bị đọc là "đã tối" → không được ghi đè → trắng trở lại khi lớp tạm bị gỡ.
      if (provSheet) provSheet.disabled = true;
      const infos = batch.map(readInfo);
      if (provSheet) provSheet.disabled = false;
      for (const info of infos) writeInfo(info);

      if (saved) {
        for (const el of batch) void getComputedStyle(el).backgroundColor; // chốt style khi transition còn tắt
        batch.forEach((el, i) => {
          const [v, p] = saved[i];
          if (v) el.style.setProperty('transition-property', v, p); else el.style.removeProperty('transition-property');
        });
      }
    });
    for (const el of batch) {
      if (el.localName.includes('-') && !getShadow(el) && pendingCE.size < 3000) pendingCE.set(el, 0);
    }
  }

  function scheduleFlush(delay) {
    if (!flushTimer) flushTimer = setTimeout(flush, delay);
  }

  function flush() {
    clearTimeout(flushTimer);
    flushTimer = 0;
    if (state !== 'applied') return;
    if (queue.size) {
      const batch = [];
      for (const el of queue) { batch.push(el); if (batch.length >= CHUNK) break; }
      for (const el of batch) queue.delete(el);
      processBatch(batch, true);
    } else if (initialList) {
      const end = Math.min(initialIdx + CHUNK, initialList.length);
      processBatch(initialList.slice(initialIdx, end), false);
      initialIdx = end;
      if (end >= initialList.length) initialList = null;
    }
    if (queue.size || initialList) scheduleFlush(16);
  }

  // ───────────────────────── Theo dõi thay đổi ─────────────────────────
  function onMutations(list) {
    if (state !== 'applied' || !alive) return;
    const docEl = document.documentElement, body = document.body;
    let themeChanged = false;
    for (const m of list) {
      if (m.type === 'childList') {
        for (const n of m.addedNodes) if (n.nodeType === 1) collect(n, toQueue);
      } else {
        const t = m.target;
        if (t === docEl || t === body) { themeChanged = true; queue.add(t); }
        else if (m.attributeName === 'style') queue.add(t);
        else collect(t, toQueue, 800);
      }
    }
    if (queue.size) flush();
    if (themeChanged) scheduleEvaluate(350);
  }

  function startObserver() {
    if (!observer) observer = new MutationObserver(onMutations);
    observer.observe(document.documentElement, OBS_OPTS);
    for (const sr of shadowRoots) observer.observe(sr, OBS_OPTS);
    observing = true;
  }

  function stopObserver() {
    if (observer) observer.disconnect();
    observing = false;
  }

  // Phần tử chỉ chuyển nền sáng khi rê chuột (nền gốc trong suốt) → làm tối tạm thời.
  // Không chỉ phần tử dưới chuột và tổ tiên của nó: luật kiểu `tr:hover td { background }`
  // tô sáng cả các ô anh em (cột last commit, last update…), nên quét thêm con cháu
  // của các tổ tiên gần, giới hạn số node để không phải duyệt cả trang.
  const HOVER_CHAIN = 10;
  const HOVER_SCAN = 400;

  function hoverCandidates(chain) {
    const out = new Set();
    let budget = HOVER_SCAN;
    for (const el of chain) {
      out.add(el);
      if (budget <= 0) continue;
      // Đếm trước: cây con quá lớn thì dừng (tổ tiên cao hơn còn lớn hơn nữa).
      const sub = [];
      const tw = document.createTreeWalker(el, NodeFilter.SHOW_ELEMENT);
      let n = tw.nextNode();
      while (n && sub.length <= budget) { sub.push(n); n = tw.nextNode(); }
      if (sub.length > budget) { budget = 0; continue; }
      budget -= sub.length;
      for (const d of sub) out.add(d);
    }
    return [...out];
  }

  function onPointerOver(e) {
    if (state !== 'applied') return;
    const chain = [];
    for (const n of e.composedPath()) {
      if (n.nodeType === 1) { chain.push(n); if (chain.length >= HOVER_CHAIN) break; }
    }
    if (!chain.length) return;
    const cands = hoverCandidates(chain).filter((el) => eligible(el) && el.namespaceURI !== SVG_NS);
    for (const t of hoverTimers) clearTimeout(t);
    hoverPass(chain[0], cands, true);
    // Lưới an toàn cho hiệu ứng hover chạy bằng JS / animation.
    const later = () => hoverPass(chain[0], cands, false);
    hoverTimers = [setTimeout(later, 200), setTimeout(later, 450)];
  }

  /**
   * full = true: gỡ toàn bộ override hover cũ rồi đo lại từ đầu, tất cả trong một tác vụ
   * đồng bộ (không kịp vẽ khung hình nào → không chớp). Transition tạm tắt để đọc được
   * màu hover cuối cùng thay vì màu đang chuyển dở.
   */
  function hoverPass(target, cands, full) {
    if (state !== 'applied') return;
    let hovered = false;
    try { hovered = target.isConnected && target.matches(':hover'); } catch { /* ignore */ }
    if (!full && !hovered) return;

    ourWrite(() => {
      const guarded = new Map();
      const guard = (el) => {
        if (guarded.has(el) || !el.style) return;
        const st = el.style;
        guarded.set(el, [st.getPropertyValue('transition-property'), st.getPropertyPriority('transition-property')]);
        st.setProperty('transition-property', 'none', 'important');
      };
      if (full) {
        for (const el of cands) guard(el);
        for (const el of hoverEls) { if (el.isConnected) guard(el); restoreHover(el); }
        hoverEls.clear();
      }

      if (hovered) {
        const todo = [];
        for (const el of cands) {
          if (!el.isConnected) continue;
          const cs = getComputedStyle(el);
          const bg = parseColor(cs.backgroundColor), col = parseColor(cs.color);
          const nb = bg && bg.a > 0.1 && lum(bg) > BG_LIGHT ? fmt(mapBg(bg)) : null;
          let nc = null;
          if (col && col.a > 0) { const t = fmt(mapText(col)); if (t !== cs.color) nc = t; }
          if (nb || nc) todo.push([el, nb, nc]);
        }
        for (const [el, nb, nc] of todo) {
          if (nb) setProp(el, 'background-color', nb, true);
          if (nc) setProp(el, 'color', nc, true);
          hoverEls.add(el);
        }
      }

      if (guarded.size) {
        for (const el of guarded.keys()) void getComputedStyle(el).backgroundColor; // chốt style khi transition còn tắt
        for (const [el, [v, p]] of guarded) {
          if (v) el.style.setProperty('transition-property', v, p); else el.style.removeProperty('transition-property');
        }
      }
    });
  }

  // ───────────────────────── Bật / tắt ─────────────────────────
  function applyAll() {
    state = 'applied';
    adopt(document, mainSheet);
    startObserver();
    queue.clear();
    const all = [];
    collect(document.documentElement, (el) => all.push(el));
    initialList = all;
    initialIdx = 0;
    flush(); // lượt đầu chạy đồng bộ (đầu trang ≈ vùng đang nhìn), phần còn lại chia nhỏ
  }

  function revertAll() {
    stopObserver();
    clearTimeout(flushTimer); flushTimer = 0;
    for (const t of hoverTimers) clearTimeout(t);
    queue.clear(); initialList = null; hoverEls.clear(); pendingCE.clear();
    for (const [el, rec] of recs) restoreEl(el, rec);
    recs.clear();
    unadopt(document, mainSheet);
    for (const sr of shadowRoots) unadopt(sr, shadowSheet);
    shadowRoots.clear();
  }

  // ───────────────────────── Nhận diện nền ─────────────────────────
  function canvasLum() {
    if (!IS_TOP) return null; // canvas của iframe trong suốt → không kết luận
    const cs = getComputedStyle(document.documentElement).colorScheme || '';
    const dark = /\bdark\b/.test(cs) &&
      (!/\blight\b/.test(cs) || matchMedia('(prefers-color-scheme: dark)').matches);
    return dark ? 0 : 1;
  }

  function score(samples) {
    const lums = [];
    let opaque = 0;
    const docEl = document.documentElement, body = document.body;
    for (const el of samples) {
      let L = null;
      for (let n = el; n; n = n.parentElement) {
        let c = parseColor(getComputedStyle(n).backgroundColor);
        // <html> trong suốt → trình duyệt vẽ nền của <body> lên toàn canvas (background propagation)
        if (n === docEl && (!c || c.a < 0.5) && body) c = parseColor(getComputedStyle(body).backgroundColor);
        if (c && c.a >= 0.5) { L = lum(c); opaque++; break; }
      }
      if (L === null) L = canvasLum();
      if (L !== null) lums.push(L);
    }
    const tc = parseColor(getComputedStyle(document.body || document.documentElement).color);
    const textL = tc ? lum(tc) : null;

    let verdict, med = null;
    if (lums.length) {
      lums.sort((a, b) => a - b);
      med = lums[lums.length >> 1];
      if (med >= PAGE_LIGHT) verdict = 'light';
      else if (med <= PAGE_DARK) verdict = 'dark';
      else verdict = textL !== null && textL < 0.25 ? 'light' : 'dark';
    } else {
      const hasText = /\S/.test((document.body && document.body.textContent) || '');
      verdict = !hasText ? 'unknown' : textL !== null && textL < 0.3 ? 'light' : 'dark';
    }
    return { verdict, score: med, textL, opaque: opaque > 0 };
  }

  /** Đo nền "sạch": tạm gỡ mọi thay đổi của extension trên các phần tử được lấy mẫu. */
  function measureClean() {
    const docEl = document.documentElement;
    if (!docEl) return null;
    const W = innerWidth, H = innerHeight, samples = [];
    if (W > 0 && H > 0) {
      for (let i = 1; i <= 5; i++) {
        for (let j = 1; j <= 5; j++) {
          const el = document.elementFromPoint((W * i) / 6, (H * j) / 6);
          if (el) samples.push(el);
        }
      }
    }
    if (!samples.length) samples.push(document.body || docEl);

    const chain = new Set([docEl]);
    if (document.body) chain.add(document.body);
    for (const el of samples) for (let n = el; n; n = n.parentElement) chain.add(n);

    let result = null;
    ourWrite(() => {
      const saved = [];
      adopt(document, noTransSheet);
      if (mainSheet) mainSheet.disabled = true;
      if (provSheet) provSheet.disabled = true;
      for (const n of chain) {
        const rec = recs.get(n);
        if (!rec) continue;
        for (const p in rec.written) {
          const [v, pr] = rec.orig[p];
          saved.push([n, p, rec.written[p]]);
          if (v) n.style.setProperty(p, v, pr); else n.style.removeProperty(p);
        }
      }
      try {
        result = score(samples);
      } finally {
        for (const [n, p, v] of saved) n.style.setProperty(p, v, 'important');
        if (mainSheet) mainSheet.disabled = false;
        if (provSheet) provSheet.disabled = false;
        void docEl.offsetWidth; // chốt style khi transition còn tắt
        unadopt(document, noTransSheet);
      }
    });
    return result;
  }

  function siteMode() {
    const m = sites[siteKey];
    return m === 'on' || m === 'off' ? m : 'auto';
  }

  function evaluate() {
    evaluateInner();
    syncCanvas();
  }

  /** Báo cho canvas-dark.js (MAIN world) bật/tắt việc đổi màu nội dung canvas. */
  let canvasSent = null;
  function syncCanvas() {
    const on = alive && state === 'applied' && (settings.canvasAll || CANVAS_HOSTS.test(siteKey));
    const detail = JSON.stringify({ on, oled: settings.oled, pureWhite: settings.pureWhite });
    if (detail === canvasSent) return;
    canvasSent = detail;
    document.dispatchEvent(new CustomEvent('smart-dark-canvas', { detail }));
  }

  function evaluateInner() {
    if (!alive) return;
    clearTimeout(evalTimer);
    const mode = siteMode();
    if (!settings.enabled || mode === 'off') {
      if (state === 'applied') revertAll();
      removeProvisional();
      state = 'off';
      return;
    }
    const m = measureClean();
    if (m) lastMeasure = m;

    if (mode === 'on' || (m && m.verdict === 'light')) {
      paintRoot = IS_TOP || !!(m && m.opaque);
      if (state !== 'applied') applyAll();
    } else if (m && m.verdict === 'dark') {
      if (state === 'applied') revertAll();
      state = 'native-dark';
    } else if (state !== 'applied') {
      state = 'native-dark'; // không chắc chắn → không đụng vào
    }
    removeProvisional();
    if (IS_TOP && mode === 'auto' && m && m.verdict !== 'unknown') rememberVerdict(m.verdict);
  }

  function scheduleEvaluate(ms) {
    clearTimeout(evalTimer);
    evalTimer = setTimeout(evaluate, ms);
  }

  async function rememberVerdict(v) {
    try {
      const { verdicts = {} } = await chrome.storage.local.get('verdicts');
      if (verdicts[siteKey] === v) return;
      verdicts[siteKey] = v;
      const keys = Object.keys(verdicts);
      for (const k of keys.slice(0, Math.max(0, keys.length - 800))) delete verdicts[k];
      await chrome.storage.local.set({ verdicts });
    } catch { /* extension đã bị gỡ/reload */ }
  }

  // ───────────────────────── Vòng đời ─────────────────────────
  function tick() {
    if (!alive) return;
    if (!chrome.runtime || !chrome.runtime.id) { teardown(); return; }
    if (location.href !== lastHref) { lastHref = location.href; scheduleEvaluate(700); }
    if (state !== 'applied') return;
    adopt(document, mainSheet); // phòng khi trang ghi đè document.adoptedStyleSheets
    for (const [el, n] of pendingCE) {
      const sr = el.isConnected && getShadow(el);
      if (sr) { pendingCE.delete(el); hookShadow(sr); collect(sr, toQueue); }
      else if (n >= 5 || !el.isConnected) pendingCE.delete(el);
      else pendingCE.set(el, n + 1);
    }
    if (queue.size) flush();
  }

  function teardown() {
    if (!alive) return;
    alive = false;
    clearInterval(tickTimer);
    clearTimeout(evalTimer);
    revertAll();
    removeProvisional();
    state = 'off';
    syncCanvas();
    document.removeEventListener('mouseover', onPointerOver, true);
  }

  function domReady() {
    if (document.readyState !== 'loading') return Promise.resolve();
    return new Promise((r) => document.addEventListener('DOMContentLoaded', r, { once: true }));
  }

  function stylesReady(timeout) {
    const pending = [...document.querySelectorAll('link[rel~="stylesheet" i]')]
      .filter((l) => !l.sheet && !l.disabled);
    if (!pending.length) return Promise.resolve();
    const loads = pending.map((l) => new Promise((r) => {
      l.addEventListener('load', r, { once: true });
      l.addEventListener('error', r, { once: true });
    }));
    return Promise.race([Promise.all(loads), new Promise((r) => setTimeout(r, timeout))]);
  }

  function onStorageChanged(ch, area) {
    if (area !== 'local' || !alive) return;
    let reapply = false, reeval = false;
    if (ch.settings) {
      const old = settings;
      settings = { ...DEFAULTS, ...(ch.settings.newValue || {}) };
      if (old.enabled !== settings.enabled) reeval = true;
      if (old.pureWhite !== settings.pureWhite || old.oled !== settings.oled) reapply = true;
    }
    if (ch.sites) {
      const before = siteMode();
      sites = ch.sites.newValue || {};
      if (siteMode() !== before) reeval = true;
    }
    if (reapply && state === 'applied') { revertAll(); applyAll(); }
    if (reeval) evaluate();
    syncCanvas();
  }

  async function boot() {
    document.addEventListener('smart-dark-takeover', teardown);

    let data = {};
    try { data = await chrome.storage.local.get(['settings', 'sites', 'verdicts']); } catch { /* ignore */ }
    settings = { ...DEFAULTS, ...(data.settings || {}) };
    sites = data.sites || {};

    // Trang đã từng được nhận diện là sáng → phủ nền tối tạm ngay từ đầu để đỡ chớp trắng.
    const mode = siteMode();
    if (alive && settings.enabled && mode !== 'off' &&
        (mode === 'on' || (data.verdicts || {})[siteKey] === 'light')) {
      addProvisional();
    }

    chrome.storage.onChanged.addListener(onStorageChanged);
    if (IS_TOP) {
      chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
        if (!msg || msg.type !== 'smart-dark:status') return;
        sendResponse({
          site: siteKey,
          state,
          mode: siteMode(),
          enabled: settings.enabled,
          score: lastMeasure ? lastMeasure.score : null,
          verdict: lastMeasure ? lastMeasure.verdict : null,
        });
      });
    }

    await domReady();
    await stylesReady(1500);
    if (!alive) return;

    evaluate();
    document.addEventListener('mouseover', onPointerOver, { capture: true, passive: true });
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => scheduleEvaluate(400));
    if (document.readyState !== 'complete') addEventListener('load', () => scheduleEvaluate(100), { once: true });
    // Trang SPA / tự đổi theme sau khi tải → kiểm tra lại vài lần.
    setTimeout(() => alive && evaluate(), 1500);
    setTimeout(() => alive && evaluate(), 4000);
    tickTimer = setInterval(tick, 1000);
  }

  boot();
})();
