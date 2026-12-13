// PostScript / EPS -> SVG for the "upload a template" feature.
//
// The converter is a small stack-machine PostScript interpreter in the shape of https://github.com/claricle/postsvg
// (BSD-2-Clause): tokenizer -> operand/dictionary-stack interpreter with a graphics state -> SVG builder. postsvg
// is Ruby (not runnable in a browser or the Android WebView), and its interpreter has no control flow or stack
// operators, which real EPS files rely on (def/bind procedure shortcuts, dup/exch/roll, if/ifelse/repeat/for ...).
// This port keeps the same output model (paths in page space, one SVG element per painting operator) and adds those.
//
// Not supported on purpose: text, images and shadings. Output is line art for colouring, so they are skipped.
//
// API (classic script, no DOM needed):  MalenImport.epsToSvg(text) -> { svg, warnings }
//                                       MalenImport.extractEps(bytes) -> string (unwraps DOS EPS binary headers)
//                                       MalenImport.sniff(bytes) -> "svg" | "eps" | "zip" | null
//                                       MalenImport.readZip(bytes) -> entries [{ name, dir, size, csize, method, encrypted, offset }]
//                                       MalenImport.inflateEntry(bytes, entry, maxBytes) -> Promise<Uint8Array>
(function (root) {
"use strict";

const MAX_STEPS = 4e6, MAX_MS = 8000, MAX_DEPTH = 300;

class Name { constructor(n) { this.n = n; } }     // literal name: /foo
class Op { constructor(n) { this.n = n; } }       // executable name (foo)
class Str { constructor(s) { this.s = s; } }
class Proc { constructor(a) { this.a = a; } }     // executable array: { ... }
class Dict { constructor() { this.m = new Map(); } }
class Save { constructor(gs, depth) { this.gs = gs; this.depth = depth; } }
const MARK = { mark: true }, NULL = { null: true };
const EXIT = { exit: true }, STOP = { stop: true }, QUIT = { quit: true };
class PSError extends Error {}

/* ---------------------------------------------------------------- tokenizer */
const NUM = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/, RADIX = /^(\d+)#([0-9a-zA-Z]+)$/;
function parse(src) {
  const n = src.length, stack = [[]];
  const push = o => stack[stack.length - 1].push(o);
  const isWS = c => c === 32 || c === 10 || c === 13 || c === 9 || c === 12 || c === 0;
  const isDelim = ch => ch === "(" || ch === ")" || ch === "<" || ch === ">" || ch === "[" || ch === "]" || ch === "{" || ch === "}" || ch === "/" || ch === "%";
  let i = 0;
  const skipTo = (marker) => { const j = src.indexOf(marker, i); i = j < 0 ? n : j; };
  while (i < n) {
    const c = src.charCodeAt(i);
    if (isWS(c)) { i++; continue; }
    const ch = src[i];
    if (ch === "%") {
      // DSC sections holding binary data (fonts, inline binary) would derail the tokenizer: jump over them.
      if (src.startsWith("%%BeginBinary", i)) { skipTo("%%EndBinary"); continue; }
      if (src.startsWith("%%BeginData", i) && /Binary/.test(src.slice(i, i + 80))) { skipTo("%%EndData"); continue; }
      if (src.startsWith("%%BeginFont", i)) { skipTo("%%EndFont"); continue; }
      if (src.startsWith("%%BeginResource: font", i) || src.startsWith("%%BeginResource:font", i)) { skipTo("%%EndResource"); continue; }
      while (i < n && src[i] !== "\n" && src[i] !== "\r") i++;
      continue;
    }
    if (ch === "(") {
      let depth = 1, s = ""; i++;
      while (i < n && depth > 0) {
        const d = src[i++];
        if (d === "\\") {
          const e = src[i++];
          if (e === "n") s += "\n"; else if (e === "r") s += "\r"; else if (e === "t") s += "\t"; else if (e === "b") s += "\b"; else if (e === "f") s += "\f";
          else if (e >= "0" && e <= "7") { let o = e; while (o.length < 3 && src[i] >= "0" && src[i] <= "7") o += src[i++]; s += String.fromCharCode(parseInt(o, 8) & 255); }
          else if (e === "\n") { /* line continuation */ } else if (e === "\r") { if (src[i] === "\n") i++; }
          else s += e;
        } else if (d === "(") { depth++; s += d; } else if (d === ")") { depth--; if (depth) s += d; } else s += d;
      }
      push(new Str(s)); continue;
    }
    if (ch === "<") {
      if (src[i + 1] === "<") { push(new Op("<<")); i += 2; continue; }
      if (src[i + 1] === "~") { skipTo("~>"); i += 2; push(new Str("")); continue; }   // ascii85 (image data): not decoded
      let hex = ""; i++;
      while (i < n && src[i] !== ">") { const h = src[i++]; if (/[0-9a-fA-F]/.test(h)) hex += h; }
      i++;
      if (hex.length % 2) hex += "0";
      let s = ""; for (let k = 0; k < hex.length; k += 2) s += String.fromCharCode(parseInt(hex.substr(k, 2), 16));
      push(new Str(s)); continue;
    }
    if (ch === ">") { if (src[i + 1] === ">") { push(new Op(">>")); i += 2; } else i++; continue; }
    if (ch === "[" || ch === "]") { push(new Op(ch)); i++; continue; }
    if (ch === "{") { stack.push([]); i++; continue; }
    if (ch === "}") { i++; if (stack.length > 1) { const b = stack.pop(); push(new Proc(b)); } continue; }
    if (ch === ")") { i++; continue; }
    if (ch === "/") {
      i++; if (src[i] === "/") i++;
      const s = i; while (i < n && !isWS(src.charCodeAt(i)) && !isDelim(src[i])) i++;
      push(new Name(src.slice(s, i))); continue;
    }
    const s = i; while (i < n && !isWS(src.charCodeAt(i)) && !isDelim(src[i])) i++;
    const t = src.slice(s, i);
    if (NUM.test(t)) push(parseFloat(t));
    else { const r = RADIX.exec(t); if (r && +r[1] >= 2 && +r[1] <= 36) push(parseInt(r[2], +r[1])); else {
      push(new Op(t));
      if (t === "eexec") skipTo("cleartomark");   // encrypted Type 1 font data follows
    } }
  }
  while (stack.length > 1) { const b = stack.pop(); stack[stack.length - 1].push(new Proc(b)); }
  return stack[0];
}

/* ------------------------------------------------------------ matrix helpers */
// PostScript matrices [a b c d tx ty]; x' = a x + c y + tx, y' = b x + d y + ty. mul(A, B) applies A first, then B.
const IDENT = [1, 0, 0, 1, 0, 0];
const mmul = (A, B) => [A[0] * B[0] + A[1] * B[2], A[0] * B[1] + A[1] * B[3], A[2] * B[0] + A[3] * B[2], A[2] * B[1] + A[3] * B[3],
  A[4] * B[0] + A[5] * B[2] + B[4], A[4] * B[1] + A[5] * B[3] + B[5]];
function minv(m) {
  const det = m[0] * m[3] - m[1] * m[2];
  if (!det) throw new PSError("undefinedresult");
  return [m[3] / det, -m[1] / det, -m[2] / det, m[0] / det, (m[2] * m[5] - m[3] * m[4]) / det, (m[1] * m[4] - m[0] * m[5]) / det];
}
const clamp01 = v => Math.max(0, Math.min(1, v));
const hex2 = v => Math.round(clamp01(v) * 255).toString(16).padStart(2, "0");
const rgbHex = (r, g, b) => "#" + hex2(r) + hex2(g) + hex2(b);
const fmt = v => { const r = Math.round(v * 1000) / 1000; return String(Object.is(r, -0) ? 0 : r); };

/* -------------------------------------------------------------- interpreter */
class Interp {
  constructor(bbox) {
    this.st = []; this.systemdict = new Dict(); this.userdict = new Dict();
    this.dstack = [this.systemdict, this.userdict];
    this.gs = this.newGs(); this.gstack = [];
    this.elements = []; this.clips = []; this.clipId = 0;
    this.warnings = new Set(); this.steps = 0; this.depth = 0; this.t0 = Date.now();
    this.bbox = bbox;
    this.minX = Infinity; this.minY = Infinity; this.maxX = -Infinity; this.maxY = -Infinity;
    this.install();
  }
  newGs() {
    return { ctm: IDENT.slice(), rgb: [0, 0, 0], color: "#000000", cs: "DeviceGray", lw: 1, cap: 0, join: 0, miter: 10, dash: [], phase: 0,
             path: [], cp: null, start: null, clip: [] };
  }
  cloneGs(g) { return { ...g, ctm: g.ctm.slice(), rgb: g.rgb.slice(), dash: g.dash.slice(), path: g.path.slice(), clip: g.clip.slice(),
                        cp: g.cp && g.cp.slice(), start: g.start && g.start.slice() }; }
  warn(msg) { if (this.warnings.size < 40) this.warnings.add(msg); }

  // ---- stack
  pop() { if (!this.st.length) throw new PSError("stackunderflow"); return this.st.pop(); }
  popNum() { const v = this.pop(); if (typeof v !== "number") throw new PSError("typecheck"); return v; }
  popInt() { return Math.trunc(this.popNum()); }
  popProc() { const v = this.pop(); if (!(v instanceof Proc || Array.isArray(v) || v instanceof Op)) throw new PSError("typecheck"); return v; }
  popMatrix() { const m = this.pop(); if (!Array.isArray(m) || m.length !== 6 || m.some(x => typeof x !== "number")) throw new PSError("typecheck"); return m; }

  // ---- execution
  run(list) {
    if (++this.depth > MAX_DEPTH) { this.depth--; throw new PSError("limitcheck"); }
    this.tick();   // an empty procedure runs no steps, so `{ } loop` would otherwise never hit a limit
    try { for (let i = 0; i < list.length; i++) this.step(list[i]); } finally { this.depth--; }
  }
  tick() {
    if (++this.steps > MAX_STEPS) throw new PSError("too complex");
    if ((this.steps & 4095) === 0 && Date.now() - this.t0 > MAX_MS) throw new PSError("took too long");
  }
  step(o) {
    this.tick();
    if (o instanceof Op) this.callName(o.n); else this.st.push(o);
  }
  lookup(name) {
    for (let i = this.dstack.length - 1; i >= 0; i--) { const m = this.dstack[i].m; if (m.has(name)) return m.get(name); }
    return undefined;
  }
  callName(name) {
    const v = this.lookup(name);
    if (v === undefined) { this.warn("unknown operator: " + name); return; }
    this.exec(v);
  }
  exec(v) {
    if (typeof v === "function") v();
    else if (v instanceof Proc) this.run(v.a);
    else if (v instanceof Op) this.callName(v.n);
    else this.st.push(v);
  }
  loopBody(fn) { try { fn(); } catch (e) { if (e !== EXIT) throw e; } }

  // ---- paths (stored in device space)
  tp(x, y) { const m = this.gs.ctm; return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]; }
  itp(X, Y) { const m = minv(this.gs.ctm); return [m[0] * X + m[2] * Y + m[4], m[1] * X + m[3] * Y + m[5]]; }
  cpUser() { const g = this.gs; if (!g.cp) throw new PSError("nocurrentpoint"); return this.itp(g.cp[0], g.cp[1]); }
  moveTo(x, y) { const p = this.tp(x, y), g = this.gs; g.path.push(["M", p[0], p[1]]); g.cp = p; g.start = p; }
  lineTo(x, y) { const p = this.tp(x, y), g = this.gs; if (!g.cp) throw new PSError("nocurrentpoint"); g.path.push(["L", p[0], p[1]]); g.cp = p; }
  curveTo(x1, y1, x2, y2, x3, y3) {
    const g = this.gs; if (!g.cp) throw new PSError("nocurrentpoint");
    const a = this.tp(x1, y1), b = this.tp(x2, y2), c = this.tp(x3, y3);
    g.path.push(["C", a[0], a[1], b[0], b[1], c[0], c[1]]); g.cp = c;
  }
  closePath() { const g = this.gs; if (g.path.length && g.path[g.path.length - 1][0] !== "Z") { g.path.push(["Z"]); g.cp = g.start; } }
  arc(cx, cy, r, a1, a2, ccw) {
    a1 *= Math.PI / 180; a2 *= Math.PI / 180;
    if (ccw) { while (a2 < a1) a2 += 2 * Math.PI; } else { while (a2 > a1) a2 -= 2 * Math.PI; }
    const total = a2 - a1, n = Math.max(1, Math.ceil(Math.abs(total) / (Math.PI / 2) - 1e-9)), d = total / n, k = 4 / 3 * Math.tan(d / 4);
    const sx = cx + r * Math.cos(a1), sy = cy + r * Math.sin(a1);
    if (this.gs.cp) this.lineTo(sx, sy); else this.moveTo(sx, sy);
    let a = a1;
    for (let i = 0; i < n; i++, a += d) {
      const b = a + d, ca = Math.cos(a), sa = Math.sin(a), cb = Math.cos(b), sb = Math.sin(b);
      this.curveTo(cx + r * (ca - k * sa), cy + r * (sa + k * ca), cx + r * (cb + k * sb), cy + r * (sb - k * cb), cx + r * cb, cy + r * sb);
    }
  }
  arcTo(x1, y1, x2, y2, r) {   // tangent arc, as in the PostScript arct/arcto operators; returns the two tangent points
    const [x0, y0] = this.cpUser();
    const v0 = [x0 - x1, y0 - y1], v2 = [x2 - x1, y2 - y1], l0 = Math.hypot(...v0), l2 = Math.hypot(...v2);
    const cross = v0[0] * v2[1] - v0[1] * v2[0];
    if (!l0 || !l2 || !r || Math.abs(cross) < 1e-9 * l0 * l2) { this.lineTo(x1, y1); return [x1, y1, x1, y1]; }
    const u0 = [v0[0] / l0, v0[1] / l0], u2 = [v2[0] / l2, v2[1] / l2];
    const theta = Math.acos(Math.max(-1, Math.min(1, u0[0] * u2[0] + u0[1] * u2[1])));
    const t = r / Math.tan(theta / 2), T1 = [x1 + u0[0] * t, y1 + u0[1] * t], T2 = [x1 + u2[0] * t, y1 + u2[1] * t];
    let bx = u0[0] + u2[0], by = u0[1] + u2[1]; const bl = Math.hypot(bx, by); bx /= bl; by /= bl;
    const dist = r / Math.sin(theta / 2), C = [x1 + bx * dist, y1 + by * dist];
    const turn = (x1 - x0) * (y2 - y1) - (y1 - y0) * (x2 - x1);
    const deg = Math.PI / 180;
    this.lineTo(T1[0], T1[1]);
    this.arc(C[0], C[1], r, Math.atan2(T1[1] - C[1], T1[0] - C[0]) / deg, Math.atan2(T2[1] - C[1], T2[0] - C[0]) / deg, turn > 0);
    return [T1[0], T1[1], T2[0], T2[1]];
  }
  pathD() {
    return this.gs.path.map(s => s[0] === "Z" ? "Z" : s[0] + s.slice(1).map(fmt).join(" ")).join(" ").replace(/([MLC])(?=-?\d)/g, "$1 ");
  }
  track(path, pad) {
    for (const s of path) for (let i = 1; i < s.length; i += 2) {
      this.minX = Math.min(this.minX, s[i] - pad); this.maxX = Math.max(this.maxX, s[i] + pad);
      this.minY = Math.min(this.minY, s[i + 1] - pad); this.maxY = Math.max(this.maxY, s[i + 1] + pad);
    }
  }
  scaleFactor() { const m = this.gs.ctm; return Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2])); }
  paint(kind, rule) {
    const g = this.gs;
    if (!g.path.length) return;
    const d = this.pathD();
    if (kind === "fill") {
      this.track(g.path, 0);
      this.elements.push({ chain: g.clip, svg: `<path d="${d}" fill="${g.color}"${rule === "evenodd" ? ' fill-rule="evenodd"' : ""}/>` });
    } else {
      const k = this.scaleFactor(), w = g.lw * k;
      this.track(g.path, w / 2);
      let a = `<path d="${d}" fill="none" stroke="${g.color}" stroke-width="${fmt(Math.max(w, 0))}"`;
      if (g.cap) a += ` stroke-linecap="${g.cap === 1 ? "round" : "square"}"`;
      if (g.join) a += ` stroke-linejoin="${g.join === 1 ? "round" : "bevel"}"`; else if (g.miter !== 10) a += ` stroke-miterlimit="${fmt(g.miter)}"`;
      if (g.dash.length && g.dash.some(v => v > 0)) a += ` stroke-dasharray="${g.dash.map(v => fmt(v * k)).join(" ")}" stroke-dashoffset="${fmt(g.phase * k)}"`;
      this.elements.push({ chain: g.clip, svg: a + "/>" });
    }
    this.newPath();
  }
  newPath() { this.gs.path = []; this.gs.cp = null; this.gs.start = null; }
  clip(rule) {
    const g = this.gs;
    if (!g.path.length) return;
    const id = ++this.clipId;
    this.clips.push(`<clipPath id="c${id}"><path d="${this.pathD()}"${rule === "evenodd" ? ' clip-rule="evenodd"' : ""}/></clipPath>`);
    g.clip = g.clip.concat(id);
  }
  rectPath(x, y, w, h) { this.newPath(); this.moveTo(x, y); this.lineTo(x + w, y); this.lineTo(x + w, y + h); this.lineTo(x, y + h); this.closePath(); }

  // ---- colours
  setRgb(r, g, b) { const s = this.gs; s.rgb = [clamp01(r), clamp01(g), clamp01(b)]; s.color = rgbHex(r, g, b); }
  setCmyk(c, m, y, k) { this.setRgb((1 - clamp01(c)) * (1 - clamp01(k)), (1 - clamp01(m)) * (1 - clamp01(k)), (1 - clamp01(y)) * (1 - clamp01(k))); }
  setHsb(h, s, v) {
    h = clamp01(h) * 6; s = clamp01(s); v = clamp01(v);
    const i = Math.floor(h) % 6, f = h - Math.floor(h), p = v * (1 - s), q = v * (1 - s * f), t = v * (1 - s * (1 - f));
    this.setRgb(...[[v, t, p], [q, v, p], [p, v, t], [p, q, v], [t, p, v], [v, p, q]][i]);
  }
  csComponents(cs) {
    const n = cs instanceof Name ? cs.n : Array.isArray(cs) && cs[0] instanceof Name ? cs[0].n : "";
    if (/Gray|Indexed|Separation|Pattern/.test(n)) return 1;
    if (/CMYK/.test(n)) return 4;
    return 3;
  }

  // ---- operator table
  install() {
    const D = this.systemdict.m, S = this, st = this.st;
    const def = (names, fn) => { for (const n of names.split(" ")) D.set(n, fn); };
    const num2 = fn => () => { const b = S.popNum(), a = S.popNum(); st.push(fn(a, b)); };
    const num1 = fn => () => st.push(fn(S.popNum()));
    const same = (a, b) => (typeof a === "number" || typeof a === "boolean") ? a === b
      : (a instanceof Name || a instanceof Str) && (b instanceof Name || b instanceof Str) ? (a.n ?? a.s) === (b.n ?? b.s) : a === b;
    const cmp = fn => () => { const b = S.pop(), a = S.pop(); st.push(typeof a === "number" ? fn(a, b) : fn((a.s ?? a.n), (b.s ?? b.n))); };
    const keyOf = k => k instanceof Name ? k.n : k instanceof Str ? k.s : String(k);
    const lit = v => v;

    // stack
    def("pop", () => S.pop());
    def("exch", () => { const b = S.pop(), a = S.pop(); st.push(b, a); });
    def("dup", () => { const a = S.pop(); st.push(a, a); });
    def("clear", () => { st.length = 0; });
    def("count", () => st.push(st.length));
    def("index", () => { const n = S.popInt(); if (n < 0 || n >= st.length) throw new PSError("rangecheck"); st.push(st[st.length - 1 - n]); });
    def("copy", () => {
      const top = S.pop();
      if (typeof top === "number") { const n = Math.trunc(top); if (n < 0 || n > st.length) throw new PSError("rangecheck"); st.push(...st.slice(st.length - n)); }
      else { const src = S.pop(); if (Array.isArray(top) && Array.isArray(src)) { for (let i = 0; i < src.length; i++) top[i] = src[i]; st.push(top); } else throw new PSError("typecheck"); }
    });
    def("roll", () => {
      const j = S.popInt(), n = S.popInt();
      if (n < 0 || n > st.length) throw new PSError("rangecheck");
      if (n < 2) return;
      const a = st.splice(st.length - n, n), k = ((j % n) + n) % n;
      st.push(...a.slice(n - k), ...a.slice(0, n - k));
    });
    def("mark", () => st.push(MARK)); def("[", () => st.push(MARK)); def("<<", () => st.push(MARK));
    def("counttomark", () => { const i = st.lastIndexOf(MARK); if (i < 0) throw new PSError("unmatchedmark"); st.push(st.length - 1 - i); });
    def("cleartomark", () => { const i = st.lastIndexOf(MARK); if (i < 0) throw new PSError("unmatchedmark"); st.length = i; });
    def("]", () => { const i = st.lastIndexOf(MARK); if (i < 0) throw new PSError("unmatchedmark"); const a = st.splice(i); a.shift(); st.push(a); });
    def(">>", () => {
      const i = st.lastIndexOf(MARK); if (i < 0) throw new PSError("unmatchedmark");
      const a = st.splice(i); a.shift(); const d = new Dict();
      for (let k = 0; k + 1 < a.length; k += 2) d.m.set(keyOf(a[k]), a[k + 1]);
      st.push(d);
    });

    // arithmetic, logic
    def("add", num2((a, b) => a + b)); def("sub", num2((a, b) => a - b)); def("mul", num2((a, b) => a * b));
    def("div", num2((a, b) => { if (!b) throw new PSError("undefinedresult"); return a / b; }));
    def("idiv", num2((a, b) => { if (!b) throw new PSError("undefinedresult"); return Math.trunc(a / b); }));
    def("mod", num2((a, b) => { if (!b) throw new PSError("undefinedresult"); return a % b; }));
    def("max", num2(Math.max)); def("min", num2(Math.min));
    def("exp", num2(Math.pow)); def("atan", num2((a, b) => { const d = Math.atan2(a, b) * 180 / Math.PI; return d < 0 ? d + 360 : d; }));
    def("neg", num1(a => -a)); def("abs", num1(Math.abs)); def("ceiling", num1(Math.ceil)); def("floor", num1(Math.floor));
    def("round", num1(a => Math.floor(a + 0.5))); def("truncate", num1(Math.trunc)); def("sqrt", num1(a => { if (a < 0) throw new PSError("rangecheck"); return Math.sqrt(a); }));
    def("sin", num1(a => Math.sin(a * Math.PI / 180))); def("cos", num1(a => Math.cos(a * Math.PI / 180)));
    def("ln", num1(Math.log)); def("log", num1(Math.log10));
    def("cvi", () => { const v = S.pop(); st.push(typeof v === "number" ? Math.trunc(v) : Math.trunc(parseFloat(v.s ?? v.n) || 0)); });
    def("cvr", () => { const v = S.pop(); st.push(typeof v === "number" ? v : parseFloat(v.s ?? v.n) || 0); });
    def("rand", () => st.push(Math.floor(Math.random() * 2147483647))); def("srand", () => S.pop()); def("rrand", () => st.push(0));
    def("bitshift", () => { const s = S.popInt(), v = S.popInt(); st.push(s >= 0 ? v << s : v >>> -s); });
    def("and", () => { const b = S.pop(), a = S.pop(); st.push(typeof a === "boolean" ? a && b : a & b); });
    def("or", () => { const b = S.pop(), a = S.pop(); st.push(typeof a === "boolean" ? a || b : a | b); });
    def("xor", () => { const b = S.pop(), a = S.pop(); st.push(typeof a === "boolean" ? a !== b : a ^ b); });
    def("not", () => { const a = S.pop(); st.push(typeof a === "boolean" ? !a : ~a); });
    def("true", () => st.push(true)); def("false", () => st.push(false)); def("null", () => st.push(NULL));
    def("eq", () => { const b = S.pop(), a = S.pop(); st.push(same(a, b)); });
    def("ne", () => { const b = S.pop(), a = S.pop(); st.push(!same(a, b)); });
    def("gt", cmp((a, b) => a > b)); def("ge", cmp((a, b) => a >= b)); def("lt", cmp((a, b) => a < b)); def("le", cmp((a, b) => a <= b));

    // control
    def("if", () => { const p = S.popProc(), c = S.pop(); if (c === true) S.exec(p); });
    def("ifelse", () => { const pf = S.popProc(), pt = S.popProc(), c = S.pop(); S.exec(c === true ? pt : pf); });
    def("repeat", () => { const p = S.popProc(), n = S.popInt(); S.loopBody(() => { for (let i = 0; i < n; i++) S.exec(p); }); });
    def("loop", () => { const p = S.popProc(); S.loopBody(() => { for (;;) S.exec(p); }); });
    def("for", () => {
      const p = S.popProc(), lim = S.popNum(), inc = S.popNum(), ini = S.popNum();
      if (!inc) throw new PSError("rangecheck");
      S.loopBody(() => { for (let v = ini; inc > 0 ? v <= lim : v >= lim; v += inc) { st.push(v); S.exec(p); } });
    });
    def("forall", () => {
      const p = S.popProc(), o = S.pop();
      S.loopBody(() => {
        if (Array.isArray(o)) for (const e of o.slice()) { st.push(e); S.exec(p); }
        else if (o instanceof Str) for (const ch of o.s) { st.push(ch.charCodeAt(0)); S.exec(p); }
        else if (o instanceof Dict) for (const [k, v] of Array.from(o.m)) { st.push(new Name(k), v); S.exec(p); }
        else if (o instanceof Proc) for (const e of o.a.slice()) { st.push(e); S.exec(p); }
        else throw new PSError("typecheck");
      });
    });
    def("exit", () => { throw EXIT; }); def("stop", () => { throw STOP; }); def("quit", () => { throw QUIT; });
    def("exec", () => S.exec(S.pop()));
    def("stopped", () => { const p = S.pop(); try { S.exec(p); st.push(false); } catch (e) { if (e !== STOP && !(e instanceof PSError)) throw e; st.push(true); } });
    def("bind noaccess readonly executeonly packedarray", lit); def("currentfile", () => st.push(new Name("%stdin")));
    def("rcheck wcheck", () => { S.pop(); st.push(true); });
    def("xcheck", () => { const v = S.pop(); st.push(v instanceof Proc || v instanceof Op); });

    // dictionaries
    def("dict", () => { S.pop(); st.push(new Dict()); });
    def("begin", () => { const d = S.pop(); if (!(d instanceof Dict)) throw new PSError("typecheck"); S.dstack.push(d); });
    def("end", () => { if (S.dstack.length > 2) S.dstack.pop(); });
    def("def", () => { const v = S.pop(), k = S.pop(); S.dstack[S.dstack.length - 1].m.set(keyOf(k), v); });
    def("store", () => {
      const v = S.pop(), k = keyOf(S.pop());
      for (let i = S.dstack.length - 1; i >= 0; i--) if (S.dstack[i].m.has(k)) { S.dstack[i].m.set(k, v); return; }
      S.dstack[S.dstack.length - 1].m.set(k, v);
    });
    def("load", () => { const k = keyOf(S.pop()), v = S.lookup(k); if (v === undefined) throw new PSError("undefined"); st.push(v); });
    def("known", () => { const k = keyOf(S.pop()), d = S.pop(); st.push(d instanceof Dict && d.m.has(k)); });
    def("where", () => {
      const k = keyOf(S.pop());
      for (let i = S.dstack.length - 1; i >= 0; i--) if (S.dstack[i].m.has(k)) { st.push(S.dstack[i], true); return; }
      st.push(false);
    });
    def("undef", () => { const k = keyOf(S.pop()), d = S.pop(); if (d instanceof Dict) d.m.delete(k); });
    def("currentdict", () => st.push(S.dstack[S.dstack.length - 1]));
    def("systemdict", () => st.push(S.systemdict)); def("userdict globaldict", () => st.push(S.userdict));
    def("statusdict errordict $error FontDirectory GlobalFontDirectory", () => st.push(new Dict()));
    def("countdictstack", () => st.push(S.dstack.length)); def("cleardictstack", () => { S.dstack.length = 2; });
    def("maxlength", () => { S.pop(); st.push(1000); });
    def("languagelevel", () => st.push(2)); def("version", () => st.push(new Str("3010"))); def("product", () => st.push(new Str("Malen")));
    def("revision serialnumber realtime usertime", () => st.push(0)); def("vmstatus", () => st.push(0, 1e6, 1e6));
    def("currentglobal", () => st.push(false)); def("setglobal setpacking", () => S.pop()); def("currentpacking", () => st.push(false));
    def("setpagedevice", () => S.pop()); def("currentpagedevice", () => st.push(new Dict()));

    // arrays, strings
    def("array", () => { const n = S.popInt(); if (n < 0 || n > 1e6) throw new PSError("rangecheck"); st.push(new Array(n).fill(NULL)); });
    def("string", () => { const n = S.popInt(); if (n < 0 || n > 1e6) throw new PSError("rangecheck"); st.push(new Str("\0".repeat(n))); });
    def("length", () => { const o = S.pop(); st.push(Array.isArray(o) ? o.length : o instanceof Str ? o.s.length : o instanceof Dict ? o.m.size : o instanceof Name ? o.n.length : o instanceof Proc ? o.a.length : 0); });
    def("get", () => {
      const k = S.pop(), o = S.pop();
      if (Array.isArray(o)) { if (!(k >= 0 && k < o.length)) throw new PSError("rangecheck"); st.push(o[k]); }
      else if (o instanceof Proc) { if (!(k >= 0 && k < o.a.length)) throw new PSError("rangecheck"); st.push(o.a[k]); }
      else if (o instanceof Str) { if (!(k >= 0 && k < o.s.length)) throw new PSError("rangecheck"); st.push(o.s.charCodeAt(k)); }
      else if (o instanceof Dict) { const v = o.m.get(keyOf(k)); if (v === undefined) throw new PSError("undefined"); st.push(v); }
      else throw new PSError("typecheck");
    });
    def("put", () => {
      const v = S.pop(), k = S.pop(), o = S.pop();
      if (Array.isArray(o)) { if (!(k >= 0 && k < o.length)) throw new PSError("rangecheck"); o[k] = v; }
      else if (o instanceof Dict) o.m.set(keyOf(k), v);
      else if (o instanceof Str) { o.s = o.s.slice(0, k) + String.fromCharCode(v) + o.s.slice(k + 1); }
      else throw new PSError("typecheck");
    });
    def("getinterval", () => {
      const n = S.popInt(), i = S.popInt(), o = S.pop();
      if (Array.isArray(o)) st.push(o.slice(i, i + n)); else if (o instanceof Str) st.push(new Str(o.s.substr(i, n))); else throw new PSError("typecheck");
    });
    def("putinterval", () => {
      const src = S.pop(), i = S.popInt(), o = S.pop();
      if (Array.isArray(o) && Array.isArray(src)) src.forEach((v, k) => { o[i + k] = v; });
      else if (o instanceof Str && src instanceof Str) o.s = o.s.slice(0, i) + src.s + o.s.slice(i + src.s.length);
    });
    def("aload", () => { const a = S.pop(); if (!Array.isArray(a)) throw new PSError("typecheck"); st.push(...a, a); });
    def("astore", () => { const a = S.pop(); if (!Array.isArray(a)) throw new PSError("typecheck"); if (a.length > st.length) throw new PSError("stackunderflow"); a.splice(0, a.length, ...st.splice(st.length - a.length)); st.push(a); });
    def("cvs", () => { const o = S.pop(); S.pop(); st.push(new Str(o instanceof Str ? o.s : o instanceof Name ? o.n : String(o))); });
    def("cvn", () => { const o = S.pop(); st.push(new Name(o instanceof Str ? o.s : String(o.n))); });
    def("cvx", () => { const o = S.pop(); st.push(o instanceof Name ? new Op(o.n) : Array.isArray(o) ? new Proc(o) : o); });
    def("cvlit", () => { const o = S.pop(); st.push(o instanceof Op ? new Name(o.n) : o instanceof Proc ? o.a : o); });
    def("type", () => {
      const o = S.pop();
      st.push(new Name(typeof o === "number" ? (Number.isInteger(o) ? "integertype" : "realtype") : typeof o === "boolean" ? "booleantype" : o instanceof Name || o instanceof Op ? "nametype"
        : o instanceof Str ? "stringtype" : Array.isArray(o) || o instanceof Proc ? "arraytype" : o instanceof Dict ? "dicttype" : o === MARK ? "marktype" : o === NULL ? "nulltype" : "operatortype"));
    });
    def("print = ==", () => S.pop()); def("pstack stack flush prompt", () => {});

    // graphics state
    def("gsave", () => { S.gstack.push(S.cloneGs(S.gs)); });
    def("grestore", () => { if (S.gstack.length) S.gs = S.gstack.pop(); });
    def("grestoreall", () => { while (S.gstack.length) S.gs = S.gstack.pop(); });
    def("save", () => st.push(new Save(S.cloneGs(S.gs), S.gstack.length)));
    def("restore", () => { const s = S.pop(); if (s instanceof Save) { S.gs = s.gs; S.gstack.length = Math.min(S.gstack.length, s.depth); } });
    def("initgraphics", () => { const g = S.gs; g.ctm = IDENT.slice(); g.lw = 1; g.cap = 0; g.join = 0; g.miter = 10; g.dash = []; g.clip = []; S.setRgb(0, 0, 0); S.newPath(); });
    def("setlinewidth", () => { S.gs.lw = Math.abs(S.popNum()); }); def("currentlinewidth", () => st.push(S.gs.lw));
    def("setlinecap", () => { S.gs.cap = S.popInt(); }); def("setlinejoin", () => { S.gs.join = S.popInt(); }); def("setmiterlimit", () => { S.gs.miter = Math.max(1, S.popNum()); });
    def("setdash", () => { const ph = S.popNum(), a = S.pop(); S.gs.dash = (Array.isArray(a) ? a : []).filter(v => typeof v === "number").map(Math.abs); S.gs.phase = ph; });
    def("setflat setstrokeadjust setoverprint settransfer setblackgeneration setundercolorremoval sethalftone setsmoothness setcachelimit setaccuratecurves", () => S.pop());
    def("currentflat", () => st.push(1)); def("currentoverprint currentstrokeadjust", () => st.push(false));
    def("setscreen", () => { S.pop(); S.pop(); S.pop(); }); def("setcolortransfer", () => { for (let i = 0; i < 4; i++) S.pop(); });
    def("setcachedevice", () => { for (let i = 0; i < 6; i++) S.pop(); }); def("setcharwidth", () => { S.pop(); S.pop(); });
    def("setgray", () => { const g = S.popNum(); S.setRgb(g, g, g); S.gs.cs = "DeviceGray"; });
    def("setrgbcolor", () => { const b = S.popNum(), g = S.popNum(), r = S.popNum(); S.setRgb(r, g, b); S.gs.cs = "DeviceRGB"; });
    def("setcmykcolor", () => { const k = S.popNum(), y = S.popNum(), m = S.popNum(), c = S.popNum(); S.setCmyk(c, m, y, k); S.gs.cs = "DeviceCMYK"; });
    def("sethsbcolor", () => { const v = S.popNum(), s = S.popNum(), h = S.popNum(); S.setHsb(h, s, v); S.gs.cs = "DeviceRGB"; });
    def("currentgray", () => { const [r, g, b] = S.gs.rgb; st.push(0.3 * r + 0.59 * g + 0.11 * b); });
    def("currentrgbcolor", () => st.push(...S.gs.rgb));
    def("setcolorspace", () => { const cs = S.pop(); S.gs.csArg = cs; S.gs.cs = cs instanceof Name ? cs.n : Array.isArray(cs) && cs[0] instanceof Name ? cs[0].n : "DeviceRGB"; });
    def("setcolor", () => {
      const n = S.csComponents(S.gs.csArg || new Name(S.gs.cs)), v = [];
      for (let i = 0; i < n; i++) v.unshift(typeof st[st.length - 1] === "number" ? S.pop() : 0);
      if (n === 4) S.setCmyk(...v); else if (n === 3) S.setRgb(...v);
      else if (/Separation/.test(S.gs.cs)) S.setRgb(1 - v[0], 1 - v[0], 1 - v[0]); else S.setRgb(v[0], v[0], v[0]);
    });
    def("makepattern", () => { S.pop(); }); def("setpattern", () => { S.pop(); S.setRgb(0.5, 0.5, 0.5); }); def("shfill", () => S.pop());

    // matrices
    def("matrix", () => st.push(IDENT.slice())); def("identmatrix", () => { const m = S.popMatrix(); m.splice(0, 6, ...IDENT); st.push(m); });
    def("initmatrix", () => { S.gs.ctm = IDENT.slice(); });
    def("currentmatrix", () => { const m = S.popMatrix(); m.splice(0, 6, ...S.gs.ctm); st.push(m); });
    def("defaultmatrix", () => { const m = S.popMatrix(); m.splice(0, 6, ...IDENT); st.push(m); });
    def("setmatrix", () => { S.gs.ctm = S.popMatrix().slice(); });
    def("concat", () => { S.gs.ctm = mmul(S.popMatrix(), S.gs.ctm); });
    def("concatmatrix", () => { const c = S.popMatrix(), b = S.popMatrix(), a = S.popMatrix(); c.splice(0, 6, ...mmul(a, b)); st.push(c); });
    def("invertmatrix", () => { const b = S.popMatrix(), a = S.popMatrix(); b.splice(0, 6, ...minv(a)); st.push(b); });
    const withMatrix = (fn) => () => { const m = Array.isArray(st[st.length - 1]) && st[st.length - 1].length === 6 ? S.pop() : null; fn(m); };
    def("translate", withMatrix(m => { const ty = S.popNum(), tx = S.popNum(), t = [1, 0, 0, 1, tx, ty]; if (m) { m.splice(0, 6, ...t); st.push(m); } else S.gs.ctm = mmul(t, S.gs.ctm); }));
    def("scale", withMatrix(m => { const sy = S.popNum(), sx = S.popNum(), t = [sx, 0, 0, sy, 0, 0]; if (m) { m.splice(0, 6, ...t); st.push(m); } else S.gs.ctm = mmul(t, S.gs.ctm); }));
    def("rotate", withMatrix(m => { const a = S.popNum() * Math.PI / 180, c = Math.cos(a), s = Math.sin(a), t = [c, s, -s, c, 0, 0]; if (m) { m.splice(0, 6, ...t); st.push(m); } else S.gs.ctm = mmul(t, S.gs.ctm); }));
    def("transform", withMatrix(m => { const y = S.popNum(), x = S.popNum(), M = m || S.gs.ctm; st.push(M[0] * x + M[2] * y + M[4], M[1] * x + M[3] * y + M[5]); }));
    def("dtransform", withMatrix(m => { const y = S.popNum(), x = S.popNum(), M = m || S.gs.ctm; st.push(M[0] * x + M[2] * y, M[1] * x + M[3] * y); }));
    def("itransform", withMatrix(m => { const y = S.popNum(), x = S.popNum(), M = minv(m || S.gs.ctm); st.push(M[0] * x + M[2] * y + M[4], M[1] * x + M[3] * y + M[5]); }));
    def("idtransform", withMatrix(m => { const y = S.popNum(), x = S.popNum(), M = minv(m || S.gs.ctm); st.push(M[0] * x + M[2] * y, M[1] * x + M[3] * y); }));

    // path construction and painting
    def("newpath", () => S.newPath());
    def("moveto", () => { const y = S.popNum(), x = S.popNum(); S.moveTo(x, y); });
    def("rmoveto", () => { const dy = S.popNum(), dx = S.popNum(), [x, y] = S.cpUser(); S.moveTo(x + dx, y + dy); });
    def("lineto", () => { const y = S.popNum(), x = S.popNum(); S.lineTo(x, y); });
    def("rlineto", () => { const dy = S.popNum(), dx = S.popNum(), [x, y] = S.cpUser(); S.lineTo(x + dx, y + dy); });
    def("curveto", () => { const y3 = S.popNum(), x3 = S.popNum(), y2 = S.popNum(), x2 = S.popNum(), y1 = S.popNum(), x1 = S.popNum(); S.curveTo(x1, y1, x2, y2, x3, y3); });
    def("rcurveto", () => {
      const y3 = S.popNum(), x3 = S.popNum(), y2 = S.popNum(), x2 = S.popNum(), y1 = S.popNum(), x1 = S.popNum(), [x, y] = S.cpUser();
      S.curveTo(x + x1, y + y1, x + x2, y + y2, x + x3, y + y3);
    });
    def("closepath", () => S.closePath());
    def("arc", () => { const a2 = S.popNum(), a1 = S.popNum(), r = S.popNum(), y = S.popNum(), x = S.popNum(); S.arc(x, y, r, a1, a2, true); });
    def("arcn", () => { const a2 = S.popNum(), a1 = S.popNum(), r = S.popNum(), y = S.popNum(), x = S.popNum(); S.arc(x, y, r, a1, a2, false); });
    def("arct", () => { const r = S.popNum(), y2 = S.popNum(), x2 = S.popNum(), y1 = S.popNum(), x1 = S.popNum(); S.arcTo(x1, y1, x2, y2, r); });
    def("arcto", () => { const r = S.popNum(), y2 = S.popNum(), x2 = S.popNum(), y1 = S.popNum(), x1 = S.popNum(); st.push(...S.arcTo(x1, y1, x2, y2, r)); });
    def("currentpoint", () => { const [x, y] = S.cpUser(); st.push(x, y); });
    def("fill", () => S.paint("fill", "nonzero")); def("eofill", () => S.paint("fill", "evenodd")); def("stroke", () => S.paint("stroke"));
    def("clip", () => S.clip("nonzero")); def("eoclip", () => S.clip("evenodd")); def("initclip", () => { S.gs.clip = []; });
    def("clippath", () => { const b = S.bbox || [0, 0, 612, 792]; S.newPath(); const m = S.gs.ctm, inv = minv(m); const u = (X, Y) => [inv[0] * X + inv[2] * Y + inv[4], inv[1] * X + inv[3] * Y + inv[5]];
      const p = [u(b[0], b[1]), u(b[2], b[1]), u(b[2], b[3]), u(b[0], b[3])]; S.moveTo(...p[0]); S.lineTo(...p[1]); S.lineTo(...p[2]); S.lineTo(...p[3]); S.closePath(); });
    def("pathbbox", () => {
      const g = S.gs; if (!g.path.length) throw new PSError("nocurrentpoint");
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const s of g.path) for (let i = 1; i < s.length; i += 2) { const [x, y] = S.itp(s[i], s[i + 1]); x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
      st.push(x0, y0, x1, y1);
    });
    def("flattenpath reversepath strokepath initmatrix_ pathforall", () => {});
    const rects = fn => () => {
      let r = S.pop(), x, y, w, h;
      if (typeof r === "number") { h = r; w = S.popNum(); y = S.popNum(); x = S.popNum(); } else if (Array.isArray(r)) [x, y, w, h] = r; else throw new PSError("typecheck");
      fn(x, y, w, h);
    };
    def("rectfill", rects((x, y, w, h) => { S.rectPath(x, y, w, h); S.paint("fill", "nonzero"); }));
    def("rectstroke", rects((x, y, w, h) => { S.rectPath(x, y, w, h); S.paint("stroke"); }));
    def("rectclip", rects((x, y, w, h) => { S.rectPath(x, y, w, h); S.clip("nonzero"); S.newPath(); }));
    def("showpage copypage erasepage", () => {});

    // text and images are skipped: pop the operands so the stack stays balanced
    const popN = n => () => { for (let i = 0; i < n; i++) S.pop(); };
    def("show cshow kshow xshow yshow xyshow", popN(1)); def("ashow", popN(3)); def("widthshow", popN(4)); def("awidthshow", popN(6)); def("charpath", popN(2));
    def("stringwidth", () => { S.pop(); st.push(0, 0); });
    def("findfont", () => { S.pop(); st.push(new Dict()); }); def("scalefont", () => { S.pop(); }); def("makefont", () => { S.pop(); });
    def("setfont", popN(1)); def("selectfont", popN(2)); def("currentfont", () => st.push(new Dict())); def("definefont", () => { const f = S.pop(); S.pop(); st.push(f); });
    def("StandardEncoding ISOLatin1Encoding", () => st.push(new Array(256).fill(new Name(".notdef"))));
    def("image imagemask", () => { if (S.st[S.st.length - 1] instanceof Dict) S.pop(); else for (let i = 0; i < 5; i++) S.pop(); S.warn("images are skipped"); });
    def("colorimage", () => { for (let i = 0; i < 7; i++) S.pop(); S.warn("images are skipped"); });
    def("readhexstring readstring readline", () => { S.pop(); S.pop(); st.push(new Str(""), false); }); def("closefile read", () => { S.pop(); });
  }
}

