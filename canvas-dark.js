/*
 * Smart Dark — canvas (chạy trong MAIN world của trang).
 *
 * Một số ứng dụng (Google Sheets, Docs…) vẽ nội dung bằng <canvas> nên CSS không đổi được màu.
 * Script này móc vào các lệnh vẽ của CanvasRenderingContext2D và đổi màu ngay lúc vẽ:
 *   - Nền trắng / xám trung tính        → tối (giữ thứ bậc sáng–tối)
 *   - Nền có màu do người dùng định dạng → GIỮ NGUYÊN (vẫn sáng như định dạng)
 *   - Chữ trên nền đã làm tối            → trắng (chữ màu giữ tông, chỉ sáng thêm nếu quá tối)
 *   - Chữ nằm trong ô có nền sáng giữ nguyên → giữ nguyên màu chữ (vẫn đọc được)
 *   - Đường kẻ trung tính                → đảo độ sáng (đường mờ tối → đường mờ sáng)
 * Chỉ hoạt động khi content script (isolated world) bật qua sự kiện 'smart-dark-canvas'.
 */
(() => {
  'use strict';
  if (window.__smartDarkCanvas) return;
  window.__smartDarkCanvas = true;
  if (typeof CanvasRenderingContext2D === 'undefined') return;

  const P = CanvasRenderingContext2D.prototype;
  const st = { on: false, oled: false, pureWhite: false };
  const parseCache = new Map();
  const mapCache = new Map();
  let regions = new WeakMap(); // ctx → [{x0, y0, x1, y1, light}] theo toạ độ pixel thiết bị
  const MAX_REGIONS = 3000;

  // ───── màu ─────
  function parse(s) {
    if (typeof s !== 'string') return null; // gradient / pattern → bỏ qua
    let c = parseCache.get(s);
    if (c !== undefined) return c;
    c = null;
    let m;
    if ((m = /^#([0-9a-f]{6})$/i.exec(s))) {
      const n = parseInt(m[1], 16);
      c = { r: n >> 16, g: (n >> 8) & 255, b: n & 255, a: 1 };
    } else if ((m = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$/.exec(s))) {
      c = { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] };
    }
    if (parseCache.size > 3000) parseCache.clear();
    parseCache.set(s, c);
    return c;
  }

  const lin = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
  const lum = (c) => 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
  const chroma = (c) => (Math.max(c.r, c.g, c.b) - Math.min(c.r, c.g, c.b)) / 255;

  function hsl({ r, g, b }) {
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

  function rgb(h, s, l) {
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

  const fmt = (c) => `rgba(${Math.round(c.r)}, ${Math.round(c.g)}, ${Math.round(c.b)}, ${+c.a.toFixed(3)})`;

  function cached(kind, s, fn) {
    const key = kind + s;
    let v = mapCache.get(key);
    if (v === undefined) {
      const c = parse(s);
      const m = c && fn(c);
      v = m ? fmt(m) : null;
      if (mapCache.size > 3000) mapCache.clear();
      mapCache.set(key, v);
    }
    return v;
  }

  /** Nền: chỉ làm tối màu trung tính sáng (trắng, xám nhạt). Nền có màu → giữ nguyên. */
  const mapFill = (s) => cached('f', s, (c) => {
    if (c.a === 0 || chroma(c) >= 0.06 || lum(c) <= 0.2) return null;
    const [h, sat, l] = hsl(c);
    const o = rgb(h, sat * 0.75, (st.oled ? 0 : 0.07) + (1 - l) * 0.5);
    o.a = c.a;
    return o;
  });

  /** Đường kẻ trung tính: đảo độ sáng, giữ độ trong suốt. Đường có màu → giữ. */
  const mapStroke = (s) => cached('s', s, (c) => {
    if (c.a === 0 || chroma(c) >= 0.15) return null;
    const [h, sat, l] = hsl(c);
    if (Math.abs(l - 0.5) < 0.08) return null;
    const o = rgb(h, sat, 1 - l);
    o.a = c.a;
    return o;
  });

  /** Chữ trên nền tối: trung tính → trắng; có màu → giữ tông, chỉ sáng thêm nếu quá tối. */
  const mapText = (s) => cached(st.pureWhite ? 'T' : 't', s, (c) => {
    if (c.a === 0) return null;
    if (st.pureWhite || chroma(c) < 0.15) return { r: 255, g: 255, b: 255, a: 1 };
    if (lum(c) >= 0.3 && c.a >= 1) return null;
    const [h, sat, l0] = hsl(c);
    let o = { ...c, a: 1 };
    for (let l = Math.max(l0, 0.4); l <= 0.951 && lum(o) < 0.3; l += 0.025) o = rgb(h, sat, l);
    return o;
  });

  // ───── ghi nhớ vùng nền để biết chữ đang nằm trên nền sáng hay tối ─────
  function devRect(ctx, x, y, w, h) {
    const t = ctx.getTransform();
    const xs = [x, x + w], ys = [y, y + h];
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const px of xs) for (const py of ys) {
      const X = t.a * px + t.c * py + t.e, Y = t.b * px + t.d * py + t.f;
      if (X < x0) x0 = X; if (X > x1) x1 = X; if (Y < y0) y0 = Y; if (Y > y1) y1 = Y;
    }
    return { x0, y0, x1, y1 };
  }

  function record(ctx, x, y, w, h, light) {
    const r = devRect(ctx, x, y, w, h);
    r.light = light;
    const cv = ctx.canvas;
    let list = regions.get(ctx);
    if (!list || (r.x0 <= 0 && r.y0 <= 0 && r.x1 >= cv.width && r.y1 >= cv.height)) {
      list = [];
      regions.set(ctx, list);
    }
    list.push(r);
    if (list.length > MAX_REGIONS) list.splice(0, list.length - MAX_REGIONS / 2);
  }

  function onLightBg(ctx, x, y) {
    const list = regions.get(ctx);
    if (!list || !list.length) return false;
    const t = ctx.getTransform();
    const py0 = y - 2; // ngay trên baseline, chắc chắn nằm trong ô
    const X = t.a * x + t.c * py0 + t.e, Y = t.b * x + t.d * py0 + t.f;
    for (let i = list.length - 1; i >= 0; i--) {
      const r = list[i];
      if (X >= r.x0 && X <= r.x1 && Y >= r.y0 && Y <= r.y1) return r.light;
    }
    return false;
  }

  /** Canvas tự vẽ lại chính nó (cuộn trang) → dịch các vùng đã ghi nhớ theo. */
  function blit(ctx, a) {
    const cv = ctx.canvas;
    let sx = 0, sy = 0, sw = cv.width, sh = cv.height, dx, dy;
    if (a.length >= 8) [sx, sy, sw, sh, dx, dy] = a;
    else [dx, dy] = a;
    const list = regions.get(ctx);
    if (!list) return;
    const t = ctx.getTransform();
    const shiftX = t.a * dx + t.c * dy + t.e - sx, shiftY = t.b * dx + t.d * dy + t.f - sy;
    const add = [];
    for (const r of list) {
      const x0 = Math.max(r.x0, sx), y0 = Math.max(r.y0, sy), x1 = Math.min(r.x1, sx + sw), y1 = Math.min(r.y1, sy + sh);
      if (x0 < x1 && y0 < y1) add.push({ x0: x0 + shiftX, y0: y0 + shiftY, x1: x1 + shiftX, y1: y1 + shiftY, light: r.light });
    }
    for (const r of add) list.push(r);
    if (list.length > MAX_REGIONS) list.splice(0, list.length - MAX_REGIONS / 2);
  }

  // ───── móc vào các lệnh vẽ ─────
  function withStyle(ctx, prop, value, fn, args) {
    if (!value) return fn.apply(ctx, args);
    const orig = ctx[prop];
    ctx[prop] = value;
    try { return fn.apply(ctx, args); } finally { ctx[prop] = orig; }
  }

  const o = {
    fillRect: P.fillRect, fill: P.fill, fillText: P.fillText, strokeText: P.strokeText,
    stroke: P.stroke, strokeRect: P.strokeRect, clearRect: P.clearRect, drawImage: P.drawImage,
  };

  P.fillRect = function (x, y, w, h) {
    if (!st.on) return o.fillRect.apply(this, arguments);
    const s = this.fillStyle;
    const m = mapFill(s);
    const c = parse(s);
    if (c && c.a > 0.5) record(this, x, y, w, h, !m && lum(c) > 0.2);
    return withStyle(this, 'fillStyle', m, o.fillRect, arguments);
  };

  P.clearRect = function (x, y, w, h) {
    if (st.on) record(this, x, y, w, h, false);
    return o.clearRect.apply(this, arguments);
  };

  P.fill = function () {
    if (!st.on) return o.fill.apply(this, arguments);
    return withStyle(this, 'fillStyle', mapFill(this.fillStyle), o.fill, arguments);
  };

  P.fillText = function (text, x, y) {
    if (!st.on || onLightBg(this, x, y)) return o.fillText.apply(this, arguments);
    return withStyle(this, 'fillStyle', mapText(this.fillStyle), o.fillText, arguments);
  };

  P.strokeText = function (text, x, y) {
    if (!st.on || onLightBg(this, x, y)) return o.strokeText.apply(this, arguments);
    return withStyle(this, 'strokeStyle', mapText(this.strokeStyle), o.strokeText, arguments);
  };

  P.stroke = function () {
    if (!st.on) return o.stroke.apply(this, arguments);
    return withStyle(this, 'strokeStyle', mapStroke(this.strokeStyle), o.stroke, arguments);
  };

  P.strokeRect = function () {
    if (!st.on) return o.strokeRect.apply(this, arguments);
    return withStyle(this, 'strokeStyle', mapStroke(this.strokeStyle), o.strokeRect, arguments);
  };

  P.drawImage = function (img, ...rest) {
    if (st.on && img === this.canvas) { try { blit(this, rest); } catch { /* ignore */ } }
    return o.drawImage.apply(this, arguments);
  };

  // ───── điều khiển từ content script ─────
  document.addEventListener('smart-dark-canvas', (e) => {
    let d;
    try { d = JSON.parse(e.detail); } catch { return; }
    const next = { on: !!d.on, oled: !!d.oled, pureWhite: !!d.pureWhite };
    if (next.on === st.on && next.oled === st.oled && next.pureWhite === st.pureWhite) return;
    Object.assign(st, next);
    mapCache.clear();
    regions = new WeakMap();
    // Nhờ ứng dụng vẽ lại canvas với màu mới.
    setTimeout(() => window.dispatchEvent(new Event('resize')), 0);
  });
})();