/* ------------------------------------------------------------- SVG builder */
function buildSvg(ip, bbox) {
  let [x0, y0, x1, y1] = bbox;
  const w = x1 - x0, h = y1 - y0;
  let body = "", open = [];
  for (const el of ip.elements) {
    // Close/open <g clip-path> wrappers so that consecutive elements with the same clip share one group.
    let common = 0;
    while (common < open.length && common < el.chain.length && open[common] === el.chain[common]) common++;
    while (open.length > common) { open.pop(); body += "</g>"; }
    for (let i = common; i < el.chain.length; i++) { open.push(el.chain[i]); body += `<g clip-path="url(#c${el.chain[i]})">`; }
    body += el.svg;
  }
  while (open.length) { open.pop(); body += "</g>"; }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${fmt(x0)} ${fmt(y0)} ${fmt(w)} ${fmt(h)}" width="${fmt(w)}" height="${fmt(h)}">`
    + `<g transform="matrix(1 0 0 -1 0 ${fmt(y0 + y1)})"><defs>${ip.clips.join("")}</defs>${body}</g></svg>`;
}

function dscBoundingBox(text) {
  const head = text.slice(0, 200000);
  const pick = re => { const m = re.exec(head); return m ? m.slice(1, 5).map(parseFloat) : null; };
  const num = "(-?\\d+\\.?\\d*(?:[eE][+-]?\\d+)?)", ws = "[ \\t]+";
  const re = k => new RegExp(`^%%${k}:[ \\t]*${num}${ws}${num}${ws}${num}${ws}${num}`, "m");
  const b = pick(re("HiResBoundingBox")) || pick(re("BoundingBox"));
  return b && b.every(Number.isFinite) && b[2] > b[0] && b[3] > b[1] ? b : null;
}

function epsToSvg(text) {
  const dsc = dscBoundingBox(text);
  const ip = new Interp(dsc);
  const program = parse(text);
  let fatal = null;
  for (const o of program) {
    try { ip.step(o); }
    catch (e) {
      if (e === QUIT) break;
      if (e === EXIT || e === STOP) continue;
      if (e instanceof PSError) {
        ip.warn(e.message);
        if (e.message === "too complex" || e.message === "took too long") { fatal = e.message; break; }
        continue;
      }
      throw e;
    }
  }
  if (!ip.elements.length) {
    const err = new Error(fatal ? "The file is too complex to convert" : "No drawing found in the file (text and images are not supported)");
    // Machine-readable reason for the UI: slow/huge program, compressed (PDF-style) streams, or simply nothing drawable.
    err.code = fatal ? "eSlow" : /FlateDecode|LZWDecode|DCTDecode|ASCII85Decode/.test(text.slice(0, 400000)) ? "eCompressed" : "eEmpty";
    throw err;
  }
  let bbox = dsc;
  if (!bbox) {
    const pad = Math.max(ip.maxX - ip.minX, ip.maxY - ip.minY) * 0.02 || 1;
    bbox = [ip.minX - pad, ip.minY - pad, ip.maxX + pad, ip.maxY + pad];
  }
  return { svg: buildSvg(ip, bbox), warnings: [...ip.warnings], bbox };
}

/* ------------------------------------------------------------ file sniffing */
function latin1(bytes, from = 0, to = bytes.length) {
  let s = "";
  for (let i = from; i < to; i += 8192) s += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(to, i + 8192)));
  return s;
}
// DOS EPS Binary files wrap the PostScript in a 30-byte header (magic C5 D0 D3 C6, then PS offset and length, little endian).
function extractEps(bytes) {
  if (bytes.length > 30 && bytes[0] === 0xc5 && bytes[1] === 0xd0 && bytes[2] === 0xd3 && bytes[3] === 0xc6) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), off = dv.getUint32(4, true), len = dv.getUint32(8, true);
    if (off >= 30 && off < bytes.length) return latin1(bytes, off, Math.min(bytes.length, off + len));
  }
  return latin1(bytes);
}
function sniff(bytes) {
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 3 || bytes[2] === 5) && (bytes[3] === 4 || bytes[3] === 6)) return "zip";
  if (bytes.length > 4 && bytes[0] === 0xc5 && bytes[1] === 0xd0 && bytes[2] === 0xd3 && bytes[3] === 0xc6) return "eps";
  const head = latin1(bytes, 0, Math.min(bytes.length, 4096));
  if (/^\s*%!/.test(head)) return "eps";
  if (/<svg[\s>]/i.test(head) || (/^\s*<\?xml/.test(head) && /<svg[\s>]/i.test(latin1(bytes, 0, Math.min(bytes.length, 65536))))) return "svg";
  return null;
}

/* ----------------------------------------------------------------- ZIP files */
// Just enough ZIP to browse an archive and pull single entries out of it: central directory + stored/deflate entries.
// ZIP64 and encryption are not supported (entries are flagged so the UI can grey them out). Inflating uses the browser's
// DecompressionStream("deflate-raw"), so no library is bundled. Names are only displayed, never used as paths.
function fail(code) { const e = new Error(code); e.code = code; throw e; }
function zipName(bytes, utf8) {
  if (utf8) return new TextDecoder().decode(bytes);
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return latin1(bytes); }
}
function readZip(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= 0 && i >= bytes.length - 22 - 65535; i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) fail("eZip");
  const total = dv.getUint16(eocd + 10, true), cdOff = dv.getUint32(eocd + 16, true);
  if (total === 0xffff || cdOff === 0xffffffff || total > 20000) fail("eZip");
  const entries = [];
  for (let i = 0, p = cdOff; i < total; i++) {
    if (p + 46 > bytes.length || dv.getUint32(p, true) !== 0x02014b50) fail("eZip");
    const flags = dv.getUint16(p + 8, true), n = dv.getUint16(p + 28, true), m = dv.getUint16(p + 30, true), k = dv.getUint16(p + 32, true);
    if (p + 46 + n > bytes.length) fail("eZip");
    const name = zipName(bytes.subarray(p + 46, p + 46 + n), !!(flags & 0x800));
    entries.push({
      name, dir: name.endsWith("/"), method: dv.getUint16(p + 10, true), encrypted: !!(flags & 1),
      csize: dv.getUint32(p + 20, true), size: dv.getUint32(p + 24, true), offset: dv.getUint32(p + 42, true),
    });
    p += 46 + n + m + k;
  }
  return entries;
}
async function inflateEntry(bytes, entry, maxBytes) {
  if (entry.encrypted || entry.csize === 0xffffffff || entry.size === 0xffffffff || entry.offset + 30 > bytes.length) fail("eZip");
  if (entry.size > maxBytes) fail("eSize");
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(entry.offset, true) !== 0x04034b50) fail("eZip");
  const start = entry.offset + 30 + dv.getUint16(entry.offset + 26, true) + dv.getUint16(entry.offset + 28, true);
  if (start + entry.csize > bytes.length) fail("eZip");
  const data = bytes.subarray(start, start + entry.csize);
  if (entry.method === 0) return data.slice();
  if (entry.method !== 8) fail("eZip");
  if (typeof DecompressionStream === "undefined") fail("eZipSupport");
  // The declared size can lie (zip bombs), so enforce the limit on what actually comes out of the stream.
  const reader = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
  const chunks = [];
  let got = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      got += value.length;
      if (got > maxBytes) { await reader.cancel(); fail("eSize"); }
      chunks.push(value);
    }
  } catch (e) { if (e && e.code) throw e; fail("eZip"); }
  const out = new Uint8Array(got);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}

root.MalenImport = { epsToSvg, extractEps, sniff, readZip, inflateEntry };
})(typeof globalThis !== "undefined" ? globalThis : this);
