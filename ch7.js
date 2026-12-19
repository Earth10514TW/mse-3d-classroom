'use strict';
(function () {
  /* =====================================================================
     Shared helpers
     ===================================================================== */
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const REDUCED = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const D2R = Math.PI / 180, S2 = Math.SQRT2, S3 = Math.sqrt(3);
  const EPS = 1e-6;
  const HAS3D = typeof THREE !== 'undefined' && THREE.OrbitControls;
  const V3 = (x, y, z) => new THREE.Vector3(x, y, z);

  /* Language: every string lives next to its translation. tx() picks one at call time, DATA tables are rebuilt and
     HOOKS rewrite the generated text, so switching language never touches the 3D scenes or the state of any control. */
  const X = window.XI18N || { stored: () => 'en', save() {}, apply() {} };
  let LANG = X.stored();
  const tx = (en, zh) => (LANG === 'zh' ? zh : en);
  const DATA = [], HOOKS = [];
  const dataset = f => { DATA.push(f); f(); };
  const onLang = f => HOOKS.push(f);

  const COL = { corner: '#4F7FE0', face: '#1FA386', body: '#E7962A', plane: '#7A5CF0' };
  const T = {};
  function readTheme() {
    const cs = getComputedStyle(document.documentElement);
    for (const k of ['stage', 'edge3d', 'ghost3d', 'ink', 'muted', 'accent', 'line', 'hi', 'grid', 'surface', 'ok', 'bad', 'film', 'filmline'])
      T[k] = cs.getPropertyValue('--' + k).trim();
  }
  readTheme();

  const gcd = (a, b) => { a = Math.abs(a); b = Math.abs(b); while (b) [a, b] = [b, a % b]; return a; };
  const gcdN = arr => arr.reduce((g, x) => gcd(g, x), 0);
  const isInt = x => Math.abs(x - Math.round(x)) < EPS;
  const frac = x => { const f = x - Math.floor(x + EPS); return Math.abs(f) < EPS ? 0 : f; };
  const fmt = (x, d = 3) => (Math.abs(x) < 5e-10 ? 0 : x).toFixed(d);

  // Index formatting: negative numbers get an overbar, e.g. [1 -1 0] -> 1 1̄ 0
  function idxHTML(arr, br = '()') {
    return '<span class="idx">' + br[0] + arr.map(n => n < 0 ? `<span class="bar">${-n}</span>` : String(n)).join(arr.some(n => Math.abs(n) > 9) ? ' ' : '') + br[1] + '</span>';
  }
  const idxText = (arr, br = '()') => br[0] + arr.map(n => String(n)).join('') + br[1]; // "-" handled by sprite renderer
  const UNI = { '1/2': '½', '1/3': '⅓', '2/3': '⅔', '1/4': '¼', '3/4': '¾', '1/8': '⅛', '3/8': '⅜', '5/8': '⅝', '7/8': '⅞' };
  function fracStr(x) {
    if (!isFinite(x)) return '∞';
    if (isInt(x)) return String(Math.round(x)).replace('-', '−');
    const s = x < 0 ? '−' : ''; x = Math.abs(x);
    for (let den = 2; den <= 12; den++) {
      const num = x * den;
      if (isInt(num)) { const n = Math.round(num), g = gcd(n, den); const k = `${n / g}/${den / g}`; return s + (UNI[k] || k); }
    }
    return s + x.toFixed(3);
  }
  const fracTxt = x => fracStr(x); // for sprite labels (unicode fractions render fine)

  function seg(el, onPick) {
    el.addEventListener('click', e => {
      const b = e.target.closest('button'); if (!b || b.disabled) return;
      setSeg(el, b.dataset.v); onPick(b.dataset.v);
    });
  }
  function setSeg(el, v) { $$('button', el).forEach(b => b.setAttribute('aria-pressed', String(b.dataset.v === v))); }
  const intIn = (el, lo = -4, hi = 4) => { let v = parseInt(el.value, 10); if (isNaN(v)) v = 0; return Math.max(lo, Math.min(hi, v)); };

  /* =====================================================================
     One WebGL renderer shared by every 3D stage (copied onto 2D canvases)
     ===================================================================== */
  let GL = null;
  if (HAS3D) {
    try { GL = new THREE.WebGLRenderer({ antialias: true, alpha: true }); GL.setPixelRatio(1); GL.localClippingEnabled = true; }
    catch (e) { GL = null; }
  }
  let glW = 0, glH = 0;
  function glEnsure(w, h) { if (w <= glW && h <= glH) return; glW = Math.max(glW, w); glH = Math.max(glH, h); GL.setSize(glW, glH, false); }

  const VIEWERS = [];
  const COARSE = matchMedia('(pointer: coarse)').matches;
  const io = 'IntersectionObserver' in window ? new IntersectionObserver(es => {
    for (const e of es) {
      const v = e.target.__viewer; if (!v) continue;
      v.visible = e.isIntersecting;
      if (v.visible) { v.dirty = true; if (v.init) { const f = v.init; v.init = null; f(); } }
      else v.setLive(false);
    }
  }, { rootMargin: '200px' }) : null;
  const ro = new ResizeObserver(es => { for (const e of es) { const v = e.target.__viewer; if (v) v.resize(); } });
  // Tapping outside a live stage hands touch scrolling back to the page
  document.addEventListener('pointerdown', e => { VIEWERS.forEach(v => { if (v.live && !v.host.contains(e.target)) v.setLive(false); }); }, true);

  const GEO = {};
  if (GL) {
    GEO.sphere = new THREE.SphereGeometry(1, 36, 18);
    GEO.cyl = new THREE.CylinderGeometry(1, 1, 1, 14, 1);
    GEO.cone = new THREE.ConeGeometry(1, 1, 20);
    Object.values(GEO).forEach(g => (g.userData.shared = true));
  }
  const UP = GL ? V3(0, 1, 0) : null;

  class Viewer {
    constructor(host, opt = {}) {
      this.host = host; host.__viewer = this;
      this.fov = opt.fov || 30; this.view = opt.view || [1, 0.42, 0.5];
      this.clearA = opt.clear ?? 1; // 0 = transparent, so the stage's CSS background shows through
      this.cv = document.createElement('canvas');
      this.cv.setAttribute('role', 'img'); this.labelFn = opt.label || (() => tx('3D model you can drag to rotate', '可以拖曳旋轉的 3D 模型'));
      host.appendChild(this.cv);
      this.ctx = this.cv.getContext('2d');
      this.scene = new THREE.Scene();
      this.cam = new THREE.PerspectiveCamera(this.fov, 1, 0.01, 500); this.cam.up.set(0, 0, 1);
      this.scene.add(this.cam);
      this.scene.add(new THREE.HemisphereLight(0xffffff, 0x5d6578, 0.72));
      const dl = new THREE.DirectionalLight(0xffffff, 0.78); dl.position.set(-2, 3, 4); this.cam.add(dl);
      this.root = new THREE.Group(); this.scene.add(this.root);
      this.ctl = new THREE.OrbitControls(this.cam, this.cv);
      this.ctl.enablePan = false; this.ctl.rotateSpeed = 0.85; this.ctl.autoRotateSpeed = 1.4; this.ctl.zoomSpeed = 0.8;
      this.ctl.addEventListener('change', () => { this.dirty = true; });
      const tools = document.createElement('div'); tools.className = 'stage-tools';
      tools.innerHTML = '<button type="button" data-act="in"></button><button type="button" data-act="out"></button><button type="button" data-act="reset"></button><button type="button" data-act="spin" aria-pressed="false"></button>';
      this.tools = tools;
      host.appendChild(tools);
      tools.addEventListener('click', e => {
        const b = e.target.closest('button'); if (!b) return; const act = b.dataset.act;
        if (act === 'reset') this.reset(); else if (act === 'spin') this.setSpin(!this.spin); else this.zoomBy(act === 'in' ? 0.8 : 1.25);
      });
      this.spinBtn = $('[data-act=spin]', tools);
      this.hint = document.createElement('div'); this.hint.className = 'stage-hint'; host.appendChild(this.hint);
      this.live = false; this.applyLang();
      if (COARSE) {
        // Phones: the page scrolls through the model until it is tapped
        this.ctl.enabled = false; this.cv.style.touchAction = 'pan-y';
        this.cv.addEventListener('click', () => { if (!this.live) this.setLive(true); });
      } else {
        // Desktop: dragging always rotates; the wheel only zooms after a click, so page scrolling is never hijacked
        this.ctl.enableZoom = false;
        this.cv.addEventListener('pointerdown', () => this.setLive(true));
        host.addEventListener('pointerleave', () => this.setLive(false));
      }
      this.setLive(false);
      this.visible = !io; this.dirty = true; this.spin = false; this.anim = null; this.init = null;
      if (io) io.observe(host); ro.observe(host); VIEWERS.push(this); this.resize();
    }
    lazy(fn) { if (this.visible || !io) fn(); else this.init = fn; }
    setLive(on) {
      if (on === this.live && this.hint.textContent) return;
      this.live = on; this.host.classList.toggle('live', on);
      if (COARSE) { this.ctl.enabled = on; this.cv.style.touchAction = on ? 'none' : 'pan-y'; }
      else this.ctl.enableZoom = on;
      this.hint.textContent = this.hintText();
      this.hint.classList.toggle('cta', COARSE && !on);
    }
    hintText() {
      const on = this.live;
      return COARSE ? (on ? tx('One finger rotates, two fingers zoom · tap outside to scroll', '操作中：單指旋轉、雙指縮放・點模型外面就能繼續捲動') : tx('Tap the model to start', '點一下模型開始操作'))
        : (on ? tx('Drag to rotate · scroll to zoom', '拖曳旋轉・滾輪縮放') : tx('Drag to rotate · click first to zoom with the wheel', '拖曳旋轉・點一下後可用滾輪縮放'));
    }
    applyLang() {
      this.cv.setAttribute('aria-label', this.labelFn());
      const set = (act, text, label) => { const b = $(`[data-act=${act}]`, this.tools); b.textContent = text; if (label) b.setAttribute('aria-label', label); };
      set('in', tx('+', '＋'), tx('Zoom in', '放大')); set('out', tx('−', '－'), tx('Zoom out', '縮小'));
      set('reset', tx('Reset', '重設')); set('spin', tx('Spin', '旋轉'));
      this.hint.textContent = this.hintText();
    }
    setSpin(on) { this.spin = on; this.ctl.autoRotate = on; this.spinBtn.setAttribute('aria-pressed', String(on)); this.dirty = true; }
    fitDist() {
      const vf = this.fov * D2R, hf = 2 * Math.atan(Math.tan(vf / 2) * this.cam.aspect);
      return this.radius / Math.sin(Math.min(vf, hf) / 2) * 1.02;
    }
    ratio() { return this.radius ? this.cam.position.distanceTo(this.ctl.target) / this.fitDist() : 1; }
    resize() {
      const r = this.host.getBoundingClientRect(); const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.max(2, Math.round(r.width * dpr)), h = Math.max(2, Math.round(r.height * dpr));
      if (w === this.cv.width && h === this.cv.height) return;
      const k = this.ratio();
      this.cv.width = w; this.cv.height = h; this.cam.aspect = w / h; this.cam.updateProjectionMatrix();
      if (this.radius) this._place(this.cam.position.clone().sub(this.ctl.target), k);
      this.dirty = true;
    }
    // Re-centre on new content. Without an explicit direction the user's current angle and zoom are kept.
    frame(center, radius, dir) {
      const had = !!this.radius, cur = had ? this.cam.position.clone().sub(this.ctl.target) : null, k = this.ratio();
      this.center = center.clone(); this.radius = radius;
      if (dir) this.curView = dir; else if (!this.curView) this.curView = this.view;
      this.ctl.target.copy(this.center);
      if (dir || !had) this._place(V3(...this.curView), 1); else this._place(cur, k);
    }
    _place(dir, k = 1) {
      this.cam.position.copy(this.center).add(dir.clone().normalize().multiplyScalar(this.fitDist() * k));
      this.ctl.update(); this.dirty = true;
    }
    zoomBy(f) { if (!this.radius) return; const k = Math.max(0.35, Math.min(3, this.ratio() * f)); this._place(this.cam.position.clone().sub(this.ctl.target), k); }
    reset() { if (this.radius) this._place(V3(...this.curView), 1); }
    clear() {
      this.root.traverse(o => {
        if (o.geometry && !o.geometry.userData.shared) o.geometry.dispose();
        if (o.material) { if (o.material.map) o.material.map.dispose(); o.material.dispose(); }
      });
      this.root.clear(); this.dirty = true;
    }
    render() {
      const w = this.cv.width, h = this.cv.height;
      glEnsure(w, h);
      GL.setViewport(0, 0, w, h); GL.setScissor(0, 0, w, h); GL.setScissorTest(true);
      GL.setClearColor(new THREE.Color(this.clearA ? T.stage : (T.film || T.stage)), this.clearA);
      GL.render(this.scene, this.cam);
      this.ctx.clearRect(0, 0, w, h);
      this.ctx.drawImage(GL.domElement, 0, glH - h, w, h, 0, 0, w, h);
    }
  }

  function loop(t) {
    for (const v of VIEWERS) {
      if (!v.visible) continue;
      if (v.spin) v.ctl.update();
      if (v.anim) v.anim(t);
      if (v.dirty) { v.dirty = false; v.render(); }
    }
    requestAnimationFrame(loop);
  }

  /* ---------- scene-building primitives ---------- */
  function mStd(color, o = {}) {
    const op = o.opacity ?? 1;
    return new THREE.MeshStandardMaterial({
      color, roughness: o.rough ?? 0.42, metalness: 0.04, transparent: op < 1, opacity: op, depthWrite: op >= 1,
      clippingPlanes: o.clip || null, side: o.clip ? THREE.DoubleSide : THREE.FrontSide,
      depthTest: o.depthTest ?? true, emissive: o.emissive || 0x000000
    });
  }
  function mBasic(color, o = {}) {
    const op = o.opacity ?? 1;
    return new THREE.MeshBasicMaterial({ color, transparent: op < 1, opacity: op, depthWrite: o.depthWrite ?? (op >= 1), depthTest: o.depthTest ?? true, side: o.side || THREE.FrontSide });
  }
  function atom(g, p, r, color, o = {}) {
    const m = new THREE.Mesh(GEO.sphere, mStd(color, o)); m.position.copy(p); m.scale.setScalar(r);
    if (o.order) m.renderOrder = o.order; g.add(m); return m;
  }
  function rod(g, a, b, r, mat) {
    const d = b.clone().sub(a), L = d.length(); if (L < 1e-9) return null;
    const m = new THREE.Mesh(GEO.cyl, mat); m.position.copy(a).addScaledVector(d, 0.5);
    m.scale.set(r, L, r); m.quaternion.setFromUnitVectors(UP, d.normalize()); g.add(m); return m;
  }
  function arrow(g, a, b, r, color, o = {}) {
    const mat = o.basic ? mBasic(color, o) : mStd(color, o);
    const d = b.clone().sub(a), L = d.length(); if (L < 1e-9) return;
    const u = d.clone().normalize(), hl = Math.min(r * 6, L * 0.4);
    const base = b.clone().addScaledVector(u, -hl);
    const s = rod(g, a, base, r, mat); if (s && o.order) s.renderOrder = o.order;
    const c = new THREE.Mesh(GEO.cone, mat); c.position.copy(base).addScaledVector(u, hl / 2);
    c.scale.set(r * 2.6, hl, r * 2.6); c.quaternion.setFromUnitVectors(UP, u); if (o.order) c.renderOrder = o.order; g.add(c);
  }
  function cellEdges(g, O, A, B, C, r, mat) {
    const P = (i, j, k) => O.clone().addScaledVector(A, i).addScaledVector(B, j).addScaledVector(C, k);
    for (const [i, j] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
      rod(g, P(0, i, j), P(1, i, j), r, mat); rod(g, P(i, 0, j), P(i, 1, j), r, mat); rod(g, P(i, j, 0), P(i, j, 1), r, mat);
    }
  }
  function dashed(g, pairs, color, o = {}) {
    const pts = []; pairs.forEach(([a, b]) => pts.push(a, b));
    const geo = new THREE.BufferGeometry().setFromPoints(pts);
    const mat = new THREE.LineDashedMaterial({ color, dashSize: o.dash || 0.06, gapSize: o.gap || 0.045, transparent: true, opacity: o.opacity ?? 0.9 });
    const ls = new THREE.LineSegments(geo, mat); ls.computeLineDistances(); g.add(ls); return ls;
  }
  function poly(g, pts, color, opacity = 0.32, outline = true) {
    const arr = [];
    for (let i = 1; i < pts.length - 1; i++) arr.push(...pts[0].toArray(), ...pts[i].toArray(), ...pts[i + 1].toArray());
    const geo = new THREE.BufferGeometry(); geo.setAttribute('position', new THREE.Float32BufferAttribute(arr, 3));
    const m = new THREE.Mesh(geo, mBasic(color, { opacity, side: THREE.DoubleSide, depthWrite: false })); m.renderOrder = 3; g.add(m);
    if (outline) { const lg = new THREE.BufferGeometry().setFromPoints([...pts, pts[0]]); g.add(new THREE.Line(lg, new THREE.LineBasicMaterial({ color }))); }
    return m;
  }
  // Text sprite. A "-" directly before a digit is drawn as an overbar on that digit.
  function measureIdx(x, s) { let w = 0; for (let i = 0; i < s.length; i++) { if (s[i] === '-' && /\d/.test(s[i + 1] || '')) continue; w += x.measureText(s[i]).width; } return w; }
  function drawIdx(x, s, x0, y, fs, stroke) {
    let cx = x0;
    for (let i = 0; i < s.length; i++) {
      let ch = s[i], bar = false;
      if (ch === '-' && /\d/.test(s[i + 1] || '')) { bar = true; ch = s[++i]; }
      const w = x.measureText(ch).width;
      if (stroke) x.strokeText(ch, cx, y); else x.fillText(ch, cx, y);
      if (bar) { const yb = y - fs * 0.5; x.beginPath(); x.moveTo(cx + w * 0.12, yb); x.lineTo(cx + w * 0.88, yb); if (stroke) { x.lineWidth = fs * 0.32; x.stroke(); } else { x.lineWidth = fs * 0.075; x.strokeStyle = x.fillStyle; x.stroke(); } }
      cx += w;
    }
  }
  function label(g, text, p, o = {}) {
    const fs = 64, font = `${o.weight || 600} ${fs}px "IBM Plex Mono","IBM Plex Sans","Noto Sans TC",monospace`;
    const c = document.createElement('canvas'), x = c.getContext('2d'); x.font = font;
    const w = measureIdx(x, text);
    c.width = Math.ceil(w + fs * 0.6); c.height = Math.ceil(fs * 1.55);
    x.font = font; x.textBaseline = 'middle'; x.lineJoin = 'round';
    const y = c.height * 0.56;
    x.strokeStyle = T.stage; x.lineWidth = fs * 0.32; drawIdx(x, text, fs * 0.3, y, fs, true);
    x.fillStyle = o.color || T.ink; drawIdx(x, text, fs * 0.3, y, fs, false);
    const tex = new THREE.CanvasTexture(c); tex.minFilter = THREE.LinearFilter;
    const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: !!o.depth, depthWrite: false, transparent: true }));
    sp.renderOrder = 30; const s = (o.size || 0.12) * 1.2; sp.scale.set(s * c.width / c.height, s, 1);
    sp.position.copy(p); g.add(sp); return sp;
  }
  // Polygon where a plane n·p = val cuts a convex solid (vertices + edges)
  function slice(verts, edges, n, val) {
    const pts = [];
    const add = p => { if (!pts.some(q => q.distanceTo(p) < 1e-5)) pts.push(p); };
    verts.forEach(v => { if (Math.abs(n.dot(v) - val) < 1e-6) add(v.clone()); });
    edges.forEach(([i, j]) => {
      const a = verts[i], b = verts[j], fa = n.dot(a) - val, fb = n.dot(b) - val;
      if (fa * fb < -1e-12) add(a.clone().lerp(b, fa / (fa - fb)));
    });
    if (pts.length < 3) return null;
    const c = pts.reduce((s, p) => s.add(p), V3(0, 0, 0)).multiplyScalar(1 / pts.length);
    const nn = n.clone().normalize();
    const u = (Math.abs(nn.x) < 0.9 ? V3(1, 0, 0) : V3(0, 1, 0)).cross(nn).normalize(), w = nn.clone().cross(u);
    pts.sort((p, q) => Math.atan2(p.clone().sub(c).dot(w), p.clone().sub(c).dot(u)) - Math.atan2(q.clone().sub(c).dot(w), q.clone().sub(c).dot(u)));
    return pts;
  }
  // Part of a unit sphere kept by half-spaces n·d ≥ 0 through its centre, closed with flat caps.
  // Cut planes always run along the 7.5° tessellation lines, so the edges stay clean.
  const WEDGE = new Map();
  function wedgeGeo(ns) {
    const key = ns.map(n => n.toArray().map(x => x.toFixed(3)).join()).join('|');
    if (WEDGE.has(key)) return WEDGE.get(key);
    const src = new THREE.SphereGeometry(1, 48, 24).toNonIndexed(); src.rotateX(Math.PI / 2);
    const P = src.attributes.position.array, Nn = src.attributes.normal.array;
    const sp = [], sn = [], cp = [], cn = []; let kept = 0, total = 0;
    const tri = (a, b, c) => b.clone().sub(a).cross(c.clone().sub(a)).length() / 2;
    for (let t = 0; t < P.length; t += 9) {
      const a = V3(P[t], P[t + 1], P[t + 2]), b = V3(P[t + 3], P[t + 4], P[t + 5]), c = V3(P[t + 6], P[t + 7], P[t + 8]);
      const ar = tri(a, b, c); total += ar;
      const m = a.clone().add(b).add(c).multiplyScalar(1 / 3);
      if (ns.every(n => n.dot(m) >= -1e-7)) { kept += ar; for (let k = 0; k < 9; k++) { sp.push(P[t + k]); sn.push(Nn[t + k]); } }
    }
    ns.forEach((n, i) => {
      const w = Math.abs(n.z) > 0.9 ? V3(0, 1, 0) : V3(0, 0, 1);
      const u = Math.abs(n.z) > 0.9 ? V3(1, 0, 0) : w.clone().cross(n).normalize();
      for (let j = 0; j < 48; j++) {
        const a0 = j * Math.PI / 24, a1 = (j + 1) * Math.PI / 24;
        const p1 = u.clone().multiplyScalar(Math.cos(a0)).addScaledVector(w, Math.sin(a0));
        const p2 = u.clone().multiplyScalar(Math.cos(a1)).addScaledVector(w, Math.sin(a1));
        const m = p1.clone().add(p2).multiplyScalar(1 / 3);
        if (!ns.every((o, k) => k === i || o.dot(m) >= -1e-7)) continue;
        [V3(0, 0, 0), p1, p2].forEach(q => { cp.push(q.x, q.y, q.z); cn.push(-n.x, -n.y, -n.z); });
      }
    });
    const mk = (pos, nor) => { const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3)); g.userData.shared = true; return g; };
    const out = { shell: mk(sp, sn), cap: mk(cp, cn), frac: kept / total };
    src.dispose(); WEDGE.set(key, out); return out;
  }
  // Atom cut by any of the given planes that pass through its centre; returns the kept fraction
  function cutAtom(g, p, r, color, planes, o = {}) {
    const ns = planes.filter(pl => Math.abs(pl.distanceToPoint(p)) < 1e-6).map(pl => pl.normal.clone());
    if (!ns.length) { atom(g, p, r, color, o); return 1; }
    const W = wedgeGeo(ns);
    const shell = new THREE.Mesh(W.shell, mStd(color, o));
    const cap = new THREE.Mesh(W.cap, mStd(new THREE.Color(color).multiplyScalar(0.72), { rough: 0.7, ...o }));
    cap.material.side = THREE.DoubleSide;
    [shell, cap].forEach(m => { m.position.copy(p); m.scale.setScalar(r); g.add(m); });
    return W.frac;
  }
  const CUBE_V = GL ? [[0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0], [0, 0, 1], [1, 0, 1], [0, 1, 1], [1, 1, 1]].map(a => V3(...a)) : [];
  const CUBE_E = []; for (let i = 0; i < 8; i++) for (let j = i + 1; j < 8; j++) { const d = i ^ j; if (d === 1 || d === 2 || d === 4) CUBE_E.push([i, j]); }

  // Crystal bases in fractional coordinates
  const FCC_B = [[0, 0, 0], [0, .5, .5], [.5, 0, .5], [.5, .5, 0]];
  const BASIS = {
    SC: [[0, 0, 0]],
    BCC: [[0, 0, 0], [.5, .5, .5]],
    FCC: FCC_B,
    DIA: [...FCC_B, ...FCC_B.map(p => p.map(x => x + .25))]
  };
  // All atom positions inside the closed cube [0,1]^3 (optionally range r0..r1)
  function sitesIn(basis, lo = 0, hi = 1) {
    const out = [], seen = new Set();
    for (let i = Math.floor(lo) - 1; i <= Math.ceil(hi); i++) for (let j = Math.floor(lo) - 1; j <= Math.ceil(hi); j++) for (let k = Math.floor(lo) - 1; k <= Math.ceil(hi); k++)
      basis.forEach((b, bi) => {
        const p = [b[0] + i, b[1] + j, b[2] + k];
        if (p.every(x => x > lo - EPS && x < hi + EPS)) { const key = p.map(x => x.toFixed(4)).join(); if (!seen.has(key)) { seen.add(key); out.push({ p, bi }); } }
      });
    return out;
  }
  const onBound = p => p.filter(x => Math.abs(x) < EPS || Math.abs(x - 1) < EPS).length; // 3 corner, 1 face, 0 inside
  const kindColor = p => { const n = onBound(p); return n === 3 ? COL.corner : n === 0 ? COL.body : COL.face; };
  const hexVerts = (z, a = 1) => [0, 1, 2, 3, 4, 5].map(i => V3(a * Math.cos(i * Math.PI / 3), a * Math.sin(i * Math.PI / 3), z));
  function hexPrism(c, a = 1) {
    const v = [...hexVerts(0, a), ...hexVerts(c, a)], e = [];
    for (let i = 0; i < 6; i++) { e.push([i, (i + 1) % 6], [6 + i, 6 + (i + 1) % 6], [i, 6 + i]); }
    return { v, e };
  }
  function hexEdges(g, c, r, mat, z0 = 0) {
    const P = hexPrism(c); P.e.forEach(([i, j]) => rod(g, P.v[i].clone().setZ(P.v[i].z + z0), P.v[j].clone().setZ(P.v[j].z + z0), r, mat));
  }

  /* =====================================================================
     2D canvas helper
     ===================================================================== */
  function canvas2d(cv, draw) {
    const fit = () => {
      if (!cv || !cv.parentElement) return;
      const r = cv.parentElement.getBoundingClientRect(), dpr = Math.min(devicePixelRatio || 1, 2);
      if (!r.width || !r.height) return;
      cv.width = Math.round(r.width * dpr); cv.height = Math.round(r.height * dpr);
      const x = cv.getContext('2d'); x.setTransform(dpr, 0, 0, dpr, 0, 0); draw(x, r.width, r.height);
    };
    if (cv && cv.parentElement) {
      new ResizeObserver(fit).observe(cv.parentElement);
      requestAnimationFrame(fit);
    }
    return fit;
  }
  const FONT = (w, s) => tx(`${w} ${s}px "IBM Plex Sans",system-ui,sans-serif`, `${w} ${s}px "Noto Sans TC","PingFang TC",sans-serif`);
  const MFONT = (w, s) => `${w} ${s}px "IBM Plex Mono",monospace`;

  /* =====================================================================
     Chapter 4: shared pieces
     ===================================================================== */
  if (GL) { GEO.lo = new THREE.SphereGeometry(1, 18, 10); GEO.lo.userData.shared = true; }
  const rng = s => () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296;
  const SUP = { '-': '⁻', 0: '⁰', 1: '¹', 2: '²', 3: '³', 4: '⁴', 5: '⁵', 6: '⁶', 7: '⁷', 8: '⁸', 9: '⁹' };
  const sci = (x, d = 1) => {
    if (!x) return '0';
    let e = Math.floor(Math.log10(Math.abs(x))), m = (x / 10 ** e).toFixed(d);
    if (Math.abs(+m) >= 10) { e++; m = (x / 10 ** e).toFixed(d); }
    return `${m} × 10${String(e).replace(/[-\d]/g, c => SUP[c])}`;
  };
  const EV = 1.602e-19;
  // Many equal spheres in one draw call
  function cloud(g, pts, r, color, o = {}) {
    if (!pts.length) return null;
    const m = new THREE.InstancedMesh(pts.length > 500 ? GEO.lo : GEO.sphere, mStd(color, o), pts.length), M = new THREE.Matrix4();
    pts.forEach((p, i) => { M.makeScale(r, r, r); M.setPosition(p.x, p.y, p.z); m.setMatrixAt(i, M); });
    m.instanceMatrix.needsUpdate = true; m.frustumCulled = false; if (o.order) m.renderOrder = o.order; g.add(m); return m;
  }
  function shell(g, p, r, color, opacity) { const m = atom(g, p, r, color, { opacity, order: 6 }); return m; }
  function path(g, pts, r, mat, order) { for (let i = 1; i < pts.length; i++) { const m = rod(g, pts[i - 1], pts[i], r, mat); if (m && order) m.renderOrder = order; } }
  function arc(g, a, b, rad, color) {
    const pts = []; for (let i = 0; i <= 16; i++) pts.push(a.clone().lerp(b, i / 16).normalize().multiplyScalar(rad));
    g.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color })));
  }
  // Triangles of the convex hull of a few points
  function hullFaces(pts) {
    const out = [];
    for (let i = 0; i < pts.length; i++) for (let j = i + 1; j < pts.length; j++) for (let k = j + 1; k < pts.length; k++) {
      const n = pts[j].clone().sub(pts[i]).cross(pts[k].clone().sub(pts[i])); if (n.length() < 1e-6) continue;
      let pos = 0, neg = 0; pts.forEach(p => { const d = n.dot(p.clone().sub(pts[i])); if (d > 1e-6) pos++; else if (d < -1e-6) neg++; });
      if (!pos || !neg) out.push([pts[i], pts[j], pts[k]]);
    }
    return out;
  }
  const slide = (id, f) => { const e = $(id); e.addEventListener('input', f); return e; };
  /* formulas: KaTeX renders \( … \) in the static text, and TeX`…` / TeXd`…` (display size) in generated text */
  const tex = (t, disp) => (typeof katex === 'undefined' ? t : katex.renderToString((disp ? '\\displaystyle ' : '') + t, { throwOnError: false }));
  const TeX = (str, ...v) => tex(String.raw(str, ...v)), TeXd = (str, ...v) => tex(String.raw(str, ...v), true);
  const sciT = (x, d = 2) => {
    if (!x) return '0';
    let e = Math.floor(Math.log10(Math.abs(x))), m = (x / 10 ** e).toFixed(d);
    if (Math.abs(+m) >= 10) { e++; m = (x / 10 ** e).toFixed(d); }
    return e === 0 ? m : `${m}\\times10^{${e}}`;
  };
  const renderTeX = (root = document.body) => {
    if (typeof renderMathInElement === 'function') {
      renderMathInElement(root, {
        delimiters: [{ left: '\\[', right: '\\]', display: true }, { left: '\\(', right: '\\)', display: false }],
        throwOnError: false
      });
    }
  };

  /* =====================================================================
     Chapter 7: shared pieces
     ===================================================================== */
  const redraw2D = [];
  const smooth = (a, b, x) => { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
  const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
  function blank(x, W, H) { x.clearRect(0, 0, W, H); x.fillStyle = T.stage; x.fillRect(0, 0, W, H); }
  function axisLabel(x, s, px, py, rot, color) {
    x.save(); x.translate(px, py); if (rot) x.rotate(rot); x.font = FONT(500, 11); x.fillStyle = color || T.muted; x.textAlign = 'center'; x.fillText(s, 0, 0); x.restore();
  }
  function arrow2d(x, x0, y0, x1, y1, color, w = 2) {
    const a = Math.atan2(y1 - y0, x1 - x0), L = Math.hypot(x1 - x0, y1 - y0); if (L < 2) return;
    const h = Math.min(9, L * 0.45);
    x.strokeStyle = color; x.fillStyle = color; x.lineWidth = w;
    x.beginPath(); x.moveTo(x0, y0); x.lineTo(x1 - h * Math.cos(a) * 0.8, y1 - h * Math.sin(a) * 0.8); x.stroke();
    x.beginPath(); x.moveTo(x1, y1); x.lineTo(x1 - h * Math.cos(a - 0.42), y1 - h * Math.sin(a - 0.42)); x.lineTo(x1 - h * Math.cos(a + 0.42), y1 - h * Math.sin(a + 0.42)); x.closePath(); x.fill();
  }
  // Plot frame: returns mappers. xr/yr = [min, max]; o.logx / o.logy draw decade ticks
  function frame2d(x, box, xr, yr, o = {}) {
    const [L, Tp, R, B] = box, X = v => L + (v - xr[0]) / (xr[1] - xr[0]) * (R - L), Y = v => B - (v - yr[0]) / (yr[1] - yr[0]) * (B - Tp);
    x.strokeStyle = T.grid; x.lineWidth = 1; x.font = MFONT(400, 10); x.fillStyle = T.muted;
    (o.xt || []).forEach(t => { const px = X(t[0]); x.beginPath(); x.moveTo(px, Tp); x.lineTo(px, B); x.stroke(); x.textAlign = 'center'; x.fillText(t[1], px, B + 13); });
    (o.yt || []).forEach(t => { const py = Y(t[0]); x.beginPath(); x.moveTo(L, py); x.lineTo(R, py); x.stroke(); x.textAlign = 'right'; x.fillText(t[1], L - 5, py + 3); });
    x.strokeStyle = T.line; x.strokeRect(L, Tp, R - L, B - Tp);
    if (o.xl) axisLabel(x, o.xl, (L + R) / 2, B + 29);
    if (o.yl) axisLabel(x, o.yl, L - (o.ylOff || 38), (Tp + B) / 2, -Math.PI / 2);
    return { X, Y };
  }
  const SUPS = n => String(n).replace(/[-\d]/g, c => SUP[c]);
  const decades = (a, b) => { const out = []; for (let e = Math.ceil(a); e <= b; e++) out.push([e, '10' + SUPS(e)]); return out; };

  // Extruded 2D sections (x, z) along y. Anything not drawn in a frame is hidden.
  function sectionKit(v, W) {
    let cache = new Map(), used = new Set();
    function D(name, pts, color, o = {}) {
      used.add(name);
      const d = o.d ?? W, op = o.op ?? 1, y0 = o.y || 0; let e = cache.get(name);
      if (!e) { const m = new THREE.Mesh(new THREE.BufferGeometry(), o.metal ? mMetal(color, { rough: o.rough }) : mStd(color, { rough: o.rough })); v.root.add(m); e = { m, key: '' }; cache.set(name, e); }
      const key = d + '|' + y0 + '|' + pts.map(q => q[0].toFixed(3) + ',' + q[1].toFixed(3)).join(' ');
      if (key !== e.key) {
        e.key = key; e.m.geometry.dispose();
        const s = new THREE.Shape(pts.map(q => new THREE.Vector2(q[0], q[1])));
        const geo = new THREE.ExtrudeGeometry(s, { depth: d, bevelEnabled: false, curveSegments: 1 });
        geo.rotateX(Math.PI / 2); geo.translate(0, d / 2 + y0, 0); e.m.geometry = geo;
      }
      const mat = e.m.material; mat.color.set(color);
      const tr = op < 1; if (mat.transparent !== tr) { mat.transparent = tr; mat.depthWrite = !tr; mat.needsUpdate = true; }
      mat.opacity = op; e.m.visible = op > 0.01;
      return e.m;
    }
    function arrowD(name, x0, z0, x1, z1, color, o = {}) {
      const a = Math.atan2(z1 - z0, x1 - x0), L = Math.hypot(x1 - x0, z1 - z0); if (L < 0.05) return;
      const w = o.w || 0.07, h = Math.min(o.h || 0.36, L * 0.5), c = Math.cos(a), s = Math.sin(a);
      const pts = [[0, -w], [L - h, -w], [L - h, -w * 2.8], [L, 0], [L - h, w * 2.8], [L - h, w], [0, w]].map(q => [x0 + q[0] * c - q[1] * s, z0 + q[0] * s + q[1] * c]);
      D(name, pts, color, { d: o.d ?? W + 0.3 });
    }
    return {
      D, arrowD,
      begin() { used = new Set(); },
      end() { cache.forEach((e, k) => { if (!used.has(k)) e.m.visible = false; }); v.dirty = true; },
      reset() { cache = new Map(); used = new Set(); }
    };
  }
  // Keep the part of a convex polygon where a·x + b·z + c ≥ 0
  function clipHalf(poly, a, b, c) {
    const out = [], f = p => a * p[0] + b * p[1] + c;
    for (let i = 0; i < poly.length; i++) {
      const p = poly[i], q = poly[(i + 1) % poly.length], fp = f(p), fq = f(q);
      if (fp >= 0) out.push(p);
      if ((fp >= 0) !== (fq >= 0)) { const t = fp / (fp - fq); out.push([p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t]); }
    }
    return out;
  }
  const RECT = (x0, z0, x1, z1) => [[x0, z0], [x1, z0], [x1, z1], [x0, z1]];
  const ell = (cx, cz, rx, rz, rot = 0, n = 28) => Array.from({ length: n }, (_, i) => { const t = i / n * 2 * Math.PI, x = rx * Math.cos(t), z = rz * Math.sin(t); return [cx + x * Math.cos(rot) - z * Math.sin(rot), cz + x * Math.sin(rot) + z * Math.cos(rot)]; });
  // Instanced spheres whose positions change every frame
  function dots(g, n, r, color, o = {}) {
    const m = new THREE.InstancedMesh(GEO.lo || GEO.sphere, mStd(color, o), n); m.frustumCulled = false; g.add(m);
    const M = new THREE.Matrix4();
    m.put = (i, x, y, z, s = 1) => { M.makeScale(r * s, r * s, r * s); M.setPosition(x, y, z); m.setMatrixAt(i, M); };
    m.done = k => { m.count = k; m.instanceMatrix.needsUpdate = true; };
    return m;
  }
  function tint(a, b, k) { const A = new THREE.Color(a), Bc = new THREE.Color(b); return '#' + A.lerp(Bc, clamp(k, 0, 1)).getHexString(); }
  /* Metal look for the solids (bars, grains, blocks, plates). A metal shows mostly what it reflects, so the
     plain lights alone would leave it dark: build one small reflection map, bright above (z is up here) and
     dark below, with two soft-box panels for highlights, and share it among all metal materials. */
  const METAL = '#8E98A4';
  let ENV;
  function metalEnv() {
    if (ENV !== undefined) return ENV;
    ENV = null;
    if (!GL) return ENV;
    try {
      const sc = new THREE.Scene(), sg = new THREE.SphereGeometry(10, 32, 16), cols = [], P = sg.attributes.position;
      const lo = new THREE.Color('#404954'), mid = new THREE.Color('#737d89'), hiC = new THREE.Color('#a2acb8'), c = new THREE.Color();
      for (let i = 0; i < P.count; i++) { const t = P.getZ(i) / 10; if (t < 0) c.copy(mid).lerp(lo, Math.min(1, -t * 1.6)); else c.copy(mid).lerp(hiC, Math.min(1, t * 1.3)); cols.push(c.r, c.g, c.b); }
      sg.setAttribute('color', new THREE.Float32BufferAttribute(cols, 3));
      sc.add(new THREE.Mesh(sg, new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.BackSide })));
      const pm = new THREE.PMREMGenerator(GL); ENV = pm.fromScene(sc, 0.12).texture; pm.dispose(); sg.dispose();
    } catch (e) { ENV = null; }
    return ENV;
  }
  function metalize(mat, o = {}) {
    mat.metalness = o.metalness ?? 0.18; mat.roughness = o.rough ?? 0.78;
    const env = metalEnv(); if (env) { mat.envMap = env; mat.envMapIntensity = o.env ?? 0.25; }
    mat.needsUpdate = true; return mat;
  }
  const mMetal = (color, o = {}) => metalize(mStd(color, o), o);
  // Common play / timeline wiring for an animated 3D unit
  function timeline(v, ids, dur, onU) {
    const playB = $(ids.play), uS = $(ids.u);
    const st = { u: REDUCED ? 0.92 : 0, playing: !REDUCED, last: 0 };
    const sync = () => { playB.textContent = st.playing ? tx('Pause', '暫停') : tx('Play', '播放'); playB.setAttribute('aria-pressed', String(st.playing)); uS.value = Math.round(st.u * 1000); };
    v.anim = t => {
      if (!st.playing) { st.last = t; return; }
      const dt = st.last ? Math.min(0.1, (t - st.last) / 1000) : 0; st.last = t;
      st.u += dt / dur(); if (st.u >= 1) st.u -= 1; uS.value = Math.round(st.u * 1000); onU();
    };
    uS.addEventListener('input', () => { st.playing = false; st.u = +uS.value / 1000; sync(); onU(); });
    playB.addEventListener('click', () => { st.playing = !st.playing; sync(); });
    st.sync = sync; sync(); onLang(sync);
    return st;
  }

  /* =====================================================================
     Cup-and-cone pieces (hero and unit 01). Lathe frame: Y is the bar axis.
     ===================================================================== */
  const CC = { H: 4.2, R: 1, nk: 0.38, w: 0.9 };
  const neckR = (y, nk = CC.nk) => CC.R * (1 - nk * Math.exp(-((y / CC.w) ** 2)));
  const CC_RN = neckR(0), CC_RC = 0.58 * CC_RN, CC_H = CC_RN - CC_RC;
  // Lathe a profile; vertices whose profile point is flagged get the fracture colour
  function lathe(prof, flags, phi, cBase, cFrac, cLip) {
    const geo = new THREE.LatheGeometry(prof.map(p => new THREE.Vector2(p[0], p[1])), 64, 0, phi);
    const n = prof.length, cols = [], cb = new THREE.Color(cBase), cf = new THREE.Color(cFrac), cl = new THREE.Color(cLip), cnt = geo.attributes.position.count;
    for (let i = 0; i < cnt; i++) { const f = flags[i % n]; const c = f === 1 ? cf : f === 2 ? cl : cb; cols.push(c.r, c.g, c.b); }
    geo.setAttribute('color', new THREE.Float32BufferAttribute(cols, 3)); geo.computeVertexNormals();
    return new THREE.Mesh(geo, metalize(new THREE.MeshStandardMaterial({ vertexColors: true, side: THREE.DoubleSide })));
  }
  function cupPiece(lower) {
    const prof = [], flags = [], H = CC.H;
    if (lower) {
      prof.push([0, -H]); flags.push(0);
      for (let i = 0; i <= 40; i++) { const y = -H + (H + CC_H) * i / 40; prof.push([neckR(y), y]); flags.push(0); }
      for (let i = 1; i <= 8; i++) { const r = neckR(CC_H) + (CC_RC - neckR(CC_H)) * i / 8; prof.push([r, CC_H * (1 - i / 8)]); flags.push(2); }
      for (let i = 1; i <= 10; i++) { const r = CC_RC * (1 - i / 10); prof.push([r, 0.03 * Math.sin(i * 2.1)]); flags.push(1); }
    } else {
      for (let i = 0; i <= 10; i++) { const r = CC_RC * i / 10; prof.push([r, 0.03 * Math.sin(i * 2.1)]); flags.push(1); }
      for (let i = 1; i <= 8; i++) { const r = CC_RC + (neckR(CC_H) - CC_RC) * i / 8; prof.push([r, CC_H * i / 8]); flags.push(2); }
      for (let i = 1; i <= 40; i++) { const y = CC_H + (H - CC_H) * i / 40; prof.push([neckR(y), y]); flags.push(0); }
      prof.push([0, H]); flags.push(0);
    }
    return [prof, flags];
  }

  /* =====================================================================
     Hero: the two halves of a cup-and-cone fracture (3D)
     ===================================================================== */
  function heroScene() {
    const v = new Viewer($('#v-hero'), { view: [0.9, -1, 0.42], label: () => tx('The two halves of a ductile bar after cup-and-cone fracture', '延性圓棒杯錐斷裂後的兩半'), clear: 0 });
    v.rebuild = () => {
      v.clear(); const g = new THREE.Group(); g.rotation.x = Math.PI / 2; v.root.add(g);
      [true, false].forEach(lo => { const [p, f] = cupPiece(lo); const m = lathe(p, f, Math.PI * 2, METAL, tint(T.hi, METAL, 0.15), tint(METAL, '#ffffff', 0.18)); m.position.y = lo ? -0.75 : 0.75; g.add(m); });
      arrow(v.root, V3(0, 0, 5.1), V3(0, 0, 6.4), 0.07, COL.body); arrow(v.root, V3(0, 0, -5.1), V3(0, 0, -6.4), 0.07, COL.body);
    };
    v.lazy(() => { v.rebuild(); v.frame(V3(0, 0, 0), 5.8); if (!REDUCED) v.setSpin(true); });
  }

  /* =====================================================================
     01 Ductile (void coalescence, cutaway) and brittle (pile-up, cleavage)
     ===================================================================== */
  function secFrac() {
    let mode = 'duct';
    const v = new Viewer($('#v-frac'), { view: [-1, -0.55, 0.35], label: () => mode === 'duct' ? tx('Cutaway of a necking bar: voids nucleate, grow and join into a cup-and-cone fracture', '頸縮圓棒的剖面：孔洞成核、長大、合併成杯錐斷裂') : tx('Polycrystal block: a dislocation pile-up opens a microcrack that cleaves across the grains', '多晶塊材：差排堆積撐開微裂紋，劈裂穿過晶粒') });
    const info = $('#fr-info'), W = 2.2; let shown = '';
    const kit = sectionKit(v, W);
    // ---- ductile state
    const r = rng(7031), VOIDS = Array.from({ length: 30 }, () => ({ z: (r() * 2 - 1) * 0.62, y: (r() * 2 - 1) * 0.45, tb: 0.2 + r() * 0.16, s: 0.7 + r() * 0.6 }));
    let g = null, shell = null, face = null, voidM = null, crack = null, lips = [], pieces = [], shellKey = '';
    // ---- brittle geometry: four grains split by slanted boundaries x = b + t z
    const BX = 4.5, BZ = 2.3, GB = [[-1.7, 0.28], [0.35, -0.32], [2.4, 0.22]], SLOPE = [0.32, -0.42, 0.2, -0.3];
    const gbX = (k, z) => GB[k][0] + GB[k][1] * z;
    function crackPath() {
      const P = [], z1 = 0.15, x1 = gbX(0, z1); P[1] = [x1, z1];
      // left: grain 0 to the outer face
      P[0] = [-BX, z1 + SLOPE[0] * (-BX - x1)];
      for (let k = 1; k <= 2; k++) { // grain k from boundary k-1 to boundary k
        const [xa, za] = P[k], s = SLOPE[k], t = GB[k][1], b = GB[k][0];
        const z = (za + s * (b - xa)) / (1 - s * t); P[k + 1] = [b + t * z, z];
      }
      const [xa, za] = P[3]; P[4] = [BX, za + SLOPE[3] * (BX - xa)];
      return P;
    }
    const PATH = crackPath();
    const grainPoly = (k, top) => {
      const xl = z => (k === 0 ? -BX : gbX(k - 1, z)), xr = z => (k === 3 ? BX : gbX(k, z)), a = PATH[k], b = PATH[k + 1];
      return top ? [[a[0], a[1]], [b[0], b[1]], [xr(BZ), BZ], [xl(BZ), BZ]]
        : [[xl(-BZ), -BZ], [xr(-BZ), -BZ], [b[0], b[1]], [a[0], a[1]]];
    };
    const crackZ = x => { for (let k = 0; k < 4; k++) { const a = PATH[k], b = PATH[k + 1]; if (x <= b[0] + 1e-9) return a[1] + (b[1] - a[1]) * (x - a[0]) / (b[0] - a[0]); } return PATH[4][1]; };
    let latt = null, disl = [];

    function buildDuct() {
      g = new THREE.Group(); g.rotation.x = Math.PI / 2; v.root.add(g);
      voidM = blobs0(g, VOIDS.length);
      crack = new THREE.Mesh(GEO.sphere, mStd(T.ink)); g.add(crack);
      lips = [0, 1].map(() => { const m = new THREE.Mesh(GEO.cyl, mStd(T.ink)); g.add(m); return m; });
      pieces = [true, false].map(lo => { const [p, f] = cupPiece(lo); const m = lathe(p, f, Math.PI * 2, METAL, tint(T.hi, METAL, 0.15), tint(METAL, '#ffffff', 0.18)); g.add(m); return m; });
      shellKey = '';
    }
    function blobs0(g, n) {
      const m = new THREE.InstancedMesh(GEO.sphere, mStd(T.hi), n); m.frustumCulled = false; g.add(m); return m;
    }
    function updDuct(u) {
      const nk = CC.nk * smooth(0, 0.2, u), sep = u > 0.86, key = nk.toFixed(3);
      if (key !== shellKey) {
        shellKey = key; if (shell) { g.remove(shell); shell.geometry.dispose(); } if (face) { g.remove(face); face.geometry.dispose(); }
        const prof = []; for (let i = 0; i <= 80; i++) { const y = -CC.H + 2 * CC.H * i / 80; prof.push(new THREE.Vector2(neckR(y, nk), y)); }
        shell = new THREE.Mesh(new THREE.LatheGeometry(prof, 40, 0, Math.PI), mMetal(METAL)); shell.material.side = THREE.DoubleSide; g.add(shell);
        const pts = prof.map(p => new THREE.Vector2(p.x, p.y)).concat(prof.slice().reverse().map(p => new THREE.Vector2(-p.x, p.y)));
        const fg = new THREE.ShapeGeometry(new THREE.Shape(pts)); fg.rotateY(-Math.PI / 2);
        face = new THREE.Mesh(fg, mMetal(tint(METAL, '#5c6670', 0.35), { rough: 0.90, metalness: 0.10, env: 0.15 })); face.material.side = THREE.DoubleSide; g.add(face);
      }
      shell.visible = face.visible = !sep;
      const rn = neckR(0, nk), rc = CC_RC * smooth(0.45, 0.65, u), M = new THREE.Matrix4();
      VOIDS.forEach((o, i) => {
        let s = 0.02 + 0.1 * o.s * smooth(o.tb, 0.5, u);
        if (u < o.tb) s = 0;
        const zz = o.z * rn, inCrack = Math.abs(zz) < rc + 0.05 && Math.abs(o.y) < 0.3;
        if (inCrack || sep) s = 0;
        M.makeScale(0.01, s * 1.7, s); M.setPosition(-0.012, o.y, zz); voidM.setMatrixAt(i, M);
      });
      voidM.instanceMatrix.needsUpdate = true; voidM.visible = !sep;
      crack.visible = rc > 0.01 && !sep; crack.position.set(-0.014, 0, 0); crack.scale.set(0.01, 0.045, rc);
      const lp = smooth(0.65, 0.84, u);
      lips.forEach((m, i) => {
        const sgn = i ? 1 : -1, a = V3(-0.016, 0, sgn * CC_RC), b = V3(-0.016, CC_H * lp, sgn * (CC_RC + (CC_RN - CC_RC) * lp)), d = b.clone().sub(a), L = d.length();
        m.visible = lp > 0.01 && !sep; if (!m.visible) return;
        m.position.copy(a).addScaledVector(d, 0.5); m.scale.set(0.035, L, 0.035); m.quaternion.setFromUnitVectors(UP, d.normalize());
      });
      const gap = 0.9 * smooth(0.86, 1, u);
      pieces.forEach((m, i) => { m.visible = sep; m.position.y = i ? gap : -gap; });
      v.dirty = true;
    }

    function buildBrit() {
      kit.reset();
      latt = new THREE.Group(); v.root.add(latt);
      // cleavage traces inside each grain on the front face
      for (let k = 0; k < 4; k++) {
        const pts = [], s = SLOPE[k], poly = grainPoly(k, true).concat(grainPoly(k, false));
        const inG = (x, z) => x >= (k === 0 ? -BX : gbX(k - 1, z)) + 0.04 && x <= (k === 3 ? BX : gbX(k, z)) - 0.04 && Math.abs(z) < BZ - 0.04;
        for (let c = -2.4; c <= 2.4; c += 0.34) {
          let prev = null;
          for (let x = -BX; x <= BX; x += 0.04) { const z = c + s * x, ok = inG(x, z); if (ok && prev) pts.push(V3(prev[0], -W / 2 - 0.012, prev[1]), V3(x, -W / 2 - 0.012, z)); prev = ok ? [x, z] : null; }
        }
        void poly;
        latt.add(new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color: COL.plane, transparent: true, opacity: 0.35 })));
      }
      // dislocations (⊥) gliding on a slip plane in grain 0 toward boundary 0
      disl = Array.from({ length: 6 }, () => { const grp = new THREE.Group(); const mat = mStd(T.hi); rod(grp, V3(-0.16, 0, 0), V3(0.16, 0, 0), 0.03, mat); rod(grp, V3(0, 0, 0), V3(0, 0, 0.28), 0.03, mat); v.root.add(grp); return grp; });
    }
    function updBrit(u) {
      kit.begin();
      const sep = smooth(0.84, 1, u) * 0.7, front = smooth(0.42, 0.82, u);
      for (let k = 0; k < 4; k++) {
        const c = tint(METAL, '#4a535d', 0.04 + 0.12 * k);
        kit.D('gu' + k, grainPoly(k, true).map(q => [q[0], q[1] + sep]), c, { metal: true });
        kit.D('gl' + k, grainPoly(k, false), c, { metal: true });
      }
      // grain boundaries on the front face
      GB.forEach((b, k) => {
        const zs = [-BZ, crackZ(gbX(k, 0)), BZ];
        kit.D('gbl' + k, [[gbX(k, -BZ) - 0.025, -BZ], [gbX(k, -BZ) + 0.025, -BZ], [gbX(k, zs[1]) + 0.025, zs[1]], [gbX(k, zs[1]) - 0.025, zs[1]]], COL.plane, { d: W + 0.03 });
        kit.D('gbu' + k, [[gbX(k, zs[1]) - 0.025, zs[1] + sep], [gbX(k, zs[1]) + 0.025, zs[1] + sep], [gbX(k, BZ) + 0.025, BZ + sep], [gbX(k, BZ) - 0.025, BZ + sep]], COL.plane, { d: W + 0.03 });
      });
      // microcrack at the head of the pile-up, then the cleavage crack running both ways
      const x0 = PATH[1][0], mc = smooth(0.3, 0.42, u);
      if (u < 0.84) {
        const xl = x0 - (x0 + BX) * front - 0.35 * mc, xr = x0 + (BX - x0) * front + 0.25 * mc;
        if (mc > 0.01) {
          const pts = [], N = 60;
          for (let i = 0; i <= N; i++) { const x = xl + (xr - xl) * i / N; pts.push([x, crackZ(x) + 0.05]); }
          for (let i = N; i >= 0; i--) { const x = xl + (xr - xl) * i / N; pts.push([x, crackZ(x) - 0.05]); }
          kit.D('ck', pts, T.ink, { d: W + 0.04 });
        }
      }
      // load arrows
      [-1, 1].forEach(s => kit.arrowD('ld' + s, 0, s * (BZ + 0.25 + (s > 0 ? sep : 0)), 0, s * (BZ + 1.3 + (s > 0 ? sep : 0)), COL.body));
      kit.end();
      latt.visible = u < 0.84;
      // pile-up: dislocations stack against boundary 0, closer together near the head
      const ang = Math.atan2(1, 1.25), dir = [Math.cos(ang), Math.sin(ang)], head = [x0 - 0.12 * dir[0], PATH[1][1] - 0.12 * dir[1]];
      disl.forEach((grp, i) => {
        const target = 0.09 * i * i + 0.12 * i, start = 3.2 + 0.5 * i, s = start + (target - start) * smooth(0.02 + 0.03 * i, 0.3, u);
        grp.position.set(head[0] - dir[0] * s, -W / 2 - 0.03, head[1] - dir[1] * s); grp.rotation.set(0, -ang, 0);
        grp.visible = u < 0.84 && s < 3.6;
      });
    }

    function legend() {
      $('#fr-legend').innerHTML = mode === 'duct'
        ? tx('<span><i class="sq" style="background:var(--c-metal)"></i>Bar (cut face lighter)</span><span><i style="background:var(--hi)"></i>Voids · fibrous fracture</span><span><i class="sq" style="background:var(--ink)"></i>Crack and shear lip</span>', '<span><i class="sq" style="background:var(--c-metal)"></i>圓棒（剖面較淺）</span><span><i style="background:var(--hi)"></i>孔洞・纖維狀斷面</span><span><i class="sq" style="background:var(--ink)"></i>裂紋與剪切唇</span>')
        : tx('<span><i class="sq" style="background:var(--c-metal)"></i>Grains</span><span><i class="sq" style="background:var(--c-plane)"></i>Grain boundaries · cleavage planes</span><span><i class="sq" style="background:var(--hi)"></i>Dislocations ⊥</span><span><i class="sq" style="background:var(--ink)"></i>Crack</span><span><i style="background:var(--c-body)"></i>Load</span>', '<span><i class="sq" style="background:var(--c-metal)"></i>晶粒</span><span><i class="sq" style="background:var(--c-plane)"></i>晶界・劈裂面</span><span><i class="sq" style="background:var(--hi)"></i>差排 ⊥</span><span><i class="sq" style="background:var(--ink)"></i>裂紋</span><span><i style="background:var(--c-body)"></i>負載</span>');
    }
    const STAGES = {
      duct: [[0, 'Necking', '頸縮', 'Past the maximum load, deformation concentrates in one spot and the bar thins there.', '過了最大負載，變形集中在一處，那裡開始變細。'],
        [0.2, 'Voids nucleate', '孔洞成核', 'Inside the neck, where the stress state is most tensile, small cavities open, usually at inclusions or second-phase particles. They stretch along the load as they grow.', '頸縮內部受拉最嚴重，小孔洞在這裡打開，通常長在夾雜物或第二相顆粒上。孔洞一邊長大、一邊沿負載方向被拉長。'],
        [0.45, 'Voids coalesce', '孔洞合併', 'Neighbouring voids join, forming a crack across the middle of the bar, perpendicular to the stress. It spreads outward slowly.', '相鄰的孔洞連起來，在棒子中央形成垂直於應力的裂紋，慢慢往外擴展。'],
        [0.65, '45° shear lip', '45° 剪切唇', 'Near the surface the crack turns to 45°, the plane of maximum shear stress, and the remaining ring shears off.', '快到表面時，裂紋轉向 45°，也就是剪應力最大的面，剩下的外圈被剪斷。'],
        [0.86, 'Cup and cone', '杯與錐', 'The two halves separate: a cup with a raised rim and a cone. The flat centre is dull and fibrous; the rim is smooth.', '兩半分開：一邊是有凸起外緣的杯，另一邊是錐。中央平坦、暗而呈纖維狀；外緣光滑。']],
      brit: [[0, 'Dislocations pile up', '差排堆積', 'Dislocations glide along a slip plane until a grain boundary stops them. Those behind push forward, so they bunch up closest at the head.', '差排沿滑移面移動，直到被晶界擋住。後面的繼續往前推，所以越靠前端排得越密。'],
        [0.3, 'Microcrack nucleates', '微裂紋成核', 'The stress at the head of the pile-up is many times the applied stress. Where the dislocations are blocked, it pries the boundary open into a microcrack.', '堆積前端的應力是外加應力的好幾倍。差排被擋住的地方，這股應力把晶界撬開成一條微裂紋。'],
        [0.42, 'Cleavage', '劈裂', 'The microcrack runs across the grains along flat cleavage planes, changing direction at each boundary. Almost no plastic deformation, so little energy is absorbed.', '微裂紋沿平整的劈裂面穿過晶粒，每過一個晶界就換一次方向。幾乎沒有塑性變形，吸收的能量很少。'],
        [0.84, 'Separation', '分離', 'The block splits with no neck. The facets reflect light, which is why a brittle fracture looks flat and shiny.', '塊材沒有頸縮就分開了。各個晶面會反光，所以脆性斷口看起來平整、發亮。']]
    };
    function text(u, force) {
      const list = STAGES[mode]; let i = 0; while (i + 1 < list.length && u >= list[i + 1][0]) i++;
      const key = mode + i + LANG; if (!force && key === shown) return; shown = key;
      const s = list[i];
      info.innerHTML = `<p><b>${list.length > 1 ? `${i + 1}/${list.length} · ` : ''}${tx(s[1], s[2])}</b></p><p>${tx(s[3], s[4])}</p>`;
    }
    v.rebuild = () => { v.clear(); kit.reset(); if (mode === 'duct') buildDuct(); else buildBrit(); update(); };
    function update() { if (!v.radius) return; if (mode === 'duct') updDuct(st.u); else updBrit(st.u); text(st.u); }
    const st = timeline(v, { play: '#fr-play', u: '#fr-u' }, () => (mode === 'duct' ? 11 : 10), update);
    seg($('#fr-m'), m => { mode = m; st.u = REDUCED ? 0.92 : 0; shown = ''; v.rebuild(); v.frame(V3(0, 0, 0), mode === 'duct' ? 4.6 : 5.2, mode === 'duct' ? [-1, -0.55, 0.35] : [0.15, -1, 0.3]); legend(); st.sync(); text(st.u, true); });
    v.lazy(() => { v.rebuild(); v.frame(V3(0, 0, 0), mode === 'duct' ? 4.6 : 5.2, mode === 'duct' ? [-1, -0.55, 0.35] : [0.15, -1, 0.3]); update(); });
    legend(); text(st.u, true);
    onLang(() => { legend(); text(st.u, true); });
  }

  /* =====================================================================
     02 Impact test and DBTT (2D)
     ===================================================================== */
  function secDBTT() {
    const tS = $('#db-T'), info = $('#db-info'); let mat = 'bcc';
    const sig = (T, t0, w) => 1 / (1 + Math.exp(-(T - t0) / w));
    const E = {
      bcc: T => 0.06 + 0.86 * sig(T, 32, 8),
      fcc: T => 0.74 + 0.12 * (T + 60) / 160,
      hs: T => 0.1 + 0.16 * sig(T, 5, 35)
    };
    const NAME = { bcc: ['Low-strength BCC steel', '低強度 BCC 鋼'], fcc: ['Low-strength FCC / HCP metal', '低強度 FCC／HCP 金屬'], hs: ['High-strength material', '高強度材料'] };
    function paint(x, W, H) {
      blank(x, W, H);
      const narrow = W < 560, T0 = +tS.value, e = E[mat](T0);
      // pendulum
      const pw = narrow ? W : W * 0.4, ph = narrow ? H * 0.46 : H, cx = pw / 2, th0 = 115 * D2R;
      const Lp = Math.min(pw * 0.36, (ph - 96) / (1 - Math.cos(th0))), py = 16 - Lp * Math.cos(th0);
      const h = Lp * (1 - Math.cos(th0)), hp = h * (1 - e), th1 = Math.acos(clamp(1 - hp / Lp, -1, 1));
      const bob = th => [cx + Lp * Math.sin(th), py + Lp * Math.cos(th)], bot = py + Lp;
      x.strokeStyle = T.line; x.setLineDash([3, 3]); x.beginPath(); x.arc(cx, py, Lp, Math.PI / 2 - th1, Math.PI / 2 + th0); x.stroke(); x.setLineDash([]);
      const p0 = bob(-th0), p1 = bob(th1);
      x.strokeStyle = T.muted; x.globalAlpha = 0.45; x.lineWidth = 2; x.beginPath(); x.moveTo(cx, py); x.lineTo(...p0); x.stroke(); x.fillStyle = COL.body; x.beginPath(); x.arc(...p0, 9, 0, 7); x.fill(); x.globalAlpha = 1;
      x.strokeStyle = T.ink; x.beginPath(); x.moveTo(cx, py); x.lineTo(...p1); x.stroke(); x.fillStyle = COL.body; x.beginPath(); x.arc(...p1, 10, 0, 7); x.fill();
      x.fillStyle = T.ink; x.beginPath(); x.arc(cx, py, 3.5, 0, 7); x.fill();
      // specimen at the bottom: broken pieces
      x.fillStyle = '#8E98A4'; x.fillRect(cx - 18, bot + 10, 14, 7); x.fillRect(cx + 4, bot + 10, 14, 7);
      x.strokeStyle = e > 0.5 ? T.hi : T.ink; x.lineWidth = 1.5; x.beginPath(); x.moveTo(cx - 4, bot + 10); x.lineTo(cx - 2, bot + 17); x.moveTo(cx + 4, bot + 10); x.lineTo(cx + 2, bot + 17); x.stroke();
      // height marks
      const xs = cx - Lp - 24, xe = cx + Lp + 18;
      x.strokeStyle = T.muted; x.lineWidth = 1; x.font = MFONT(500, 11); x.fillStyle = T.muted;
      [[p0[1], 'h', xs], [p1[1], "h′", xe]].forEach(([yy, s, xx]) => { x.setLineDash([2, 3]); x.beginPath(); x.moveTo(xx - 6, yy); x.lineTo(cx, yy); x.stroke(); x.setLineDash([]); x.beginPath(); x.moveTo(xx, yy); x.lineTo(xx, bot); x.stroke(); x.textAlign = 'center'; x.fillText(s, xx + (xx < cx ? -9 : 9), (yy + bot) / 2); });
      x.beginPath(); x.moveTo(xs - 6, bot); x.lineTo(xe + 6, bot); x.stroke();
      // energy bar
      const bx = cx - 70, by = Math.min(bot + 34, ph - 26), bw = 140;
      x.fillStyle = T.grid; x.fillRect(bx, by, bw, 9); x.fillStyle = COL.body; x.fillRect(bx, by, bw * e, 9);
      x.font = FONT(500, 11); x.fillStyle = T.ink; x.textAlign = 'center'; x.fillText(tx(`absorbed ${(e * 100).toFixed(0)}% of Mgh`, `吸收 Mgh 的 ${(e * 100).toFixed(0)}%`), cx, by + 23);
      // energy–temperature plot
      const ox = narrow ? 0 : pw, oy = narrow ? ph : 0, ow = narrow ? W : W - pw, oh = narrow ? H - ph : H;
      const box = [ox + 52, oy + 18, ox + ow - 14, oy + oh - 42];
      const { X, Y } = frame2d(x, box, [-60, 100], [0, 1.05], { xt: [-60, -40, -20, 0, 20, 40, 60, 80, 100].map(t => [t, String(t)]), yt: [[0, '0'], [0.5, '0.5'], [1, '1']], xl: tx('Temperature (°C)', '溫度（°C）'), yl: tx('Absorbed energy ÷ Mgh', '吸收能量 ÷ Mgh'), ylOff: 36 });
      [['fcc', 1], ['bcc', 0], ['hs', 2]].forEach(([k]) => {
        x.strokeStyle = k === mat ? COL.corner : T.muted; x.globalAlpha = k === mat ? 1 : 0.5; x.lineWidth = k === mat ? 2.6 : 1.5; x.beginPath();
        for (let T1 = -60; T1 <= 100; T1 += 1) { const px = X(T1), py2 = Y(E[k](T1)); T1 === -60 ? x.moveTo(px, py2) : x.lineTo(px, py2); }
        x.stroke(); x.globalAlpha = 1;
      });
      x.font = FONT(500, 10); x.fillStyle = T.muted; x.textAlign = 'left';
      x.fillText(tx('FCC, HCP', 'FCC、HCP'), X(-56), Y(E.fcc(-56)) - 7); x.fillText(tx('BCC steel', 'BCC 鋼'), X(58), Y(E.bcc(58)) + 15); x.textAlign = 'right'; x.fillText(tx('high strength', '高強度'), X(98), Y(E.hs(98)) - 7); x.textAlign = 'left';
      if (mat === 'bcc') { x.setLineDash([4, 3]); x.strokeStyle = T.ink; x.lineWidth = 1; x.beginPath(); x.moveTo(X(32), Y(0)); x.lineTo(X(32), Y(1.02)); x.stroke(); x.setLineDash([]); x.fillStyle = T.ink; x.textAlign = 'left'; x.fillText('DBTT 32 °C', X(32) + 4, Y(0.98)); x.fillText(tx('upper shelf', '上平台'), X(70), Y(0.96) + 16); x.fillText(tx('lower shelf', '下平台'), X(-55), Y(0.06) - 6); }
      x.strokeStyle = COL.corner; x.globalAlpha = 0.6; x.setLineDash([2, 3]); x.beginPath(); x.moveTo(X(-2), Y(0)); x.lineTo(X(-2), Y(1.02)); x.stroke(); x.setLineDash([]); x.globalAlpha = 1;
      x.fillStyle = COL.corner; x.textAlign = 'right'; x.fillText(tx('seawater −2 °C', '海水 −2 °C'), X(-2) - 4, Y(0.62));
      x.fillStyle = T.hi; x.beginPath(); x.arc(X(T0), Y(e), 5.5, 0, 7); x.fill();
    }
    function text() {
      const T0 = +tS.value, e = E[mat](T0), duct = e > 0.5;
      $('#db-T-v').textContent = `${String(T0).replace('-', '−')} °C`;
      info.innerHTML = tx(`<dl class="stats"><dt>Material</dt><dd>${NAME[mat][0]}</dd><dt>Absorbed energy</dt><dd>${(e * 100).toFixed(0)}% of Mgh, h′ = ${((1 - e) * 100).toFixed(0)}% of h</dd><dt>Fracture</dt><dd>${duct ? 'ductile: fibrous, with shear lips' : 'brittle: flat, crystalline facets'}</dd></dl>${mat === 'bcc' && T0 < 32 ? '<p>Below the DBTT: a hull plate like this one breaks like glass when struck.</p>' : ''}`,
        `<dl class="stats"><dt>材料</dt><dd>${NAME[mat][1]}</dd><dt>吸收能量</dt><dd>Mgh 的 ${(e * 100).toFixed(0)}%，h′ = h 的 ${((1 - e) * 100).toFixed(0)}%</dd><dt>斷口</dt><dd>${duct ? '延性：纖維狀，有剪切唇' : '脆性：平整、晶面狀'}</dd></dl>${mat === 'bcc' && T0 < 32 ? '<p>低於 DBTT：這樣的船殼鋼板一受撞擊，就像玻璃一樣碎開。</p>' : ''}`);
    }
    const draw = canvas2d($('#db-cv'), paint);
    seg($('#db-m'), m => { mat = m; draw(); text(); });
    tS.addEventListener('input', () => { draw(); text(); });
    text(); onLang(text);
    return () => draw();
  }

  /* =====================================================================
     01-1 Fracture surfaces: side view, end-on view, stress at the crack front (2D)
     ===================================================================== */
  function secFS() {
    const uS = $('#fs-u'), info = $('#fs-info'); let mode = 'duct';
    const LIP0 = 0.7, RC = 0.62, NK = 0.38;
    const VOIDS = (() => { const r = rng(7301), out = []; for (let i = 0; i < 46; i++) out.push([r() * 2 - 1, (r() * 2 - 1) * 0.22, 0.5 + r()]); return out; })();
    const DIMP = (() => { const r = rng(7302), out = []; for (let i = 0; i < 70; i++) { const a = r() * 2 * Math.PI, d = Math.sqrt(r()); out.push([d * Math.cos(a), d * Math.sin(a)]); } return out; })();
    // Where the crack front is, as a radial fraction of the neck radius, and how far the lip has run
    function st(u) {
      if (mode === 'brit') return { front: u };
      const core = Math.min(u / LIP0, 1) * RC, lip = clamp((u - LIP0) / (1 - LIP0), 0, 1);
      return { core, lip, rf: lip > 0 ? RC + lip * (1 - RC) : core };
    }
    function caption(x, s, px, py) { x.font = FONT(600, 11); x.fillStyle = T.muted; x.textAlign = 'center'; x.fillText(s, px, py); }
    function side(x, ax, ay, aw, ah, u) {
      const cx = ax + aw / 2, cy = ay + ah / 2 + 8, R0 = Math.min(aw * 0.27, ah * 0.2), Hh = ah / 2 - 30, gap = smooth(0.93, 1, u) * 10;
      caption(x, tx('Side view, cut through the axis', '側視，沿軸剖開'), cx, ay + 16);
      const s = st(u);
      if (mode === 'duct') {
        const w = R0 * 0.9, r = z => R0 * (1 - NK * Math.exp(-((z / w) ** 2))), Rn = r(0);
        // full lip: from (RC·Rn, 0) at 45° up to where it meets the surface
        let L = (1 - RC) * Rn; for (let i = 0; i < 30; i++) L = r(L) - RC * Rn;
        const lipEnd = RC * Rn + L;
        const outline = sgn => { const pts = []; for (let i = 0; i <= 60; i++) { const z = -Hh + 2 * Hh * i / 60; pts.push([sgn * r(z), z]); } return pts; };
        const P = (px, pz, dz = 0) => [cx + px, cy - pz - dz];
        const fill = (pts, dz) => { x.beginPath(); pts.forEach((p, i) => { const q = P(p[0], p[1], dz); i ? x.lineTo(...q) : x.moveTo(...q); }); x.closePath(); x.fillStyle = METAL; x.fill(); x.strokeStyle = T.line; x.lineWidth = 1; x.stroke(); };
        if (gap > 0.3) {
          const path = [[-lipEnd, L], [-RC * Rn, 0], [RC * Rn, 0], [lipEnd, L]];
          const top = outline(1).filter(p => p[1] > L), lft = outline(-1).filter(p => p[1] > L).reverse();
          fill([...path, ...top, ...lft], gap / 2);
          const botR = outline(1).filter(p => p[1] < L).reverse(), botL = outline(-1).filter(p => p[1] < L);
          fill([...botL, ...path, ...botR], -gap / 2);
        } else {
          fill([...outline(1), ...outline(-1).reverse()], 0);
        }
        // voids ahead of the front
        if (s.lip < 1) VOIDS.forEach(([vx, vz, k]) => {
          const ax2 = Math.abs(vx) * RC * Rn * 1.15, d = ax2 / Rn - s.core;
          if (d < 0 || d > 0.28 || s.lip > 0) return;
          const rad = (1.2 + 2.6 * (1 - d / 0.28)) * k; const q = P(Math.sign(vx) * ax2, vz * Rn);
          x.fillStyle = T.hi; x.globalAlpha = 0.85; x.beginPath(); x.arc(q[0], q[1], rad, 0, 7); x.fill(); x.globalAlpha = 1;
        });
        // fibrous flat centre (zig-zag) and the 45° lips
        const core = s.core * Rn, zz = gap / 2;
        [zz, -zz].forEach((dz, j) => {
          if (gap < 0.3 && j) return;
          x.strokeStyle = T.hi; x.lineWidth = 2.6; x.beginPath();
          for (let i = 0; i <= 24; i++) { const px = -core + 2 * core * i / 24, q = P(px, (i % 2 ? 1.6 : -1.6) * (core > 2 ? 1 : 0), dz); i ? x.lineTo(...q) : x.moveTo(...q); }
          x.stroke();
          if (s.lip > 0) {
            x.strokeStyle = COL.plane; x.lineWidth = 2.6; x.beginPath();
            [-1, 1].forEach(sg => { const a = P(sg * RC * Rn, 0, dz), b = P(sg * (RC * Rn + s.lip * L), s.lip * L, dz); x.moveTo(...a); x.lineTo(...b); });
            x.stroke();
          }
        });
        // load arrows
        arrow2d(x, cx, cy - Hh - 2 - gap / 2, cx, cy - Hh - 22 - gap / 2, COL.body, 2.2); arrow2d(x, cx, cy + Hh + 2 + gap / 2, cx, cy + Hh + 22 + gap / 2, COL.body, 2.2);
        // element marker at the crack front (right side)
        const fx = s.lip > 0 ? RC * Rn + s.lip * L : core, fz = s.lip > 0 ? s.lip * L : 0, q = P(fx, fz);
        if (u < 0.97) { x.strokeStyle = COL.body; x.lineWidth = 1.6; x.strokeRect(q[0] - 5, q[1] - 5, 10, 10); }
        x.font = FONT(500, 10); x.fillStyle = T.muted; x.textAlign = 'left'; x.fillText(tx('neck', '頸縮'), cx + R0 + 4, cy + 4);
        if (u > 0.97) { x.fillStyle = T.ink; x.textAlign = 'center'; x.fillText(tx('cone', '錐'), cx, cy - Hh * 0.45); x.fillText(tx('cup', '杯'), cx, cy + Hh * 0.45); }
      } else {
        const R = R0 * 0.8, P = (px, pz, dz = 0) => [cx + px, cy - pz - dz];
        const rect = (z0, z1, dz) => { const a = P(-R, z1, dz), b = P(R, z0, dz); x.fillStyle = METAL; x.fillRect(a[0], a[1], b[0] - a[0], b[1] - a[1]); x.strokeStyle = T.line; x.lineWidth = 1; x.strokeRect(a[0], a[1], b[0] - a[0], b[1] - a[1]); };
        if (gap > 0.3) { rect(0, Hh, gap / 2); rect(-Hh, 0, -gap / 2); } else rect(-Hh, Hh, 0);
        // surface notch at the origin
        const n0 = P(-R, 0); x.fillStyle = T.stage; x.beginPath(); x.moveTo(n0[0] - 1, n0[1] - 6); x.lineTo(n0[0] + 9, n0[1]); x.lineTo(n0[0] - 1, n0[1] + 6); x.closePath(); x.fill();
        const fx = -R + 9 + (2 * R - 9) * s.front;
        [gap / 2, -gap / 2].forEach((dz, j) => { if (gap < 0.3 && j) return; x.strokeStyle = T.hi; x.lineWidth = 2.4; x.beginPath(); x.moveTo(...P(-R + 9, 0, dz)); x.lineTo(...P(gap > 0.3 ? R : fx, 0, dz)); x.stroke(); });
        arrow2d(x, cx, cy - Hh - 2 - gap / 2, cx, cy - Hh - 22 - gap / 2, COL.body, 2.2); arrow2d(x, cx, cy + Hh + 2 + gap / 2, cx, cy + Hh + 22 + gap / 2, COL.body, 2.2);
        if (u < 0.97) { const q = P(fx, 0); x.strokeStyle = COL.body; x.lineWidth = 1.6; x.strokeRect(q[0] - 5, q[1] - 5, 10, 10); }
        x.font = FONT(500, 10); x.fillStyle = T.muted; x.textAlign = 'right'; x.fillText(tx('notch', '缺口'), n0[0] - 4, n0[1] + 4);
        x.textAlign = 'left'; x.fillText(tx('no neck', '沒有頸縮'), cx + R + 4, cy - Hh * 0.6);
      }
    }
    function endOn(x, bx, by, bw, bh, u) {
      const cx = bx + bw / 2, cy = by + bh / 2 + 6, Rd = Math.min(bw * 0.3, bh * 0.3), s = st(u);
      caption(x, tx('End-on view of the fracture', '斷面正視'), cx, by + 16);
      x.fillStyle = METAL; x.beginPath(); x.arc(cx, cy, Rd, 0, 7); x.fill(); x.strokeStyle = T.line; x.lineWidth = 1; x.stroke();
      x.font = FONT(500, 10); x.textAlign = 'center';
      if (mode === 'duct') {
        if (s.lip > 0) { x.fillStyle = COL.plane; x.globalAlpha = 0.45; x.beginPath(); x.arc(cx, cy, RC * Rd + s.lip * (1 - RC) * Rd, 0, 2 * Math.PI); x.moveTo(cx + RC * Rd, cy); x.arc(cx, cy, RC * Rd, 2 * Math.PI, 0, true); x.fill(); x.globalAlpha = 1; }
        const rc = s.core * Rd; x.fillStyle = T.hi; x.globalAlpha = 0.32; x.beginPath(); x.arc(cx, cy, rc, 0, 7); x.fill(); x.globalAlpha = 1;
        x.fillStyle = T.hi; DIMP.forEach(([dx, dy]) => { if (Math.hypot(dx, dy) * RC < s.core - 0.02) { x.beginPath(); x.arc(cx + dx * RC * Rd, cy + dy * RC * Rd, 1.3, 0, 7); x.fill(); } });
        x.fillStyle = T.ink;
        if (s.core > 0.25) x.fillText(tx('fibrous, 90°', '纖維狀，90°'), cx, cy + 4);
        if (s.lip > 0.5) { x.fillStyle = COL.plane; x.fillText(tx('45° shear lip', '45° 剪切唇'), cx, cy + Rd + 15); }
      } else {
        const ox = cx - Rd, d = 2 * Rd * s.front;
        x.save(); x.beginPath(); x.arc(cx, cy, Rd, 0, 7); x.clip();
        x.fillStyle = T.hi; x.globalAlpha = 0.18; x.beginPath(); x.arc(ox, cy, d, 0, 7); x.fill(); x.globalAlpha = 1;
        x.strokeStyle = T.hi; x.lineWidth = 1; x.setLineDash([3, 3]);
        for (let k = -5; k <= 5; k++) { const a = k * 13 * D2R; x.beginPath(); x.moveTo(ox, cy); x.lineTo(ox + d * Math.cos(a), cy + d * Math.sin(a)); x.stroke(); }
        x.setLineDash([]);
        if (s.front < 0.97) { x.strokeStyle = T.hi; x.lineWidth = 2; x.beginPath(); x.arc(ox, cy, d, -Math.PI / 2, Math.PI / 2); x.stroke(); }
        x.restore();
        x.fillStyle = T.hi; x.beginPath(); x.arc(ox, cy, 4, 0, 7); x.fill();
        x.fillStyle = T.ink; x.textAlign = 'center'; x.fillText(tx('origin', '起點'), ox, cy - 9);
        if (s.front > 0.45) x.fillText(tx('chevrons point back to it', '人字紋指回起點'), cx, cy + Rd + 15);
      }
    }
    function element(x, ex, ey, ew, eh, u) {
      const cx = ex + ew / 2, cy = ey + eh / 2 + 2, sz = Math.min(ew, eh) * 0.3, s = st(u);
      caption(x, tx('Stress at the crack front', '裂紋前端的應力'), cx, ey + 16);
      if (u >= 0.97) { x.font = FONT(500, 11); x.fillStyle = T.muted; x.textAlign = 'center'; x.fillText(tx('broken through', '已經斷開'), cx, cy); return; }
      x.fillStyle = METAL; x.fillRect(cx - sz / 2, cy - sz / 2, sz, sz); x.strokeStyle = T.line; x.lineWidth = 1; x.strokeRect(cx - sz / 2, cy - sz / 2, sz, sz);
      const La = sz * 0.55;
      arrow2d(x, cx, cy - sz / 2 - 3, cx, cy - sz / 2 - 3 - La, COL.body, 2.2); arrow2d(x, cx, cy + sz / 2 + 3, cx, cy + sz / 2 + 3 + La, COL.body, 2.2);
      x.font = FONT(500, 10); x.fillStyle = COL.body; x.textAlign = 'left'; x.fillText('σ', cx + 6, cy - sz / 2 - La * 0.6);
      let line;
      if (mode === 'duct') {
        const f = 1 - s.rf * s.rf, Lr = La * 0.75 * f;
        if (Lr > 3) { arrow2d(x, cx + sz / 2 + 3, cy, cx + sz / 2 + 3 + Lr, cy, COL.body, 1.8); arrow2d(x, cx - sz / 2 - 3, cy, cx - sz / 2 - 3 - Lr, cy, COL.body, 1.8); x.fillStyle = COL.body; x.textAlign = 'left'; x.fillText('σ_r', cx + sz / 2 + 4, cy - 6); }
        x.strokeStyle = COL.plane; x.lineWidth = 2; x.globalAlpha = 0.25 + 0.75 * (1 - f); x.setLineDash([4, 3]); x.beginPath(); x.moveTo(cx - sz / 2, cy + sz / 2); x.lineTo(cx + sz / 2, cy - sz / 2); x.stroke(); x.setLineDash([]); x.globalAlpha = 1;
        line = f > 0.35 ? [tx('triaxial tension:', '三軸拉應力：'), tx('shear held back, voids open', '剪切被擋住，孔洞張開')] : [tx('near the free surface: σ_r → 0', '靠近自由表面：σ_r → 0'), tx('τ_max = σ/2 on the 45° plane', '45° 面上 τ_max = σ/2')];
      } else {
        x.strokeStyle = T.hi; x.lineWidth = 2.4; x.beginPath(); x.moveTo(cx - sz / 2, cy); x.lineTo(cx + sz * 0.1, cy); x.stroke();
        line = [tx('no slip: σ climbs to the', '沒有滑移：σ 一路升到'), tx('cohesive strength, bonds snap at 90°', '結合強度，鍵結在 90° 斷開')];
      }
      x.font = FONT(500, 10); x.fillStyle = T.ink; x.textAlign = 'center';
      line.forEach((l, i) => x.fillText(l, cx, cy + sz / 2 + La + 20 + i * 13));
    }
    function paint(x, W, H) {
      blank(x, W, H); const u = +uS.value, narrow = W < 560;
      if (narrow) { side(x, 0, 0, W, H * 0.56, u); endOn(x, 0, H * 0.56, W * 0.5, H * 0.44, u); element(x, W * 0.5, H * 0.56, W * 0.5, H * 0.44, u); }
      else { side(x, 0, 0, W * 0.36, H, u); endOn(x, W * 0.36, 0, W * 0.3, H, u); element(x, W * 0.66, 0, W * 0.34, H, u); }
    }
    function text() {
      const u = +uS.value, s = st(u); $('#fs-u-v').textContent = `${Math.round(u * 100)}%`;
      let m;
      if (mode === 'duct') m = u >= 0.97 ? ['The bar has come apart: a cup on one half, a cone on the other. The neck stretched both halves, so they no longer fit back together.', '圓棒斷成兩半：一半是杯，一半是錐。頸縮把兩半都拉長了，所以拼不回去。']
        : s.lip > 0 ? ['The crack has reached the thin outer ring. The free surface removes the radial stress, the stress becomes uniaxial, and the ring shears off along 45° planes, where τ<sub>max</sub> = σ/2.', '裂紋到了外圈薄環。自由表面讓徑向應力消失，應力變成單軸，外環沿 τ<sub>max</sub> = σ/2 的 45° 面剪斷。']
        : ['Inside the neck the metal is held in triaxial tension, which holds back shear slip. Voids open at inclusions, grow and link into a central crack that spreads at 90° to the load, leaving a rough, fibrous surface.', '頸縮內部處於三軸拉應力，剪切滑移被擋住。孔洞在夾雜物上張開、長大、連成中央裂紋，垂直於負載（90°）擴展，留下粗糙、纖維狀的斷面。'];
      else m = u >= 0.97 ? ['Flat, bright, granular surface with chevrons pointing back to the notch. No neck and no shear lip, so the halves fit cleanly back together.', '平整、明亮、顆粒狀的斷面，人字紋指回缺口。沒有頸縮、沒有剪切唇，兩半可以完整拼回去。']
        : u < 0.15 ? ['The crack starts at the surface notch, where stress concentrates. Dislocations hardly move, so nothing blunts it.', '裂紋從集中應力的表面缺口起頭。差排幾乎走不動，沒有東西讓它變鈍。']
        : ['The crack slices straight across at 90° to the load, snapping bonds along cleavage planes. It runs fast and gives little warning; the chevrons it leaves point back to where it started.', '裂紋以 90° 直直切過截面，沿劈裂面把鍵結扯斷。跑得快、事前幾乎沒有警訊；留下的人字紋指回起點。'];
      info.innerHTML = `<p>${tx(m[0], m[1])}</p>`;
    }
    const draw = canvas2d($('#fs-cv'), paint);
    seg($('#fs-m'), v => { mode = v; draw(); text(); });
    uS.addEventListener('input', () => { draw(); text(); });
    text(); onLang(text);
    return () => draw();
  }

  /* =====================================================================
     02-3 Yoffee diagram: σ_y(T) against σ_F (2D)
     ===================================================================== */
  function secYoffee() {
    const info = $('#yf-info'), tS = $('#yf-T'); let g = 'a', rate = 'slow', notch = 0;
    const SF = { s: 0.72, a: 0.52, l: 0.36 }, HP = { s: 0.05, a: 0, l: -0.04 }, NAME = { s: 'FS', a: 'FA', l: 'FL' };
    // grain size moves σ_y a little (Hall–Petch) and σ_F a lot, so finer grains still lower the DBTT
    const sy = (T0, r, k) => 0.16 + (r === 'fast' ? 0.12 : 0) + HP[k] + 0.8 * Math.exp(-T0 / 0.3);
    const sf = (k, n) => SF[k] - (n ? 0.12 : 0);
    const dbtt = (k, r, n) => { const q = (sf(k, n) - sy(1e9, r, k)) / 0.8; return q <= 0 ? Infinity : -0.3 * Math.log(q); };
    const REF = dbtt('a', 'slow', 0);
    function paint(x, W, H) {
      blank(x, W, H);
      const box = [40, 16, W - 44, H - 36], T0 = +tS.value;
      const { X, Y } = frame2d(x, box, [0, 1], [0, 1.05], { xt: [], yt: [], xl: tx('Temperature (cold → hot)', '溫度（冷 → 熱）'), yl: tx('Stress →', '應力 →'), ylOff: 18 });
      const D = dbtt(g, rate, notch), Dc = clamp(D, 0, 1), F = sf(g, notch);
      if (Dc > 0) { x.fillStyle = T.hi; x.globalAlpha = 0.07; x.fillRect(X(0), Y(1.05), X(Dc) - X(0), Y(0) - Y(1.05)); x.globalAlpha = 1; }
      x.font = FONT(600, 10); x.fillStyle = T.muted; x.textAlign = 'left';
      const bL = tx('brittle: cleaves first', '脆性：先劈裂'), dL = tx('ductile: yields first', '延性：先降伏');
      if (X(Dc) - X(0) > x.measureText(bL).width + 34) x.fillText(bL, X(0) + 4, Y(0.04));
      if (X(1) - X(Dc) > x.measureText(dL).width + 34) { x.textAlign = 'right'; x.fillText(dL, X(1) - 4, Y(0.04)); }
      // σ_F lines
      ['s', 'a', 'l'].forEach(k => {
        const v = sf(k, notch), ch = k === g;
        if (ch && notch) { x.strokeStyle = COL.body; x.globalAlpha = 0.35; x.setLineDash([2, 3]); x.lineWidth = 1.2; x.beginPath(); x.moveTo(X(0), Y(SF[k])); x.lineTo(X(1), Y(SF[k])); x.stroke(); x.setLineDash([]); x.globalAlpha = 1; arrow2d(x, X(0.9), Y(SF[k]) + 2, X(0.9), Y(v) - 2, COL.body, 1.4); }
        x.strokeStyle = ch ? COL.body : T.muted; x.lineWidth = ch ? 2.4 : 1.2; x.globalAlpha = ch ? 1 : 0.6; x.setLineDash(ch ? [] : [5, 4]);
        x.beginPath(); x.moveTo(X(0), Y(v)); x.lineTo(X(1), Y(v)); x.stroke(); x.setLineDash([]); x.globalAlpha = 1;
        x.font = MFONT(500, 10); x.fillStyle = ch ? COL.body : T.muted; x.textAlign = 'left'; x.fillText('σ_' + NAME[k], X(1) + 4, Y(v) - 2);
      });
      // σ_y(T)
      const curve = (r, k, c, w, a) => { x.strokeStyle = c; x.lineWidth = w; x.globalAlpha = a; x.beginPath(); for (let i = 0; i <= 200; i++) { const t = i / 200, yv = Math.min(sy(t, r, k), 1.05); i ? x.lineTo(X(t), Y(yv)) : x.moveTo(X(t), Y(yv)); } x.stroke(); x.globalAlpha = 1; };
      if (rate === 'fast' || g !== 'a') { const y0 = sy(0.8, 'slow', 'a'), y1 = sy(0.8, rate, g); x.setLineDash([2, 3]); curve('slow', 'a', COL.corner, 1.2, 0.45); x.setLineDash([]); if (Math.abs(Y(y1) - Y(y0)) > 6) arrow2d(x, X(0.8), Y(y0) + (y1 > y0 ? -2 : 2), X(0.8), Y(y1) + (y1 > y0 ? 2 : -2), COL.corner, 1.4); }
      curve(rate, g, COL.corner, 2.6, 1);
      x.font = MFONT(500, 10); x.fillStyle = COL.corner; x.textAlign = 'left'; x.fillText('σ_y', X(1) + 4, Y(sy(1, rate, g)) + 11);
      // plain-language names on the lines
      x.font = FONT(500, 10); x.fillStyle = COL.body; x.textAlign = 'right'; x.fillText(tx('σ_F: atomic planes split', 'σ_F：原子面被拉開'), X(1) - 4, Y(F) - 5); x.textAlign = 'left';
      const ly = Math.min(sy(0.05, rate, g), 1.0); x.fillStyle = COL.corner; x.fillText(tx('σ_y: dislocations start to glide (rises when cold)', 'σ_y：差排開始滑動（越冷越高）'), X(0.05) + 10, Y(ly) - 2);
      // DBTT
      if (isFinite(D) && D > 0 && D < 1) {
        x.strokeStyle = T.hi; x.setLineDash([4, 3]); x.lineWidth = 1.3; x.beginPath(); x.moveTo(X(D), Y(F)); x.lineTo(X(D), Y(0)); x.stroke(); x.setLineDash([]);
        x.fillStyle = T.hi; x.beginPath(); x.arc(X(D), Y(F), 5, 0, 7); x.fill();
        x.font = FONT(600, 11); x.textAlign = 'center'; x.fillText('DBTT', X(D), Y(0) - 6);
      }
      if (REF > 0 && REF < 1 && !(g === 'a' && rate === 'slow' && !notch)) { x.strokeStyle = T.muted; x.lineWidth = 1; x.beginPath(); x.moveTo(X(REF), Y(0)); x.lineTo(X(REF), Y(0) - 8); x.stroke(); x.font = FONT(500, 9); x.fillStyle = T.muted; x.textAlign = 'center'; x.fillText(tx('reference', '參考'), X(REF), Y(0) - 22); }
      // the rising stress at the chosen temperature
      const Y1 = sy(T0, rate, g), yields = Y1 < F, hit = Math.min(Y1, F, 1.05), c = yields ? COL.corner : COL.body;
      arrow2d(x, X(T0), Y(0) - 2, X(T0), Y(hit) + 3, T.ink, 2.2);
      x.strokeStyle = c; x.lineWidth = 2.5; x.beginPath(); x.arc(X(T0), Y(hit), 6.5, 0, 7); x.stroke();
      const lbl = yields ? tx('yields first → ductile', '先降伏 → 延性') : tx('cleaves first → brittle', '先劈裂 → 脆性');
      x.font = FONT(600, 11); x.fillStyle = c; const right = X(T0) < (box[0] + box[2]) / 2;
      x.textAlign = right ? 'left' : 'right'; x.fillText(lbl, X(T0) + (right ? 11 : -11), Y(hit) + (yields ? 16 : -9));
    }
    function text() {
      const D = dbtt(g, rate, notch), ref = g === 'a' && rate === 'slow' && !notch, T0 = +tS.value, Y1 = sy(T0, rate, g), F = sf(g, notch), yields = Y1 < F;
      $('#yf-T-v').textContent = !isFinite(D) || D >= 1 ? tx('below the DBTT', '低於 DBTT') : D <= 0 ? tx('above the DBTT', '高於 DBTT') : Math.abs(T0 - D) < 0.015 ? tx('at the DBTT', '剛好在 DBTT') : T0 < D ? tx('below the DBTT', '低於 DBTT') : tx('above the DBTT', '高於 DBTT');
      const now = yields ? tx('At this temperature σ<sub>y</sub> is the lower line. As the stress rises it reaches σ<sub>y</sub> first: dislocations glide, the steel deforms and necks, and it breaks <b>ductile</b>.', '在這個溫度，σ<sub>y</sub> 是比較低的那條線。應力往上加，先碰到 σ<sub>y</sub>：差排開始滑動，鋼會變形、頸縮，最後<b>延性</b>斷裂。')
        : tx('At this temperature σ<sub>y</sub> has climbed above σ<sub>F</sub>. As the stress rises it reaches σ<sub>F</sub> first: the atomic planes split before any slip, and it breaks <b>brittle</b>.', '在這個溫度，σ<sub>y</sub> 已經爬到 σ<sub>F</sub> 上面。應力往上加，先碰到 σ<sub>F</sub>：還沒滑移，原子面就先被拉開，<b>脆性</b>斷裂。');
      let shift;
      if (!isFinite(D) || D >= 1) shift = tx('With these settings σ<sub>y</sub> stays above σ<sub>F</sub> at every temperature shown: brittle throughout.', '這組設定下，σ<sub>y</sub> 在圖上每個溫度都高於 σ<sub>F</sub>：一路都是脆性。');
      else if (ref) shift = tx('Now change the grain size, the loading rate or add a notch and watch where the crossing goes.', '接著改晶粒尺寸、負載速率，或加上缺口，看交點往哪裡移。');
      else {
        const why = [g === 's' ? tx('Finer grains lift both lines (σ<sub>y</sub> by Hall–Petch), but σ<sub>F</sub> rises much more.', '晶粒變細，兩條線都往上（σ<sub>y</sub> 是 Hall–Petch），但 σ<sub>F</sub> 上升得多很多。') : g === 'l' ? tx('Coarser grains drop both lines, but σ<sub>F</sub> drops much more.', '晶粒變粗，兩條線都往下，但 σ<sub>F</sub> 掉得多很多。') : '', rate === 'fast' ? tx('Fast loading lifts σ<sub>y</sub>.', '負載變快，σ<sub>y</sub> 往上。') : '', notch ? tx('The notch drops σ<sub>F</sub>.', '缺口讓 σ<sub>F</sub> 往下。') : ''].filter(Boolean).join(' ');
        shift = why + ' ' + (D < REF - 1e-6 ? tx('The crossing moves to a colder temperature: the DBTT is <b>lower</b> than the reference mark, so the steel stays ductile in colder weather.', '交點移到更冷的地方：DBTT 比「參考」標記<b>低</b>，天氣更冷鋼也還是延性。') : D > REF + 1e-6 ? tx('The crossing moves to a warmer temperature: the DBTT is <b>higher</b> than the reference mark, so the steel turns brittle while still fairly warm.', '交點移到更熱的地方：DBTT 比「參考」標記<b>高</b>，還不太冷鋼就變脆了。') : tx('The two changes cancel: the DBTT is about where it was.', '兩個改變互相抵消：DBTT 差不多在原處。'));
      }
      info.innerHTML = `<p>${now}</p><p>${shift}</p>`;
    }
    const draw = canvas2d($('#yf-cv'), paint);
    seg($('#yf-g'), v => { g = v; draw(); text(); });
    seg($('#yf-r'), v => { rate = v; draw(); text(); });
    seg($('#yf-n'), v => { notch = +v; draw(); text(); });
    tS.addEventListener('input', () => { draw(); text(); });
    text(); onLang(text);
    return () => draw();
  }

  /* =====================================================================
     03-3 Stress–crack length diagram and transition crack length (2D)
     ===================================================================== */
  function secAT() {
    const sS = $('#at-s'), info = $('#at-info'); let al = 'al';
    const AL = { al: ['Al 2024-T851', 26.4, 455], al7: ['Al 7178-T651', 23.1, 570], ti: ['Ti-6Al-4V', 55, 1035], st: ['4340', 60.4, 1515] };
    const sf = (K, amm) => K / Math.sqrt(Math.PI * amm / 1000);
    const at = (K, sy) => (K / sy) ** 2 / Math.PI * 1000;
    function paint(x, W, H) {
      blank(x, W, H);
      const box = [52, 14, W - 16, H - 42], s = +sS.value;
      const { X, Y } = frame2d(x, box, [-1, 2], [0, 1700], { xt: [[-1, '0.1'], [0, '1'], [1, '10'], [2, '100']], yt: [0, 400, 800, 1200, 1600].map(t => [t, String(t)]), xl: tx('Edge crack length a (mm, log scale)', '邊緣裂紋長度 a（mm，對數刻度）'), yl: tx('Failure stress (MPa)', '破壞應力（MPa）') });
      const path = (f, c, w, a, dash) => { x.strokeStyle = c; x.lineWidth = w; x.globalAlpha = a; x.setLineDash(dash || []); x.beginPath(); let first = true; for (let i = 0; i <= 240; i++) { const lg = -1 + 3 * i / 240, v = f(10 ** lg); if (v > 1700) { first = true; continue; } const p = [X(lg), Y(v)]; first ? x.moveTo(...p) : x.lineTo(...p); first = false; } x.stroke(); x.setLineDash([]); x.globalAlpha = 1; };
      Object.keys(AL).forEach(k => { if (k === al) return; const [n, K, sy] = AL[k]; path(a => Math.min(sy, sf(K, a)), T.muted, 1.3, 0.55); x.font = FONT(500, 10); x.fillStyle = T.muted; x.textAlign = 'left'; x.fillText(n, X(-1) + 4, Y(sy) - 4); });
      const [n, K, sy] = AL[al], aT = at(K, sy);
      path(a => sy, COL.corner, 1.2, 0.5, [5, 4]); path(a => sf(K, a), COL.corner, 1.2, 0.5, [5, 4]);
      path(a => Math.min(sy, sf(K, a)), COL.corner, 2.8, 1);
      x.font = FONT(600, 10); x.fillStyle = COL.corner; x.textAlign = 'left'; x.fillText(n, X(-1) + 4, Y(sy) - 4);
      x.font = FONT(500, 10); x.fillStyle = T.ink;
      if (Math.log10(aT) > -0.55) { x.textAlign = 'center'; x.fillText(tx('yielding', '降伏'), X((Math.log10(aT) - 0.45) / 2), Y(sy) + 14); }
      x.textAlign = 'left'; x.fillText(tx('fracture', '斷裂'), X(Math.log10(aT * 6)) + 6, Y(sf(K, aT * 6)) - 8);
      x.strokeStyle = T.hi; x.lineWidth = 2; x.beginPath(); x.arc(X(Math.log10(aT)), Y(sy), 5.5, 0, 7); x.stroke();
      x.fillStyle = T.hi; x.textAlign = 'center'; x.fillText('a_t', X(Math.log10(aT)), Y(sy) - 10);
      // applied stress and critical crack
      x.strokeStyle = COL.body; x.setLineDash([5, 4]); x.lineWidth = 1.5; x.beginPath(); x.moveTo(X(-1), Y(s)); x.lineTo(X(2), Y(s)); x.stroke(); x.setLineDash([]);
      if (s < sy) {
        const ac = (K / s) ** 2 / Math.PI * 1000;
        if (ac <= 100) { const px = X(Math.log10(Math.max(ac, 0.1))); x.setLineDash([3, 3]); x.strokeStyle = T.hi; x.lineWidth = 1.1; x.beginPath(); x.moveTo(px, Y(s)); x.lineTo(px, Y(0)); x.stroke(); x.setLineDash([]); x.fillStyle = T.hi; x.beginPath(); x.arc(px, Y(s), 5, 0, 7); x.fill(); x.textAlign = 'left'; x.fillText('a_c', px + 5, Y(0) - 6); }
      }
    }
    function text() {
      const s = +sS.value, [n, K, sy] = AL[al], aT = at(K, sy); $('#at-s-v').textContent = `${s} MPa`;
      const ac = (K / s) ** 2 / Math.PI * 1000;
      const verdict = s >= sy ? tx(`σ is above the yield strength (${sy} MPa): the part yields even with no crack at all.`, `σ 已高於降伏強度（${sy} MPa）：就算完全沒有裂紋，零件也會降伏。`)
        : tx(`An edge crack longer than ${ac.toFixed(ac < 10 ? 2 : 1)} mm breaks it at this stress. Below a<sub>t</sub> = ${aT.toFixed(2)} mm a crack cannot matter: the part would yield first.`, `邊緣裂紋超過 ${ac.toFixed(ac < 10 ? 2 : 1)} mm，在這個應力下就會斷。短於 a<sub>t</sub> = ${aT.toFixed(2)} mm 的裂紋不會有影響：零件會先降伏。`);
      info.innerHTML = `<dl class="stats"><dt>K<sub>IC</sub></dt><dd>${K} MPa√m</dd><dt>σ<sub>y</sub></dt><dd>${sy} MPa</dd><dt>${tx('Transition crack', '轉換裂紋長度')}</dt><dd>a<sub>t</sub> = (1/π)(${K}/${sy})² = ${aT.toFixed(2)} mm</dd><dt>${tx('Critical crack at σ', '此應力的臨界裂紋')}</dt><dd>${s < sy ? `a<sub>c</sub> = ${ac.toFixed(ac < 10 ? 2 : 1)} mm` : '—'}</dd></dl><p>${verdict}</p>`;
    }
    const draw = canvas2d($('#at-cv'), paint);
    seg($('#at-m'), v => { al = v; draw(); text(); });
    sS.addEventListener('input', () => { draw(); text(); });
    text(); onLang(text);
    return () => draw();
  }

  /* =====================================================================
     03 Stress field at an edge crack (3D height surface)
     ===================================================================== */
  function secKIC() {
    const v = new Viewer($('#v-kic'), { view: [-0.55, -1, 0.85], label: () => tx('A thick block with an edge crack through its whole thickness; the surface above draws the stress as height, and its flat red top is the plastic zone', '邊緣裂紋貫穿整個厚度的塊材；上方曲面以高度表示應力，削平的紅色頂部是塑性區') });
    const MAT = { al: ['Al 2024-T851', 26.4, 455], al7: ['Al 7075-T651', 24.2, 495], ti: ['Ti-6Al-4V', 55, 1035], st: ['4340', 60.4, 1515] };
    const sS = $('#kc-s'), aS = $('#kc-a'), info = $('#kc-info');
    let mat = 'al', mesh = null, idxAll = null, idxCut = null, crackRod = null, halves = null, slab = null, aLabel = null, aKey = '', arrows = null, fracLabel = null, fracKey = '';
    // block 50 × 40 mm, BT mm thick, top face at z = 0; the stress surface floats LIFT above it
    const XW = 50, YH = 20, BT = 10, SC = 0.16, NX = 150, NY = 100, HM = 2.3, GAP = 2.2, LIFT = 0.04;
    const px = X => (X - XW / 2) * SC, py = Y => Y * SC;
    // Displayed state glides toward the sliders; run goes 0 → 1 as the crack runs across (to 0.55) and the halves part (0.55 → 1)
    const goal = () => { const [, KIC] = MAT[mat], s = +sS.value, a = +aS.value; return { s, a, broken: s * Math.sqrt(Math.PI * a / 1000) >= KIC }; };
    const cur = (() => { const g = goal(); return { s: g.s, a: g.a, run: g.broken ? 1 : 0 }; })();
    let lastT = 0, moving = false, lock = false, held = { s: +sS.value, a: +aS.value };
    // Once a slider reaches K_IC it stops at the critical value and the controls lock until the plate has split
    const isBroken = (s, a) => s * Math.sqrt(Math.PI * a / 1000) >= MAT[mat][1];
    function setLock(on) {
      lock = on; [sS, aS, ...$('#kc-m').querySelectorAll('button')].forEach(e => { e.disabled = on; });
    }
    function critical(el, s, a) {
      const KIC = MAT[mat][1], st = +el.step, isS = el === sS;
      let v = isS ? KIC / Math.sqrt(Math.PI * a / 1000) : (KIC / s) ** 2 / Math.PI * 1000;
      v = Math.ceil(v / st - 1e-9) * st;
      while (!(isS ? isBroken(v, a) : isBroken(s, v))) v += st;
      return +v.toFixed(1);
    }
    function build() {
      v.clear();
      const pos = new Float32Array((NX + 1) * (NY + 1) * 3), col = new Float32Array(pos.length), idx = [], cut = [];
      // the band between rows NY/2 − 1 and NY/2 straddles the crack plane: left out once the halves start to part
      for (let j = 0; j < NY; j++) for (let i = 0; i < NX; i++) { const a = j * (NX + 1) + i, b = a + 1, c = a + NX + 1, d = c + 1; idx.push(a, b, d, a, d, c); if (j !== NY / 2 - 1) cut.push(a, b, d, a, d, c); }
      const geo = new THREE.BufferGeometry(); geo.setAttribute('position', new THREE.BufferAttribute(pos, 3)); geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
      idxAll = new THREE.Uint32BufferAttribute(idx, 1); idxCut = new THREE.Uint32BufferAttribute(cut, 1); geo.setIndex(idxAll);
      mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ vertexColors: true, side: THREE.DoubleSide, metalness: 0, roughness: 0.75 })); v.root.add(mesh);
      // the steel block in two halves that meet on the crack plane
      const bw = XW * SC, bh = YH * SC, bz = BT * SC;
      halves = [-1, 1].map(sg => {
        const m = new THREE.Mesh(new THREE.BoxGeometry(bw, bh, bz), mMetal(METAL));
        m.userData.sg = sg; v.root.add(m); return m;
      });
      // the crack itself: a thin dark slit through the full thickness, showing on the side face where it opens
      slab = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), mStd(T.ink)); v.root.add(slab);
      crackRod = new THREE.Mesh(GEO.cyl, mStd(T.ink)); v.root.add(crackRod);
      arrows = new THREE.Group(); v.root.add(arrows);
      aLabel = fracLabel = null; aKey = fracKey = '';
      draw();
    }
    function draw() {
      if (!mesh) return;
      const sy = MAT[mat][2], { s, a, run } = cur;
      const p1 = smooth(0, 0.55, run), p2 = smooth(0.55, 1, run), ac = a + (XW - a) * p1, gap = GAP * p2;
      const pos = mesh.geometry.attributes.position.array, col = mesh.geometry.attributes.color.array;
      const cB = new THREE.Color(COL.corner), cO = new THREE.Color(COL.body), cR = new THREE.Color(T.hi), c = new THREE.Color();
      let k = 0;
      for (let j = 0; j <= NY; j++) {
        const Y = -YH + 2 * YH * j / NY;
        for (let i = 0; i <= NX; i++) {
          const X = XW * i / NX, dx = X - ac, r = Math.max(Math.hypot(dx, Y), 0.06), th = Math.atan2(Y, dx);
          const f = Math.cos(th / 2) * (1 + Math.sin(th / 2) * Math.sin(1.5 * th));
          let syy = s * (1 + Math.sqrt(ac / (2 * r)) * f * Math.exp(-r / (3 * ac + 12)));
          if (dx < 0) syy *= 1 - Math.exp(-((Y / (0.35 * -dx + 0.15)) ** 2));
          syy *= 1 - p2;
          const q = Math.min(syy / sy, 1), yy = Y + Math.sign(Y || 1) * gap;
          pos[k] = px(X); pos[k + 1] = py(yy); pos[k + 2] = LIFT + HM * q;
          c.copy(cB).lerp(cO, smooth(0.3, 0.95, q)).lerp(cR, smooth(0.96, 0.999, q));
          col[k] = c.r; col[k + 1] = c.g; col[k + 2] = c.b; k += 3;
        }
      }
      mesh.geometry.setIndex(p2 > 0 ? idxCut : idxAll);
      mesh.geometry.attributes.position.needsUpdate = true; mesh.geometry.attributes.color.needsUpdate = true; mesh.geometry.computeVertexNormals();
      crackRod.position.set(px(ac / 2), 0, LIFT + 0.02); crackRod.scale.set(0.035, ac * SC, 0.035); crackRod.rotation.set(0, 0, Math.PI / 2); crackRod.visible = p2 === 0;
      const bh = YH * SC, bz = BT * SC;
      halves.forEach(m => m.position.set(0, m.userData.sg * (bh / 2 + gap * SC), -bz / 2));
      slab.scale.set(ac * SC + 0.02, 0.05, bz + 0.02); slab.position.set(px(ac / 2) - 0.01, 0, -bz / 2); slab.visible = p2 === 0;
      // load arrows along the top and bottom edges
      arrows.clear(); const len = 0.25 + 1.1 * s / 800;
      [8, 25, 42].forEach(X => [-1, 1].forEach(sg => arrow(arrows, V3(px(X), sg * (py(YH + gap) + 0.12), -bz / 2), V3(px(X), sg * (py(YH + gap) + 0.12 + len), -bz / 2), 0.04, COL.body)));
      // labels are canvas sprites: only rebuild them when their text changes
      const at = `a = ${a.toFixed(1)} mm`;
      if (at !== aKey) {
        if (aLabel) { v.root.remove(aLabel); aLabel.material.map.dispose(); aLabel.material.dispose(); }
        aLabel = label(v.root, at, V3(px(a / 2), -0.55, LIFT + 0.1), { size: 0.24, color: T.ink }); aKey = at;
      }
      aLabel.visible = run < 0.02;
      const ft = tx('K reached K_IC: the crack ran across the block', 'K 達到 K_IC：裂紋貫穿整個塊材').replace(/_IC/g, 'ɪᴄ');
      if (ft !== fracKey) {
        if (fracLabel) { v.root.remove(fracLabel); fracLabel.material.map.dispose(); fracLabel.material.dispose(); }
        fracLabel = label(v.root, ft, V3(0, 0, 0.6), { size: 0.3, color: T.hi }); fracKey = ft;
      }
      fracLabel.visible = p2 > 0.6;
      v.dirty = true;
    }
    v.anim = t => {
      const dt = lastT ? Math.min(0.1, (t - lastT) / 1000) : 0; lastT = t;
      if (!moving || !mesh) return;
      const g = goal(), e = 1 - Math.exp(-12 * dt);
      cur.s += (g.s - cur.s) * e; cur.a += (g.a - cur.a) * e;
      if (Math.abs(g.s - cur.s) < 0.5) cur.s = g.s;
      if (Math.abs(g.a - cur.a) < 0.02) cur.a = g.a;
      // the fracture plays out over about 1.8 s; closing the plate again is quicker
      cur.run = g.broken ? Math.min(1, cur.run + dt / 1.8) : Math.max(0, cur.run - dt / 0.6);
      if (REDUCED) { cur.s = g.s; cur.a = g.a; cur.run = g.broken ? 1 : 0; }
      if (lock && cur.run === 1) setLock(false);
      moving = !(cur.s === g.s && cur.a === g.a && cur.run === (g.broken ? 1 : 0));
      draw();
    };
    function update() { moving = true; text(); }
    function onSlide(e) {
      const el = e.target, key = el === sS ? 's' : 'a';
      if (lock) { el.value = held[key]; return; }
      const was = isBroken(held.s, held.a), s = +sS.value, a = +aS.value;
      if (!was && isBroken(s, a)) { el.value = critical(el, held.s, held.a); setLock(true); }
      held = { s: +sS.value, a: +aS.value }; update();
    }
    function text() {
      const [nm, KIC, sy] = MAT[mat], s = +sS.value, a = +aS.value, K = s * Math.sqrt(Math.PI * a / 1000), ac = (KIC / s) ** 2 / Math.PI * 1000, sf = KIC / Math.sqrt(Math.PI * a / 1000), rp = (K / sy) ** 2 / (2 * Math.PI) * 1000, bmin = 2.5 * (KIC / sy) ** 2 * 1000;
      $('#kc-s-v').textContent = `${s} MPa`; $('#kc-a-v').textContent = `${a.toFixed(1)} mm`;
      const pct = Math.min(K / KIC, 9.99) * 100, ok = K < KIC, yl = ok && s >= sy;
      // three outcomes: safe, fracture (K ≥ K_IC), or yielded (σ ≥ σ_y first: the crack is shorter than a_t, unit 3-3)
      const verdict = m => yl ? `<p style="color:var(--hi)"><b>${tx('Yielded: σ ≥ σ<sub>y</sub>.', '已全面降伏：σ ≥ σ<sub>y</sub>。')}</b> ${tx('The whole section yields before the crack can run, so the part has already failed by yielding. K<sub>I</sub> from linear elasticity no longer applies: this crack is shorter than the transition length a<sub>t</sub> (3-3).', '整個截面在裂紋失穩之前就先降伏了，零件已經因為降伏而失效。線彈性的 K<sub>I</sub> 在這裡不再適用：這條裂紋比轉換裂紋長度 a<sub>t</sub>（3-3）還短。')}</p>` : `<p style="color:var(--${ok ? 'ok' : 'bad'})"><b>${m}</b></p>`;
      info.innerHTML = tx(`<p>${TeX`K_I = Y\sigma\sqrt{\pi a} = ${s}\sqrt{\pi\times${(a / 1000).toFixed(4)}} = ${K.toFixed(1)}\ \text{MPa}\sqrt{\text{m}}`}</p><dl class="stats"><dt>K<sub>IC</sub> of ${nm}</dt><dd>${KIC} MPa√m (${pct.toFixed(0)}% used)</dd><dt>Critical crack at this σ</dt><dd>a<sub>c</sub> = ${ac.toFixed(2)} mm</dd><dt>Fracture stress at this a</dt><dd>σ<sub>f</sub> = ${sf.toFixed(0)} MPa</dd><dt>σ / σ<sub>y</sub></dt><dd>${(s / sy).toFixed(2)}</dd><dt>Thickness for plane strain</dt><dd>2.5(K<sub>IC</sub>/σ<sub>y</sub>)² = ${bmin.toFixed(1)} mm (block: ${BT} mm)</dd></dl>${verdict(ok ? 'Safe: the crack stays put.' : 'Fracture: the crack runs across the block.')}<p class="note">Plastic zone size r<sub>p</sub> ≈ (1/2π)(K/σ<sub>y</sub>)² = ${rp.toFixed(2)} mm (Irwin's estimate, not on the slides).</p>`,
        `<p>${TeX`K_I = Y\sigma\sqrt{\pi a} = ${s}\sqrt{\pi\times${(a / 1000).toFixed(4)}} = ${K.toFixed(1)}\ \text{MPa}\sqrt{\text{m}}`}</p><dl class="stats"><dt>${nm} 的 K<sub>IC</sub></dt><dd>${KIC} MPa√m（用掉 ${pct.toFixed(0)}%）</dd><dt>此應力下的臨界裂紋</dt><dd>a<sub>c</sub> = ${ac.toFixed(2)} mm</dd><dt>此裂紋下的斷裂應力</dt><dd>σ<sub>f</sub> = ${sf.toFixed(0)} MPa</dd><dt>σ / σ<sub>y</sub></dt><dd>${(s / sy).toFixed(2)}</dd><dt>平面應變所需厚度</dt><dd>2.5(K<sub>IC</sub>/σ<sub>y</sub>)² = ${bmin.toFixed(1)} mm（塊材 ${BT} mm）</dd></dl>${verdict(ok ? '安全：裂紋不動。' : '斷裂：裂紋貫穿整個塊材。')}<p class="note">塑性區大小 r<sub>p</sub> ≈ (1/2π)(K/σ<sub>y</sub>)² = ${rp.toFixed(2)} mm（Irwin 的估計，不在投影片上）。</p>`);
    }
    v.rebuild = build;
    seg($('#kc-m'), m => { const was = isBroken(held.s, held.a); mat = m; if (!was && isBroken(held.s, held.a)) setLock(true); update(); });
    [sS, aS].forEach(e => e.addEventListener('input', onSlide));
    v.lazy(() => { build(); v.frame(V3(0, 0, 0.4), 5.0); });
    text(); onLang(() => { text(); draw(); });
  }

  /* =====================================================================
     04 Fatigue: slip band extrusion / intrusion, and crack-tip blunting (3D sections)
     ===================================================================== */
  function secFat() {
    let mode = 'ext';
    const v = new Viewer($('#v-fat'), { view: [-0.6, -1, 0.32], label: () => mode === 'ext' ? tx('Cyclic slip at a free surface builds an extrusion and an intrusion; a crack starts at the intrusion', '自由表面的反覆滑移形成擠出與擠入，裂紋從擠入處開始') : tx('A fatigue crack tip blunts on loading and resharpens on unloading, advancing one striation per cycle', '疲勞裂紋尖端負載上升時鈍化、卸載時再銳化，每週次前進一道疲勞紋') });
    const info = $('#ft-info'), W = 2.2, kit = sectionKit(v, W); let shown = '', sprites = [];
    // ---- extrusion / intrusion
    const C = [-1.5, -1.1, -0.7, -0.3, 0.1, 0.5, 0.9], E = 2, I = 4, PSB = 3.4, BW = 6.2, BH = 2.5, DEL = 0.075, NC = 6;
    const strip = (c0, c1, xs, xe) => clipHalf(clipHalf(RECT(xs, -BH, xe, BH), -1, 1, -c0), 1, -1, c1);
    function drawExt(u) {
      const cyc = NC * Math.min(u / 0.6, 1) + (u > 0.6 ? (u - 0.6) * 10 : 0), n = Math.floor(Math.min(cyc, NC)), ph = cyc - Math.floor(cyc);
      const done = cyc >= NC, e = DEL * (n + (done ? 0 : smooth(0, 0.5, ph))), ii = DEL * (n + (done ? 0 : smooth(0.5, 1, ph)));
      const load = Math.sin(2 * Math.PI * ph);
      // grain block with the persistent slip band cut out: the lamellae fill that band exactly, so no two
      // solids overlap and no faces coincide (overlapping coplanar faces flicker as z-fighting)
      const c0 = C[I], c1 = C[I + 1], CA = C[0], CB = C[C.length - 1];
      kit.D('blk', [[0, -BH], [BW, -BH], [BW, BH], [PSB, BH], [PSB, Math.min(PSB + CA, BH)], [0, CA]], METAL, { metal: true });
      kit.D('blk2', [[0, CB], [BH - CB, BH], [0, BH]], METAL, { metal: true });
      // the PSB lamellae (lighter); the extruded one sticks out past x = 0, the intrusion one has sunk in by ii
      for (let k = 0; k < C.length - 1; k++) if (k !== I && k !== E) kit.D('ps' + k, strip(C[k], C[k + 1], 0, PSB), tint(METAL, '#ffffff', 0.22), { metal: true });
      kit.D('psE', strip(C[E], C[E + 1], 0, PSB), tint(METAL, '#ffffff', 0.14), { metal: true });
      kit.D('psI', strip(c0, c1, ii, PSB), tint(METAL, '#ffffff', 0.14), { metal: true });
      kit.D('ext', strip(C[E], C[E + 1], -Math.max(e, 0.002), 0), T.hi, { op: e > 0.002 ? 1 : 0 });
      // faint tint inside the intrusion gap, kept just off the faces around it
      kit.D('intr', strip(c0 + 0.008, c1 - 0.008, 0.004, Math.max(ii - 0.004, 0.006)), T.hi, { d: W - 0.02, op: ii > 0.012 ? 0.35 : 0 });
      // slip plane traces, standing just proud of the left face
      C.forEach((c, k) => { const t = strip(c - 0.012, c + 0.012, -0.01, PSB); if (t.length > 2) kit.D('tr' + k, t, COL.plane, { d: W + 0.05 }); });
      // crack: stage I along the slip plane from the intrusion root, then stage II across
      const l1 = 1.3 * smooth(0.62, 0.8, u), l2 = 2.6 * smooth(0.8, 1, u), root = [ii, ii + (c0 + c1) / 2], d = [Math.SQRT1_2, Math.SQRT1_2];
      if (l1 > 0.01) { const tip = [root[0] + d[0] * l1, root[1] + d[1] * l1]; kit.D('c1', [[root[0], root[1] - 0.07], [tip[0], tip[1]], [root[0] - 0.02, root[1] + 0.07]], T.ink, { d: W + 0.08 }); }
      if (l2 > 0.01) { const s0 = [root[0] + d[0] * 1.3, root[1] + d[1] * 1.3]; kit.D('c2', [[s0[0] - 0.05, s0[1] - 0.06], [s0[0] + l2, s0[1]], [s0[0] - 0.05, s0[1] + 0.06]], T.ink, { d: W + 0.08 }); }
      // load arrows: tension pulls out, compression pushes in
      const A = 0.35 + 0.75 * Math.abs(load), out = load >= 0;
      [-1, 1].forEach(sg => { const z0 = sg * (BH + 0.2), z1 = sg * (BH + 0.2 + A); kit.arrowD('ld' + sg, BW / 2, out ? z0 : z1, BW / 2, out ? z1 : z0, COL.body); });
      return { cyc: Math.min(cyc, NC), n, ph, load, e, ii, l1, l2 };
    }
    // ---- blunting and resharpening
    const A0 = 2.2, DA = 0.5, NB = 4, BL = 7, BHB = 2.1;
    function drawBlunt(u) {
      const c = NB * u, n = Math.min(Math.floor(c), NB - 1), ph = c - n, L = Math.sin(Math.PI * ph) ** 2, an = A0 + n * DA;
      const xt = an + DA * (ph < 0.5 ? 0.5 * L : 1 - 0.5 * L), rho = 0.32 * L * (ph < 0.5 ? 1 : L);
      const open = 0.035 + 0.3 * L, xs = Math.max(0.0001, xt - rho);
      const h = x => {
        let y = open * Math.sqrt(Math.max(0, (xt - x) / xt)) + 0.018;
        for (let k = 1; k <= n; k++) y += 0.045 * Math.exp(-(((x - (A0 + k * DA)) / 0.07) ** 2));
        y += 0.045 * Math.exp(-(((x - A0) / 0.07) ** 2)) * (n > 0 ? 1 : 0);
        if (x > xs && rho > 0.01) y = Math.max(y, Math.sqrt(Math.max(0, rho * rho - (x - xs) ** 2)));
        return y;
      };
      const top = [], N = 90;
      for (let i = 0; i <= N; i++) { const x = xt * i / N; top.push([x, h(x)]); }
      const poly = [[0, BHB], [0, top[0][1]], ...top.slice(1, -1), [xt, 0], ...top.slice(1, -1).reverse().map(q => [q[0], -q[1]]), [0, -top[0][1]], [0, -BHB], [BL, -BHB], [BL, BHB]];
      kit.D('blk', poly, METAL, { metal: true });
      // plastic zone lobes and slip arrows (out on loading, back on unloading)
      const pz = 0.25 + 0.75 * L;
      [1, -1].forEach(sg => kit.D('pz' + sg, ell(xt + 0.38 * pz, sg * 0.3 * pz, 0.55 * pz, 0.24 * pz, sg * 0.75), COL.body, { d: W + 0.04, op: 0.55 }));
      const dir = ph < 0.5 ? 1 : -1, sl = 0.35 + 0.5 * L;
      [1, -1].forEach(sg => { const a0 = [xt + 0.1, sg * 0.1], a1 = [xt + 0.1 + sl * 0.7, sg * (0.1 + sl * 0.7)]; if (L > 0.08) kit.arrowD('sl' + sg, ...(dir > 0 ? [...a0, ...a1] : [...a1, ...a0]), COL.plane, { w: 0.035, h: 0.18, d: W + 0.1 }); });
      // remote load
      const A = 0.25 + 1.0 * L;
      [-1, 1].forEach(sg => kit.arrowD('ld' + sg, 1.0, sg * (BHB + 0.2), 1.0, sg * (BHB + 0.2 + A), COL.body));
      // stage letter a–e
      const st = ph < 0.12 ? 0 : ph < 0.38 ? 1 : ph < 0.62 ? 2 : ph < 0.88 ? 3 : 4;
      sprites.forEach((s, i) => { s.visible = i === st; s.position.set(xt + 0.2, -W / 2 - 0.1, 1.45); });
      return { n, ph, L, st, xt };
    }
    let last = null;
    function update() {
      if (!v.radius) return;
      kit.begin(); last = mode === 'ext' ? drawExt(st.u) : drawBlunt(st.u); kit.end(); text();
    }
    function legend() {
      $('#ft-legend').innerHTML = mode === 'ext'
        ? tx('<span><i class="sq" style="background:var(--c-metal)"></i>Grain (persistent slip band lighter)</span><span><i class="sq" style="background:var(--c-plane)"></i>Slip planes</span><span><i class="sq" style="background:var(--hi)"></i>Extrusion · intrusion</span><span><i class="sq" style="background:var(--ink)"></i>Crack</span><span><i style="background:var(--c-body)"></i>Cyclic load</span>', '<span><i class="sq" style="background:var(--c-metal)"></i>晶粒（持久滑移帶較淺）</span><span><i class="sq" style="background:var(--c-plane)"></i>滑移面</span><span><i class="sq" style="background:var(--hi)"></i>擠出・擠入</span><span><i class="sq" style="background:var(--ink)"></i>裂紋</span><span><i style="background:var(--c-body)"></i>反覆負載</span>')
        : tx('<span><i class="sq" style="background:var(--c-metal)"></i>Metal around the crack</span><span><i style="background:var(--c-body)"></i>Load · plastic zone</span><span><i class="sq" style="background:var(--c-plane)"></i>Slip at the tip, reversing</span>', '<span><i class="sq" style="background:var(--c-metal)"></i>裂紋周圍的金屬</span><span><i style="background:var(--c-body)"></i>負載・塑性區</span><span><i class="sq" style="background:var(--c-plane)"></i>尖端的滑移，來回反轉</span>');
    }
    const BL_ST = [['a', 'No load: sharp, closed tip', '無負載：尖銳、閉合的尖端', 'The crack is shut and sharp.', '裂紋閉合，尖端尖銳。'],
      ['b', 'Loading: slip at the tip', '負載上升：尖端開始滑移', 'As K rises, slip starts on the two planes at about 45° to the tip.', 'K 上升時，尖端兩側約 45° 的面開始滑移。'],
      ['c', 'Maximum load: blunted', '最大負載：鈍化', 'The stress at the very tip deforms the metal and rounds the tip. The crack has stretched a little.', '尖端的應力讓金屬變形，尖端被撐圓。裂紋也被拉長了一點。'],
      ['d', 'Unloading: squeezed shut', '卸載：被擠回去', 'The elastic metal around the plastic zone pushes back. Slip reverses, and the rounded tip folds.', '塑性區外圍的彈性金屬把它推回去。滑移反向，圓鈍的尖端被折起來。'],
      ['e', 'Resharpened, Δa further on', '再銳化，前進了 Δa', 'The tip is sharp again, one Δa ahead, and the fold stays on the faces as a striation.', '尖端又變尖了，往前移了一個 Δa；折痕留在裂紋面上，成為一道疲勞紋。']];
    function text() {
      if (!last) return; let html, key;
      if (mode === 'ext') {
        const r = last, stg = st.u < 0.6 ? 0 : st.u < 0.8 ? 1 : 2; key = 'e' + stg + r.n + (r.load >= 0) + LANG;
        if (key === shown) return; shown = key;
        const head = [tx('Cyclic slip builds the surface relief', '反覆滑移在表面堆出凹凸'), tx('Stage I: along the slip plane', '第 I 階段：沿著滑移面'), tx('Stage II: perpendicular to the tensile stress', '第 II 階段：垂直於拉應力')][stg];
        const body = [tx(`Cycle ${Math.min(r.n + 1, NC)} of ${NC}, now in ${r.load >= 0 ? 'tension' : 'compression'}. Tension slides one lamella out; compression slides a different one in. The slip does not undo itself, so every cycle the extrusion grows and the intrusion deepens.`, `第 ${Math.min(r.n + 1, NC)} / ${NC} 個週次，現在是${r.load >= 0 ? '拉' : '壓'}。拉的時候一片薄層滑出去，壓的時候另一片滑進來。滑移沒有原路退回，所以每個週次擠出都更高、擠入都更深。`),
          tx('The intrusion is a sharp notch. A crack starts at its root and grows along the slip plane, where the shear stress is highest. Very slow: about 10<sup>−10</sup> m per cycle.', '擠入就是一道尖銳的缺口。裂紋從它的底部開始，沿剪應力最大的滑移面成長。非常慢：每週次約 10<sup>−10</sup> m。'),
          tx('After a few grains the crack turns perpendicular to the maximum tensile stress and speeds up to about 10<sup>−6</sup> m per cycle, advancing by blunting and resharpening (switch the stage above).', '穿過幾顆晶粒後，裂紋轉成垂直於最大拉應力，速度增加到每週次約 10<sup>−6</sup> m，以鈍化與再銳化的方式前進（切換上方的階段）。')][stg];
        html = `<p><b>${head}</b></p><p>${body}</p><dl class="stats"><dt>${tx('Extrusion height', '擠出高度')}</dt><dd>${(r.e / DEL).toFixed(1)} ${tx('steps', '步')}</dd><dt>${tx('Intrusion depth', '擠入深度')}</dt><dd>${(r.ii / DEL).toFixed(1)} ${tx('steps', '步')}</dd></dl>`;
      } else {
        const r = last; key = 'b' + r.st + r.n + LANG; if (key === shown) return; shown = key;
        const s = BL_ST[r.st];
        html = `<p><b>(${s[0]}) ${tx(s[1], s[2])}</b></p><p>${tx(s[3], s[4])}</p><dl class="stats"><dt>${tx('Cycle', '週次')}</dt><dd>${r.n + 1} / ${NB}</dd><dt>${tx('Striations left', '已留下的疲勞紋')}</dt><dd>${r.n}</dd></dl>`;
      }
      info.innerHTML = html;
    }
    v.rebuild = () => {
      v.clear(); kit.reset(); sprites = [];
      if (mode === 'blunt') sprites = 'abcde'.split('').map(ch => { const s = label(v.root, ch, V3(0, 0, 0), { size: 0.4, color: T.hi }); s.visible = false; return s; });
      update();
    };
    const st = timeline(v, { play: '#ft-play', u: '#ft-u' }, () => (mode === 'ext' ? 14 : 12), update);
    seg($('#ft-m'), m => { mode = m; st.u = REDUCED ? 0.92 : 0; shown = ''; v.rebuild(); v.frame(V3(mode === 'ext' ? 2.4 : 3.5, 0, 0), mode === 'ext' ? 4.6 : 4.4, mode === 'ext' ? [-0.6, -1, 0.32] : [0.22, -1, 0.2]); legend(); st.sync(); update(); });
    v.lazy(() => { v.rebuild(); v.frame(V3(mode === 'ext' ? 2.4 : 3.5, 0, 0), mode === 'ext' ? 4.6 : 4.4, mode === 'ext' ? [-0.6, -1, 0.32] : [0.22, -1, 0.2]); update(); });
    legend(); onLang(() => { shown = ''; legend(); v.rebuild(); });
  }

  /* =====================================================================
     05 S–N curves (2D) and fatigue life from the Paris law (2D)
     ===================================================================== */
  const KSI = 6.895;
  const SN = {
    st: mono([[4, 68], [4.6, 60.5], [5.2, 53], [5.9, 45.5], [8.4, 45.5]]),
    al: mono([[3.5, 58], [4.5, 47], [5.5, 37.5], [6.5, 29], [7.5, 22.5], [8.4, 17.5]])
  };
  // Monotone cubic (Fritsch–Carlson) through points [[x, y], ...]; flat outside the range
  function mono(pts) {
    const n = pts.length, xs = pts.map(p => p[0]), ys = pts.map(p => p[1]), d = [], m = [];
    for (let i = 0; i < n - 1; i++) d.push((ys[i + 1] - ys[i]) / (xs[i + 1] - xs[i]));
    m[0] = d[0]; m[n - 1] = d[n - 2];
    for (let i = 1; i < n - 1; i++) m[i] = d[i - 1] * d[i] <= 0 ? 0 : (d[i - 1] + d[i]) / 2;
    for (let i = 0; i < n - 1; i++) {
      if (!d[i]) { m[i] = m[i + 1] = 0; continue; }
      const a = m[i] / d[i], b = m[i + 1] / d[i], s = a * a + b * b;
      if (s > 9) { const t = 3 / Math.sqrt(s); m[i] = t * a * d[i]; m[i + 1] = t * b * d[i]; }
    }
    const f = x => {
      if (x <= xs[0]) return ys[0]; if (x >= xs[n - 1]) return ys[n - 1];
      let i = 0; while (x > xs[i + 1]) i++;
      const h = xs[i + 1] - xs[i], t = (x - xs[i]) / h, t2 = t * t, t3 = t2 * t;
      return (2 * t3 - 3 * t2 + 1) * ys[i] + (t3 - 2 * t2 + t) * h * m[i] + (-2 * t3 + 3 * t2) * ys[i + 1] + (t3 - t2) * h * m[i + 1];
    };
    f.x0 = xs[0]; f.x1 = xs[n - 1]; return f;
  }
  // log N at which a curve reaches stress S (ksi), or null if never (below the curve's end)
  function snN(f, S) {
    if (S > f(f.x0)) return f.x0;
    if (S < f(f.x1) - 1e-9) return null;
    let lo = f.x0, hi = f.x1; for (let i = 0; i < 50; i++) { const mid = (lo + hi) / 2; if (f(mid) > S) lo = mid; else hi = mid; }
    return (lo + hi) / 2;
  }
  function secSN() {
    const sS = $('#sn-s'), info = $('#sn-info');
    function paint(x, W, H) {
      blank(x, W, H);
      const S = +sS.value, box = [54, 16, W - 44, H - 42];
      const { X, Y } = frame2d(x, box, [3, 9], [0, 500], { xt: decades(3, 9), yt: [0, 100, 200, 300, 400, 500].map(t => [t, String(t)]), xl: tx('Number of cycles to failure, N', '斷裂週次 N'), yl: tx('Stress S (MPa)', '應力 S（MPa）') });
      x.font = MFONT(400, 10); x.fillStyle = T.muted; x.textAlign = 'left';
      [0, 20, 40, 60].forEach(k => x.fillText(String(k), box[2] + 5, Y(k * KSI) + 3)); axisLabel(x, 'ksi', box[2] + 26, box[1] + 8);
      [['st', COL.corner], ['al', COL.plane]].forEach(([k, c]) => {
        const f = SN[k]; x.strokeStyle = c; x.globalAlpha = 0.25; x.lineWidth = 9; x.lineCap = 'round'; x.beginPath();
        for (let t = f.x0; t <= f.x1 + 1e-9; t += 0.02) { const p = [X(t), Y(f(t) * KSI)]; t === f.x0 ? x.moveTo(...p) : x.lineTo(...p); }
        x.stroke(); x.globalAlpha = 1; x.lineWidth = 2.2; x.stroke(); x.lineCap = 'butt';
      });
      x.font = FONT(500, 11); x.fillStyle = COL.corner; x.textAlign = 'left'; x.fillText(tx('1047 steel', '1047 鋼'), X(4.15), Y(68 * KSI) - 6);
      x.fillStyle = COL.plane; x.fillText(tx('2014-T6 aluminium', '2014-T6 鋁'), X(6.4), Y(17 * KSI) + 4);
      x.fillStyle = T.ink; x.textAlign = 'right'; x.fillText(tx('endurance limit', '疲勞限'), X(8.35), Y(45.5 * KSI) - 8);
      const fs7 = SN.al(7) * KSI; x.strokeStyle = T.muted; x.setLineDash([2, 3]); x.lineWidth = 1; x.beginPath(); x.moveTo(X(7), Y(0)); x.lineTo(X(7), Y(fs7)); x.lineTo(X(3), Y(fs7)); x.stroke(); x.setLineDash([]);
      x.fillStyle = COL.plane; x.beginPath(); x.arc(X(7), Y(fs7), 4, 0, 7); x.fill();
      x.font = FONT(500, 10); x.fillStyle = COL.plane; x.textAlign = 'left'; x.fillText(tx('fatigue strength at 10⁷', '10⁷ 週次的疲勞強度'), X(3) + 4, Y(fs7) - 5);
      // chosen stress
      x.strokeStyle = COL.body; x.setLineDash([5, 4]); x.lineWidth = 1.5; x.beginPath(); x.moveTo(X(3), Y(S)); x.lineTo(X(9), Y(S)); x.stroke(); x.setLineDash([]);
      [['st', COL.corner], ['al', COL.plane]].forEach(([k, c]) => { const n = snN(SN[k], S / KSI); if (n !== null && n > SN[k].x0 - 1e-9) { x.fillStyle = T.hi; x.beginPath(); x.arc(X(n), Y(S), 5, 0, 7); x.fill(); } });
    }
    function life(k, S) {
      const n = snN(SN[k], S / KSI);
      if (n === null) return k === 'st' ? tx('no failure (below the endurance limit)', '不會斷（低於疲勞限）') : tx('beyond 2.5 × 10⁸ cycles on this chart', '超過本圖的 2.5 × 10⁸ 週次');
      if (n <= SN[k].x0 + 1e-6) return tx(`fewer than 10${SUPS(Math.round(SN[k].x0))} cycles (off the chart)`, `少於 10${SUPS(Math.round(SN[k].x0))} 週次（超出圖表）`);
      return `≈ ${sci(10 ** n, 1)} ${tx('cycles', '週次')}`;
    }
    function text() {
      const S = +sS.value; $('#sn-s-v').textContent = `${S} MPa (${(S / KSI).toFixed(0)} ksi)`;
      info.innerHTML = `<dl class="stats"><dt>${tx('1047 steel', '1047 鋼')}</dt><dd>${life('st', S)}</dd><dt>${tx('2014-T6 aluminium', '2014-T6 鋁')}</dt><dd>${life('al', S)}</dd><dt>${tx('Al fatigue strength at 10⁷', '鋁在 10⁷ 週次的疲勞強度')}</dt><dd>≈ ${Math.round(SN.al(7) * KSI / 5) * 5} MPa</dd></dl><p>${tx('The steel curve goes flat at about 310 MPa (45 ksi): below it the steel survives any number of cycles. The aluminium curve keeps falling, so there is no stress at which it is safe forever; instead its fatigue strength is quoted at a set number of cycles, here 10⁷.', '鋼的曲線在約 310 MPa（45 ksi）變平：低於它，再多週次都不會斷。鋁的曲線一路往下，沒有哪個應力能讓它永遠安全；所以改用指定週次的疲勞強度，這裡取 10⁷ 週次。')}</p>`;
    }
    const draw = canvas2d($('#sn-cv'), paint);
    sS.addEventListener('input', () => { draw(); text(); });
    text(); onLang(text);
    return () => draw();
  }
  function secLife() {
    const sS = $('#fl-s'), mS = $('#fl-m'), aS = $('#fl-a'), info = $('#fl-info');
    const A = 2e-12, m = 3, Y = 1, KIC = 45;
    function calc() {
      const smax = +sS.value, smin = Math.min(+mS.value, smax - 1), ds = smax - Math.max(smin, 0), a0 = +aS.value / 1000;
      const af = (KIC / (Y * smax)) ** 2 / Math.PI, p = 1 - m / 2;
      const Nf = (af ** p - a0 ** p) / (p * A * Y ** m * ds ** m * Math.PI ** (m / 2));
      const aN = N => (a0 ** p + p * A * Y ** m * ds ** m * Math.PI ** (m / 2) * N) ** (1 / p);
      return { smax, smin, ds, a0, af, Nf, aN, dK0: Y * ds * Math.sqrt(Math.PI * a0), dKf: Y * ds * Math.sqrt(Math.PI * af) };
    }
    function paint(x, W, H) {
      blank(x, W, H); const r = calc(), narrow = W < 560;
      const b1 = narrow ? [52, 14, W - 14, H / 2 - 34] : [52, 14, W * 0.56 - 10, H - 42];
      const b2 = narrow ? [52, H / 2 + 14, W - 14, H - 42] : [W * 0.56 + 52, 14, W - 14, H - 42];
      // a–N
      const Nmax = r.Nf * 1.08, amax = r.af * 1000 * 1.1, ex = Math.floor(Math.log10(Nmax)), unit = 10 ** ex;
      const xt = []; for (let k = 0; k <= Nmax / unit + 1e-9; k += (Nmax / unit > 5 ? 2 : Nmax / unit > 2.5 ? 1 : 0.5)) xt.push([k * unit, k ? (k.toFixed(k % 1 ? 1 : 0)) : '0']);
      const ystep = amax > 60 ? 20 : amax > 25 ? 10 : 5, yt = []; for (let k = 0; k <= amax; k += ystep) yt.push([k, String(k)]);
      const P1 = frame2d(x, b1, [0, Nmax], [0, amax], { xt, yt, xl: tx(`Cycles N (× 10${SUPS(ex)})`, `週次 N（× 10${SUPS(ex)}）`), yl: tx('Crack length a (mm)', '裂紋長度 a（mm）') });
      x.strokeStyle = COL.corner; x.lineWidth = 2.4; x.beginPath();
      for (let i = 0; i <= 200; i++) { const N = r.Nf * i / 200, a = r.aN(N) * 1000; const p = [P1.X(N), P1.Y(Math.min(a, amax))]; i ? x.lineTo(...p) : x.moveTo(...p); }
      x.stroke();
      x.setLineDash([4, 3]); x.strokeStyle = T.hi; x.lineWidth = 1.2; x.beginPath(); x.moveTo(P1.X(0), P1.Y(r.af * 1000)); x.lineTo(P1.X(r.Nf), P1.Y(r.af * 1000)); x.moveTo(P1.X(r.Nf), P1.Y(0)); x.lineTo(P1.X(r.Nf), P1.Y(r.af * 1000)); x.stroke(); x.setLineDash([]);
      x.fillStyle = T.hi; x.beginPath(); x.arc(P1.X(r.Nf), P1.Y(r.af * 1000), 5, 0, 7); x.fill();
      x.font = FONT(500, 11); x.textAlign = 'right'; x.fillText(`a_f = ${(r.af * 1000).toFixed(1)} mm`, P1.X(r.Nf) - 8, P1.Y(r.af * 1000) - 7);
      x.fillStyle = T.ink; x.textAlign = 'left'; x.fillText(tx('half the life: a still', '一半壽命時 a 只有'), P1.X(r.Nf * 0.5) + 6, P1.Y(r.aN(r.Nf * 0.5) * 1000) - 22); x.fillText(`${(r.aN(r.Nf * 0.5) * 1000).toFixed(1)} mm`, P1.X(r.Nf * 0.5) + 6, P1.Y(r.aN(r.Nf * 0.5) * 1000) - 8);
      x.fillStyle = COL.corner; x.beginPath(); x.arc(P1.X(r.Nf * 0.5), P1.Y(r.aN(r.Nf * 0.5) * 1000), 3.5, 0, 7); x.fill();
      // Paris line, log–log
      const P2 = frame2d(x, b2, [0, 2.3], [-11, -4], { xt: [[0, '1'], [1, '10'], [2, '100']], yt: decades(-11, -4), xl: tx('ΔK (MPa√m)', 'ΔK（MPa√m）'), yl: 'da/dN (m/cycle)', ylOff: 40 });
      const lg = K => Math.log10(A) + m * Math.log10(K);
      // Regions I–III: the Paris line is the straight middle of an S-shaped curve
      const Kth = 3, Kc = r.dKf, kI = Math.log10(Kth * 1.6), kIII = Math.log10(Kc * 0.8);
      x.fillStyle = T.grid; x.globalAlpha = 0.5; x.fillRect(P2.X(0), b2[1], P2.X(kI) - P2.X(0), b2[3] - b2[1]); if (kIII < 2.3) x.fillRect(P2.X(kIII), b2[1], P2.X(Math.min(Math.log10(Kc), 2.3)) - P2.X(kIII), b2[3] - b2[1]); x.globalAlpha = 1;
      x.font = FONT(600, 10); x.fillStyle = T.muted; x.textAlign = 'center'; x.fillText('I', P2.X(kI / 2), b2[1] + 13); x.fillText('II', P2.X((kI + Math.min(kIII, 2.3)) / 2), b2[1] + 13); if (kIII < 2.25) x.fillText('III', P2.X((kIII + Math.log10(Kc)) / 2), b2[1] + 13);
      const sig = K => lg(K) + 0.9 * Math.log10(1 - (Kth / K) ** 2) - 0.9 * Math.log10(1 - K / Kc);
      if (Kc > Kth * 2) { x.strokeStyle = T.muted; x.lineWidth = 1.4; x.globalAlpha = 0.8; x.beginPath(); let st0 = true;
      for (let i = 1; i < 400; i++) { const K = Kth * (Kc / Kth) ** (i / 400), y = sig(K); if (y < -11 || y > -4) { st0 = true; continue; } const p = [P2.X(Math.log10(K)), P2.Y(y)]; st0 ? x.moveTo(...p) : x.lineTo(...p); st0 = false; }
      x.stroke(); x.globalAlpha = 1; }
      x.font = FONT(500, 9); x.fillStyle = T.muted; x.textAlign = 'left'; x.fillText('ΔK_th', P2.X(Math.log10(Kth)) + 3, b2[3] - 5);
      const k0 = Math.log10(r.dK0), k1 = Math.log10(Math.min(r.dKf, 10 ** 2.3));
      x.strokeStyle = COL.plane; x.lineWidth = 3; x.beginPath(); x.moveTo(P2.X(k0), P2.Y(lg(r.dK0))); x.lineTo(P2.X(k1), P2.Y(lg(10 ** k1))); x.stroke();
      x.fillStyle = COL.corner; x.beginPath(); x.arc(P2.X(k0), P2.Y(lg(r.dK0)), 4, 0, 7); x.fill();
      x.fillStyle = T.hi; x.beginPath(); x.arc(P2.X(k1), P2.Y(lg(10 ** k1)), 4.5, 0, 7); x.fill();
      x.font = FONT(500, 10); x.fillStyle = T.ink; x.textAlign = 'left'; x.fillText(tx(`slope m = ${m}`, `斜率 m = ${m}`), P2.X(0.65), P2.Y(lg(10 ** 0.65)) - 10);
      x.fillStyle = T.muted; x.fillText(tx('a₀', 'a₀'), P2.X(k0) + 6, P2.Y(lg(r.dK0)) + 12); x.fillText('a_f', P2.X(k1) - 18, P2.Y(lg(10 ** k1)) - 8);
    }
    function text() {
      const r = calc();
      $('#fl-s-v').textContent = `${r.smax} MPa`; $('#fl-m-v').textContent = `${String(+mS.value).replace('-', '−')} MPa`; $('#fl-a-v').textContent = `${(+aS.value).toFixed(2)} mm`;
      const warn = +mS.value >= r.smax ? tx('<p class="warn">σ<sub>min</sub> must be below σ<sub>max</sub>; using σ<sub>max</sub> − 1.</p>', '<p class="warn">σ<sub>min</sub> 必須小於 σ<sub>max</sub>；以 σ<sub>max</sub> − 1 計算。</p>') : '';
      const neg = r.smin < 0 ? tx(' (σ<sub>min</sub> &lt; 0, so K<sub>min</sub> = 0)', '（σ<sub>min</sub> &lt; 0，所以 K<sub>min</sub> = 0）') : '';
      const done = r.af <= r.a0;
      info.innerHTML = warn + (done ? tx('<p class="warn">a<sub>0</sub> is already longer than a<sub>f</sub>: the plate breaks on the first cycle.</p>', '<p class="warn">a<sub>0</sub> 已經比 a<sub>f</sub> 長：第一個週次就斷了。</p>') : `<dl class="stats"><dt>Δσ</dt><dd>${r.ds} MPa${neg}</dd><dt>a<sub>f</sub></dt><dd>${(r.af * 1000).toFixed(1)} mm</dd><dt>ΔK</dt><dd>${r.dK0.toFixed(1)} → ${r.dKf.toFixed(1)} MPa√m</dd><dt>N<sub>f</sub></dt><dd>${sci(r.Nf, 2)} ${tx('cycles', '週次')}</dd></dl><p>${TeX`N_f = \frac{a_f^{-1/2} - a_0^{-1/2} }{-\tfrac12 A\,\Delta\sigma^3\pi^{3/2} } = ${sciT(r.Nf, 2)}`}</p>`);
    }
    const draw = canvas2d($('#fl-cv'), paint);
    [sS, mS, aS].forEach(e => e.addEventListener('input', () => { draw(); text(); }));
    text(); onLang(text);
    return () => draw();
  }

  /* =====================================================================
     06 Creep curve (2D)
     ===================================================================== */
  function secCC() {
    const tS = $('#cr-T'), sS = $('#cr-s'), info = $('#cr-info'), TMAX = 1000;
    function model(Th, sn) {
      const R = Math.exp(9 * (Th - 0.5)) * (sn / 0.5) ** 4, tr = 800 / R, e0 = 0.15 + 0.35 * sn, ep = 0.35 + 0.4 * sn, tau1 = Math.min(0.08 * tr, 120), t2 = 0.7 * tr, rate = 2 / t2, tau3 = 0.06 * tr, et = 3 / (Math.exp(0.3 * tr / tau3) - 1);
      const eps = t => e0 + ep * (1 - Math.exp(-t / tau1)) + rate * t + (t > t2 ? et * (Math.exp((t - t2) / tau3) - 1) : 0);
      return { R, tr, t2, rate, eps, e0, tau1 };
    }
    function paint(x, W, H) {
      blank(x, W, H);
      const Th = +tS.value, sn = +sS.value, M = model(Th, sn), box = [48, 14, W - 16, H - 42];
      const { X, Y } = frame2d(x, box, [0, TMAX], [0, 8], { xt: [0, 200, 400, 600, 800, 1000].map(t => [t, String(t)]), yt: [0, 2, 4, 6, 8].map(t => [t, t + '%']), xl: tx('Time (h)', '時間（h）'), yl: tx('Strain ε', '應變 ε') });
      const curve = (Mx, color, w, alpha) => {
        x.strokeStyle = color; x.lineWidth = w; x.globalAlpha = alpha; x.beginPath(); x.moveTo(X(0), Y(0)); x.lineTo(X(0), Y(Mx.e0));
        const tEnd = Math.min(Mx.tr, TMAX); for (let i = 0; i <= 300; i++) { const t = tEnd * i / 300, e = Mx.eps(t); if (e > 8) break; x.lineTo(X(t), Y(e)); }
        x.stroke(); x.globalAlpha = 1;
      };
      x.strokeStyle = T.muted; x.lineWidth = 1.1; x.setLineDash([5, 4]); x.beginPath(); x.moveTo(X(0), Y(M.e0)); x.lineTo(X(TMAX), Y(M.e0)); x.stroke(); x.setLineDash([]);
      x.font = FONT(500, 10); x.fillStyle = T.muted; x.textAlign = 'right'; x.fillText(tx('elastic strain only (no creep)', '只有彈性應變（沒有潛變）'), X(TMAX) - 4, Y(M.e0) + 13);
      [-0.05, 0.05].forEach(d => { const Th2 = clamp(Th + d, 0.3, 0.7); curve(model(Th2, sn), T.muted, 1.3, 0.55); });
      curve(M, COL.corner, 2.6, 1);
      // secondary slope
      const tm = Math.min(M.t2 * 0.6, TMAX * 0.6);
      if (M.tau1 * 3 < M.t2 && M.eps(tm) < 8) {
        const e1 = M.eps(tm), dt = Math.min(TMAX * 0.25, M.t2 * 0.4);
        x.strokeStyle = COL.body; x.lineWidth = 1.5; x.setLineDash([5, 3]); x.beginPath(); x.moveTo(X(tm - dt), Y(e1 - M.rate * dt)); x.lineTo(X(Math.min(tm + dt, TMAX)), Y(e1 + M.rate * Math.min(dt, TMAX - tm))); x.stroke(); x.setLineDash([]);
        x.font = FONT(500, 11); x.fillStyle = COL.body; x.textAlign = 'left'; x.fillText(tx('slope = minimum creep rate', '斜率 = 最小潛變速率'), X(tm) + 8, Y(e1) + 18);
      }
      x.font = FONT(500, 10); x.fillStyle = T.muted; x.textAlign = 'left'; x.fillText('ε₀', X(0) + 4, Y(M.e0) + 12);
      if (M.tr <= TMAX && M.eps(M.tr) <= 8.2) {
        const px = X(M.tr), py = Y(Math.min(M.eps(M.tr), 8)); x.fillStyle = T.hi; x.beginPath(); x.arc(px, py, 5, 0, 7); x.fill();
        x.textAlign = 'right'; x.fillText(tx('rupture', '斷裂'), px - 7, py + 4);
        // stage bands
        const bands = [[0, Math.min(M.tau1 * 3, M.t2), tx('primary', '第一期')], [Math.min(M.tau1 * 3, M.t2), M.t2, tx('secondary', '第二期')], [M.t2, M.tr, tx('tertiary', '第三期')]];
        bands.forEach(([a, b, s], i) => { if (X(b) - X(a) < 24) return; x.fillStyle = T.grid; x.globalAlpha = i % 2 ? 0.0 : 0.35; x.fillRect(X(a), box[1], X(b) - X(a), box[3] - box[1]); x.globalAlpha = 1; x.fillStyle = T.muted; x.textAlign = 'center'; x.fillText(s, (X(a) + X(b)) / 2, box[1] + 14); });
      } else { x.fillStyle = T.muted; x.textAlign = 'right'; x.fillText(tx('still in the secondary stage at 1000 h', '1000 h 時仍在第二期'), X(TMAX) - 6, Y(M.eps(TMAX)) - 10); }
    }
    function text() {
      const Th = +tS.value, sn = +sS.value, M = model(Th, sn);
      $('#cr-T-v').textContent = Th.toFixed(2); $('#cr-s-v').textContent = sn.toFixed(2);
      const trs = M.tr >= 1e4 ? sci(M.tr, 1) : M.tr.toFixed(0);
      info.innerHTML = tx(`<dl class="stats"><dt>Minimum creep rate</dt><dd>${(M.rate).toPrecision(2)} %/h</dd><dt>Rupture time</dt><dd>${trs} h</dd><dt>Rate relative to the middle setting</dt><dd>× ${M.R < 0.01 ? M.R.toExponential(1) : M.R.toPrecision(2)}</dd></dl><p>Temperature sits in an exponential and stress in a power, so either slider changes the rate by orders of magnitude.</p>`,
        `<dl class="stats"><dt>最小潛變速率</dt><dd>${(M.rate).toPrecision(2)} %/h</dd><dt>斷裂時間</dt><dd>${trs} h</dd><dt>相對於中間設定的速率</dt><dd>× ${M.R < 0.01 ? M.R.toExponential(1) : M.R.toPrecision(2)}</dd></dl><p>溫度在指數裡、應力在次方裡，所以兩個滑桿都能讓速率變好幾個數量級。</p>`);
    }
    const draw = canvas2d($('#cr-cv'), paint);
    [tS, sS].forEach(e => e.addEventListener('input', () => { draw(); text(); }));
    text(); onLang(text);
    return () => draw();
  }

  /* =====================================================================
     07 Creep mechanisms: Nabarro–Herring, Coble, dislocation glide + climb (3D)
     ===================================================================== */
  function secCreep() {
    let mode = 'nh';
    const v = new Viewer($('#v-crp'), { view: [0.3, -1, 0.3], label: () => ({ nh: tx('A grain under vertical tension: atoms diffuse through it from the side faces to the top and bottom, and it stretches', '受垂直拉力的晶粒：原子從側面穿過晶粒內部擴散到上下面，晶粒被拉長'), coble: tx('A grain under vertical tension: atoms diffuse along its boundaries from the side faces to the top and bottom', '受垂直拉力的晶粒：原子沿晶界從側面擴散到上下面'), climb: tx('An edge dislocation glides to an obstacle, climbs one plane by losing atoms to diffusion, and glides on', '刃差排滑移到障礙物前，靠擴散失去原子而攀移一層，再繼續滑移') })[mode] });
    const info = $('#cm-info'); let shown = '';
    // ---------- grain modes ----------
    const R = 1.6, H3 = Math.sqrt(3) / 2, HEX = [0, 1, 2, 3, 4, 5].map(i => [R * Math.cos(i * Math.PI / 3), R * Math.sin(i * Math.PI / 3)]);
    let grp = null, atomsM = null, vacM = null, paths = [];
    const NP = 40;
    function bez(p0, p1, p2, t) { const s = 1 - t; return [s * s * p0[0] + 2 * s * t * p1[0] + t * t * p2[0], s * s * p0[1] + 2 * s * t * p1[1] + t * t * p2[1]]; }
    function polyAt(pl, t) { // point at fraction t along a polyline
      const L = []; let tot = 0; for (let i = 1; i < pl.length; i++) { const d = Math.hypot(pl[i][0] - pl[i - 1][0], pl[i][1] - pl[i - 1][1]); L.push(d); tot += d; }
      let s = t * tot; for (let i = 0; i < L.length; i++) { if (s <= L[i]) { const k = s / L[i]; return [pl[i][0] + (pl[i + 1][0] - pl[i][0]) * k, pl[i][1] + (pl[i + 1][1] - pl[i][1]) * k]; } s -= L[i]; }
      return pl[pl.length - 1];
    }
    function buildGrain() {
      grp = new THREE.Group(); v.root.add(grp);
      const sh = new THREE.Shape(HEX.map(p => new THREE.Vector2(p[0], p[1]))), geo = new THREE.ExtrudeGeometry(sh, { depth: 2, bevelEnabled: false });
      geo.rotateX(Math.PI / 2); geo.translate(0, 1, 0);
      const gm = new THREE.Mesh(geo, mMetal(METAL, { opacity: mode === 'nh' ? 0.26 : 0.2 })); gm.renderOrder = 2; grp.add(gm);
      // neighbouring grains: boundary network on the front and back faces
      const segs = [], cx = [[0, 0], [1.5 * R, R * H3], [1.5 * R, -R * H3], [-1.5 * R, R * H3], [-1.5 * R, -R * H3], [0, 2 * R * H3], [0, -2 * R * H3]];
      cx.forEach(c => HEX.forEach((p, i) => { const q = HEX[(i + 1) % 6]; [-1, 1].forEach(y => segs.push(V3(c[0] + p[0], y, c[1] + p[1]), V3(c[0] + q[0], y, c[1] + q[1]))); }));
      grp.add(new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(segs), new THREE.LineBasicMaterial({ color: COL.plane, transparent: true, opacity: 0.7 })));
      if (mode === 'coble') HEX.forEach((p, i) => { const q = HEX[(i + 1) % 6]; poly(grp, [V3(p[0], -1, p[1]), V3(q[0], -1, q[1]), V3(q[0], 1, q[1]), V3(p[0], 1, p[1])], COL.plane, 0.22, false); });
      // paths: from the four slanted (compressed) faces to the top / bottom (tensile) faces
      const r = rng(mode === 'nh' ? 11 : 12); paths = [];
      for (let i = 0; i < NP; i++) {
        const sx = r() < 0.5 ? -1 : 1, sz = r() < 0.5 ? -1 : 1, t = 0.2 + 0.6 * r(), y = (r() * 2 - 1) * 0.85;
        const a = sx > 0 ? HEX[0] : HEX[3], b = [sx * R / 2, sz * R * H3], start = [a[0] + (b[0] - a[0]) * t, sz * (a[1] + (b[1] - a[1]) * t)];
        const endX = (r() * 2 - 1) * R * 0.42, end = [endX, sz * R * H3];
        if (mode === 'nh') { const ctrl = [start[0] * 0.15 + endX * 0.2, sz * R * H3 * 0.12]; paths.push({ f: k => bez(start, ctrl, end, k), y, ph: r() }); }
        else { const pl = [start, b, end]; const yy = y; paths.push({ f: k => polyAt(pl, k), y: yy, ph: r() }); }
      }
      atomsM = dots(grp, NP, 0.075, T.hi); vacM = dots(grp, NP, 0.075, COL.face, { opacity: 0.85 });
      label(v.root, tx('tensile face, P > 0', '受拉的面，P > 0'), V3(0, -1.2, R * H3 * 1.32 + 0.25), { size: 0.17, color: COL.body });
      label(v.root, tx('compressed face, P < 0', '受壓的面，P < 0'), V3(R * 1.25, -1.2, -0.55), { size: 0.17, color: T.ink });
      [-1, 1].forEach(s => arrow(v.root, V3(0, 0, s * (R * H3 * 1.3 + 0.55)), V3(0, 0, s * (R * H3 * 1.3 + 1.5)), 0.06, COL.body));
    }
    function updGrain(u) {
      const eps = 0.28 * u; grp.scale.set(1 - 0.5 * eps, 1, 1 + eps);
      const speed = 5;
      paths.forEach((p, i) => {
        const k = (u * speed + p.ph) % 1, a = p.f(k), b = p.f(1 - k);
        atomsM.put(i, a[0], p.y, a[1], 1); vacM.put(i, b[0], p.y + 0.05, b[1], 0.85);
      });
      atomsM.done(NP); vacM.done(NP); v.dirty = true;
    }
    // ---------- dislocation glide + climb ----------
    const B = 0.5, CZ = 0.5, KMIN = -9, KMAX = 9, ROWS = [-4, -3, -2, -1, 0, 1, 2, 3], YL = [-0.5, 0, 0.5], XOB = 1.25, ROB = 0.42;
    let latM = null, extM = null, flyM = null, dline = null, obst = null, dlab = null, mx = 0;
    const sigm = (q, w) => (w < 1e-3 ? (q > 0 ? 1 : q < 0 ? 0 : 0.5) : 1 / (1 + Math.exp(-q / w)));
    function buildClimb() {
      grp = new THREE.Group(); v.root.add(grp);
      const n = (KMAX - KMIN + 2) * ROWS.length * YL.length;
      latM = dots(grp, n, 0.12, COL.corner); extM = dots(grp, ROWS.length * YL.length, 0.125, COL.body); flyM = dots(grp, 6, 0.12, T.hi);
      obst = atom(grp, V3(XOB, 0, 0), ROB, COL.face);
      dline = new THREE.Mesh(GEO.cyl, mStd(T.hi)); grp.add(dline);
      dlab = label(grp, '⊥', V3(0, -1.0, 0), { size: 0.34, color: T.hi });
      [-1, 1].forEach(s => arrow(v.root, V3(s * 5.2, 0, s * 1.7), V3(s * 5.2 + s * 1.1, 0, s * 1.7), 0.06, COL.body));
    }
    function updClimb(u) {
      const kStar = Math.round((XOB - 1.0) / B), xBlock = kStar * B;
      const glide1 = smooth(0, 0.33, u), climb = smooth(0.42, 0.66, u), glide2 = smooth(0.7, 1, u);
      const xd = u < 0.66 ? -3.6 + (xBlock + 3.6) * glide1 : xBlock + (4.6 - xBlock) * glide2;
      const pOut = smooth(0, 0.5, climb), pUp = smooth(0.5, 1, climb), zd = CZ * pUp;
      let i = 0, j = 0;
      ROWS.forEach(row => {
        const z = (row + 0.5) * CZ;
        YL.forEach((y, li) => {
          if (row === 0 && u >= 0.66) { for (let k = KMIN; k <= KMAX; k++) { const x = k * B; if (Math.hypot(x - XOB, z) < ROB + 0.02 || Math.abs(y) > 9) continue; latM.put(i++, x, y, z); } return; }
          if (z < zd) { for (let k = KMIN; k <= KMAX; k++) { const x = k * B; if (Math.hypot(x - XOB, z) < ROB + 0.02) continue; latM.put(i++, x, y, z); } return; }
          const w = (row === 0 ? (1 - pUp) : 1) * (0.28 + 0.22 * Math.abs(z - zd));
          for (let k = KMIN; k <= KMAX + 1; k++) {
            const q = k * B - xd, s = sigm(q, w), x = k * B - B * s;
            if (Math.hypot(x - XOB, z) < ROB + 0.02) continue;
            const isExtra = Math.abs(s - 0.5) < 0.26 && Math.abs(q) < B * 0.6;
            if (row === 0 && isExtra && u >= 0.42) { // this atom leaves by diffusion along y (out of the slab)
              const o = clamp((pOut - li * 0.12) / 0.6, 0, 1);
              flyM.put(li, x + 0.4 * o, y - 2.2 * o, z - 0.15 * Math.sin(o * Math.PI), o >= 1 ? 0 : 1 - 0.4 * o); continue;
            }
            if (isExtra) extM.put(j++, x, y, z); else latM.put(i++, x, y, z);
          }
        });
      });
      latM.done(i); extM.done(j); flyM.done(u >= 0.42 && u < 0.66 ? 3 : 0);
      // vacancies coming in (green) during the climb
      dline.position.set(xd, 0, zd); dline.scale.set(0.05, 2.0, 0.05); dline.rotation.set(0, 0, 0);
      dlab.position.set(xd, -1.0, zd + 0.05);
      mx = { xd, zd, stage: u < 0.33 ? 0 : u < 0.42 ? 1 : u < 0.66 ? 2 : 3 };
      v.dirty = true;
    }
    let vacIn = null;
    function updVacIn(u) {
      if (!vacIn) return; const climb = smooth(0.42, 0.66, u), p = smooth(0, 0.5, climb);
      [0, 1, 2].forEach(li => { const o = clamp((p - li * 0.12) / 0.6, 0, 1); vacIn.put(li, mx.xd - 0.25 - 2.4 * (1 - o), YL[li] + 2.2 * (1 - o), 0.25, o >= 1 ? 0 : 0.9); });
      vacIn.done(u >= 0.42 && u < 0.6 ? 3 : 0);
    }
    function legend() {
      $('#cm-legend').innerHTML = mode === 'climb'
        ? tx('<span><i style="background:var(--c-corner)"></i>Atoms</span><span><i style="background:var(--c-body)"></i>Extra half-plane</span><span><i class="sq" style="background:var(--hi)"></i>Dislocation line ⊥ · atom leaving</span><span><i style="background:var(--c-face)"></i>Obstacle · incoming vacancy</span>', '<span><i style="background:var(--c-corner)"></i>原子</span><span><i style="background:var(--c-body)"></i>多餘半原子面</span><span><i class="sq" style="background:var(--hi)"></i>差排線 ⊥・離開的原子</span><span><i style="background:var(--c-face)"></i>障礙物・進來的空位</span>')
        : tx(`<span><i class="sq" style="background:var(--c-metal)"></i>Grain</span><span><i class="sq" style="background:var(--c-plane)"></i>Grain boundaries</span><span><i style="background:var(--hi)"></i>Atoms (compressed → tensile faces)</span><span><i style="background:var(--c-face)"></i>Vacancies (opposite way)</span><span><i style="background:var(--c-body)"></i>Load</span>`, `<span><i class="sq" style="background:var(--c-metal)"></i>晶粒</span><span><i class="sq" style="background:var(--c-plane)"></i>晶界</span><span><i style="background:var(--hi)"></i>原子（受壓面 → 受拉面）</span><span><i style="background:var(--c-face)"></i>空位（反方向）</span><span><i style="background:var(--c-body)"></i>負載</span>`);
    }
    function text(u) {
      let key, html;
      if (mode === 'climb') {
        const s = u < 0.33 ? 0 : u < 0.42 ? 1 : u < 0.66 ? 2 : 3; key = 'c' + s + LANG; if (key === shown) return; shown = key;
        const S = [[tx('Glide', '滑移'), tx('The edge dislocation glides along its slip plane under the shear stress, moving one atom column at a time.', '刃差排受剪應力推動，沿滑移面一次移動一列原子。')],
          [tx('Blocked by an obstacle', '被障礙物擋住'), tx('A precipitate sits on the slip plane. The dislocation cannot glide through it, and at low temperature it stays stuck here.', '滑移面上有一顆析出物。差排滑不過去；溫度低時，它就一直卡在這裡。')],
          [tx('Climb by diffusion', '靠擴散攀移'), tx('At high temperature, vacancies arrive and the atoms at the bottom edge of the extra half-plane diffuse away. The half-plane gets one atom shorter, and the dislocation climbs to the next parallel slip plane.', '高溫時，空位擴散過來，多餘半原子面最下緣的原子擴散離開。半原子面短了一個原子，差排就攀移到上一層平行的滑移面。')],
          [tx('Glide again, over the obstacle', '越過障礙物，繼續滑移'), tx('On the new plane nothing is in the way. The creep rate is set by how fast climb can happen, that is by diffusion, which is why it follows e<sup>−Q/kT</sup>.', '新的滑移面上沒有東西擋著。潛變速率取決於攀移有多快，也就是擴散多快，所以它遵守 e<sup>−Q/kT</sup>。')]][s];
        html = `<p><b>${s + 1}/4 · ${S[0]}</b></p><p>${S[1]}</p>`;
      } else {
        key = mode + LANG; if (key === shown) return; shown = key;
        html = mode === 'nh'
          ? tx('<p><b>Nabarro–Herring: diffusion through the grain</b></p><p>Under vertical tension the top and bottom faces are pulled (P &gt; 0) and the slanted faces are squeezed (P &lt; 0). Atoms leave the squeezed faces, cross the grain interior and plate out on the pulled faces; vacancies go the other way. The grain stretches along the load.</p><dl class="stats"><dt>Path</dt><dd>lattice (bulk)</dd><dt>Favoured by</dt><dd>high T, low σ</dd></dl>', '<p><b>Nabarro–Herring：穿過晶粒內部擴散</b></p><p>受垂直拉力時，上下面被拉（P &gt; 0），斜的側面被擠（P &lt; 0）。原子離開被擠的面，穿過晶粒內部，堆到被拉的面上；空位往反方向走。晶粒沿負載方向變長。</p><dl class="stats"><dt>路徑</dt><dd>晶格（晶粒內部）</dd><dt>有利條件</dt><dd>高溫、低應力</dd></dl>')
          : tx('<p><b>Coble: diffusion along the grain boundaries</b></p><p>The same atoms, the same faces, but they travel along the boundary slabs (purple), which are much faster paths than the lattice. Fine grains mean more boundary per volume, so Coble creep dominates at lower temperatures and in fine-grained metals.</p><dl class="stats"><dt>Path</dt><dd>grain boundaries</dd><dt>Favoured by</dt><dd>fine grains, moderately high T</dd></dl>', '<p><b>Coble：沿晶界擴散</b></p><p>同樣的原子、同樣的面，但改走晶界這層薄板（紫色），比晶格快得多。晶粒越細，單位體積的晶界越多，所以在較低溫度和細晶粒金屬裡，以 Coble 潛變為主。</p><dl class="stats"><dt>路徑</dt><dd>晶界</dd><dt>有利條件</dt><dd>細晶粒、中高溫</dd></dl>');
      }
      info.innerHTML = html;
    }
    function update() {
      if (!v.radius) return;
      if (mode === 'climb') { updClimb(st.u); updVacIn(st.u); } else updGrain(st.u);
      text(st.u);
    }
    v.rebuild = () => {
      v.clear(); vacIn = null;
      if (mode === 'climb') { buildClimb(); vacIn = dots(grp, 3, 0.11, COL.face, { opacity: 0.8 }); } else buildGrain();
      update();
    };
    const st = timeline(v, { play: '#cm-play', u: '#cm-u' }, () => (mode === 'climb' ? 13 : 16), update);
    seg($('#cm-m'), m => { mode = m; st.u = REDUCED ? 0.92 : 0; shown = ''; v.rebuild(); v.frame(V3(0, 0, 0), mode === 'climb' ? 5.2 : 3.9, mode === 'climb' ? [0.1, -1, 0.14] : [0.3, -1, 0.3]); legend(); st.sync(); update(); });
    v.lazy(() => { v.rebuild(); v.frame(V3(0, 0, 0), mode === 'climb' ? 5.2 : 3.9, mode === 'climb' ? [0.1, -1, 0.14] : [0.3, -1, 0.3]); update(); });
    legend(); onLang(() => { shown = ''; legend(); v.rebuild(); });
  }

  /* =====================================================================
     07-1 Dislocation climb in 3D: vacancies reach the line one site at a time, jogs run along it
     x = glide direction (Burgers vector), y = along the dislocation line, z = up.
     Rows below the core hold N sites per row at (k + ½)B; rows above hold N + 1 (the extra half-plane),
     squeezed by a sigmoid around the core, so far from the core both halves line up column for column.
     ===================================================================== */
  function secClimb() {
    const B = 0.5, KMIN = -5, KMAX = 5, RMIN = -4, RMAX = 3, NY = 7, Y0 = -(NY - 1) / 2 * B;
    const KC = 0, XS = -4 * B, XE = 4.5 * B;            // the core stops at x = KC·B, one column before the precipitate
    const PRE = [1.5 * B, 2.5 * B], PROWS = [-1, 0]; const PC = 2.5 * B;    // precipitate: two columns straddling the starting slip plane
    const QRT = 18, TREF = 0.55;                         // Q ≈ 18 RT_m (Ch 5); the climb window is calibrated at 0.55 T_m
    const ORDER = [0, 1, 2, 3, 4, 5, 6], EVL = 0.34, STEP = (1 - EVL) / (NY - 1);
    const U1 = 0.15, UC = 0.2, CW = 0.52;                // glide ends, climb starts, climb window at the reference rate
    const tS = $('#cl-T'), info = $('#cl-info');
    let mode = 'pos', grp = null, latM, extM, preM, latF, extF, preF, lines = null, slipP = null, slipL = null, vacM, hz = [], vt = [], env = null, jogL = null, perpL = null, shown = '';
    const v = new Viewer($('#v-clb'), { view: [0.22, -1, 0.14], label: () => tx('A block of atoms with an edge dislocation running through it. It glides to a precipitate, climbs one plane as vacancies reach it site by site, then glides on', '含一條刃差排的原子塊。差排滑移到析出物前，空位一個個來到差排線上讓它攀移一層，再繼續滑移') });
    const sig = (q, w) => 1 / (1 + Math.exp(-q / w));
    const rate = () => Math.exp(-QRT * (1 / +tS.value - 1 / TREF));
    const lev = () => (mode === 'pos' ? 0 : -1);          // the row whose climb event we animate (positive event lev → lev + 1)
    const isPre = (row, refx) => PROWS.includes(row) && PRE.some(p => Math.abs(p - refx) < 1e-6);
    // Vacancy path for slice j: from just outside the bottom face to the site below-left of the half-plane edge
    let paths = [];
    function makePaths() {
      const L = lev(), tr = L - 1, tc = KC - 1, OFF = [-2, 1, -3, 0, -1, 1, -2];
      paths = Array.from({ length: NY }, (_, j) => {
        const r = rng(700 + 13 * j + 50 * (L + 2)); let c = tc + OFF[j], row = RMIN - 1; const P = [[row, c]];
        while (row !== tr || c !== tc) { if (c !== tc && (row === tr || r() < 0.45)) c += Math.sign(tc - c); else row++; P.push([row, c]); }
        return P;
      });
    }
    // Site positions for one slice: xc = core x, zc = core z
    const lower = (row, k, xc, zc) => {
      const x0 = (k + 0.5) * B, q = (x0 - xc) / (0.8 * B), dz = Math.max(0, zc - row * B);
      return x0 + 0.3 * B * q * Math.exp(-q * q / 2) * Math.exp(-dz / (1.5 * B));
    };
    const upper = (row, k, xc, zc) => { const w = B * (0.42 + 0.55 * Math.max(0.5, row - zc / B)); return k * B - B * (sig(k * B - xc, w) - 0.5); };
    function build() {
      grp = new THREE.Group(); v.root.add(grp);
      // the front slice is drawn solid with lattice lines (the slide's picture); the slices behind it are faint
      latF = dots(grp, 200, 0.085, COL.corner); extF = dots(grp, 30, 0.095, COL.body); preF = dots(grp, 30, 0.095, COL.plane);
      latM = dots(grp, 1000, 0.07, COL.corner, { opacity: 0.22 }); extM = dots(grp, 120, 0.08, COL.body, { opacity: 0.45 }); preM = dots(grp, 120, 0.08, COL.plane, { opacity: 0.3 });
      const lg = new THREE.BufferGeometry(); lg.setAttribute('position', new THREE.BufferAttribute(new Float32Array(3 * 2 * 600), 3));
      lines = new THREE.LineSegments(lg, new THREE.LineBasicMaterial({ color: T.muted, transparent: true, opacity: 0.75 })); lines.frustumCulled = false; grp.add(lines);
      vacM = dots(grp, NY, 0.12, COL.face, { opacity: 0.6 });
      const lm = mStd(T.hi);
      hz = Array.from({ length: NY }, () => { const m = new THREE.Mesh(GEO.cyl, lm); grp.add(m); return m; });
      vt = Array.from({ length: NY - 1 }, () => { const m = new THREE.Mesh(GEO.cyl, lm); m.rotation.x = Math.PI / 2; grp.add(m); return m; });
      env = new THREE.Mesh(GEO.cyl, mStd(COL.plane, { opacity: 0.16 })); env.renderOrder = 2; grp.add(env);
      // the active slip plane, drawn while the whole line sits on one plane
      const sw = (KMAX - KMIN + 1.6) * B, sd = NY * B + 0.2;
      slipP = new THREE.Mesh(new THREE.PlaneGeometry(sw, sd), mBasic(T.hi, { opacity: 0.1, side: THREE.DoubleSide, depthWrite: false })); slipP.position.x = (KMIN + KMAX + 1) * B / 2; slipP.renderOrder = 4; grp.add(slipP);
      slipL = label(grp, tx('slip plane', '滑移面'), V3(0, 0, 0), { size: 0.16, color: T.hi });
      perpL = label(grp, '⊥', V3(0, 0, 0), { size: 0.3, color: T.hi });
      jogL = label(grp, tx('jog', '割階'), V3(0, 0, 0), { size: 0.2, color: T.hi });
      label(grp, tx('precipitate', '析出物'), V3(2 * B, Y0 - 0.55, -0.5 * B - 0.62), { size: 0.2, color: COL.plane });
      const yF = Y0 - 0.45, zT = RMAX * B + 0.42, zB = RMIN * B - 0.42;
      arrow(grp, V3(0.9, yF, zT), V3(2.4, yF, zT), 0.035, T.muted); arrow(grp, V3(-0.9, yF, zB), V3(-2.4, yF, zB), 0.035, T.muted);
      label(grp, 'τ', V3(2.65, yF, zT), { size: 0.26, color: T.muted }); label(grp, 'τ', V3(-2.65, yF, zB), { size: 0.26, color: T.muted });
      makePaths();
    }
    // Timeline → state
    function state(u) {
      const rr = rate(), rc = Math.min(rr, 2.5), pMax = Math.min(1, rr);
      const p = clamp((u - UC) * rc / CW, 0, pMax), uE = UC + CW / rc, done = rr >= 1;
      let xc;
      if (u < UC) xc = XS + (KC * B - XS) * smooth(0, U1, u);
      else if (done && u > uE + 0.02) xc = KC * B + (XE - KC * B) * smooth(uE + 0.02, Math.max(uE + 0.1, 0.96), u);
      else xc = KC * B;
      const eP = Array.from({ length: NY }, (_, j) => clamp((p - ORDER.indexOf(j) * STEP) / EVL, 0, 1));
      const nUp = eP.filter(e => e >= 1).length;
      const stage = u < U1 ? 0 : p <= 0 ? 1 : (done && u > uE + 0.02) ? 3 : (!done && u >= UC + CW) ? 4 : 2;
      return { rr, xc, eP, nUp, stage, glide: u < UC || (done && u > uE + 0.02) };
    }
    function update() {
      if (!grp) return;
      const S = state(st.u), L = lev(), neg = mode === 'neg';
      let ni = 0, ne = 0, np = 0, nv = 0, fi = 0, fe = 0, fp = 0, j = 0; const preSum = [0, 0, 0], front = [];
      const put = (kind, x, y, z, s = 1, still = true) => {
        if (j === 0) {
          if (kind === 'e') extF.put(fe++, x, y, z, s); else if (kind === 'p') preF.put(fp++, x, y, z, s); else latF.put(fi++, x, y, z, s);
          if (still && s > 0.5) front.push([x, z]);
        } else if (kind === 'e') extM.put(ne++, x, y, z, s);
        else if (kind === 'p') preM.put(np++, x, y, z, s);
        else latM.put(ni++, x, y, z, s);
        if (kind === 'p') { preSum[0] += x; preSum[1] += z; preSum[2]++; }
      };
      const zcs = [];
      for (j = 0; j < NY; j++) {
        const y = Y0 + j * B, e = neg ? 1 - S.eP[j] : S.eP[j], g = smooth(0.8, 1, e), zc = (L - 0.5 + g) * B, xc = S.xc;
        zcs.push(zc);
        const started = e > 0 || neg; // once a slice has an event under way (or done), its extra atom is the one at KC
        const kx = started ? KC : Math.round(xc / B), kGl = Math.round(xc / B);
        const P = paths[j], n = P.length - 1, hp = clamp(e / 0.7, 0, 1) * n;
        const onPath = new Set(P.slice(1).map(q => q[0] + ',' + q[1]));
        for (let row = RMIN; row <= RMAX; row++) {
          const z = row * B;
          if (row > L) {
            for (let k = KMIN; k <= KMAX + 1; k++) { // the precipitate is hard: it moves as one block, by the displacement at its centre, instead of being spread by the half-plane
              if (isPre(row, (k - 0.5) * B)) { const wP = B * (0.42 + 0.55 * Math.max(0.5, -zc / B)); put('p', (k - 0.5) * B + B * (1 - sig(PC - xc, wP)), y, z); }
              else put(k === kGl ? 'e' : 'l', upper(row, k, xc, zc), y, z);
            }
          } else if (row === L) {
            for (let k = KMIN; k <= KMAX + 1; k++) {
              if (k === kx && e > 0) continue; // the edge atom is drawn by the event below
              const kl = k < kx ? k : k - 1, x = upper(row, k, xc, zc) * (1 - g) + lower(row, kl, xc, zc) * g;
              put(isPre(row, (kl + 0.5) * B) ? 'p' : g < 0.5 && k === kGl ? 'e' : 'l', x, y, z);
            }
          } else {
            for (let k = KMIN; k <= KMAX; k++) { if (onPath.has(row + ',' + k)) continue; put(isPre(row, (k + 0.5) * B) ? 'p' : 'l', lower(row, k, xc, zc), y, z); }
          }
        }
        // path atoms: hop i (0-based) moves the atom on P[i+1] into the vacancy on P[i]
        const site = q => [lower(q[0], q[1], xc, zc), q[0] * B];
        for (let m = 1; m <= n; m++) {
          const f = smooth(0, 1, clamp(hp - (m - 1), 0, 1)), a = site(P[m]), b = site(P[m - 1]);
          const s = m === 1 ? 1 - smooth(0.4, 1, f) : 1;
          if (s > 0.02) put('l', a[0] + (b[0] - a[0]) * f, y, a[1] + (b[1] - a[1]) * f, s, f <= 0 || f >= 1);
        }
        // the edge atom of the half-plane and the vacancy
        if (e > 0) {
          const top = [upper(L, KC, xc, zc), L * B], bot = site(P[n]), f = smooth(0.7, 0.8, e);
          put(e < 0.8 ? 'e' : 'l', top[0] + (bot[0] - top[0]) * f, y, top[1] + (bot[1] - top[1]) * f, 1, f <= 0 || f >= 1);
          if (e < 0.9) {
            let vp, vs = 1;
            if (e < 0.7) { const i = Math.min(n - 1, Math.floor(hp)), t = smooth(0, 1, hp - i), a = site(P[i]), b = site(P[i + 1]); vp = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]; vs = smooth(0, 0.5, hp); }
            else { vp = [bot[0] + (top[0] - bot[0]) * f, bot[1] + (top[1] - bot[1]) * f]; vs = 1 - smooth(0.8, 0.9, e); }
            if (vs > 0.02) vacM.put(nv++, vp[0], y, vp[1], vs);
          }
        }
        // dislocation line: one piece per slice, end pieces run a little past the block
        const ext = j === 0 || j === NY - 1 ? 0.3 : 0, yc = y + (j === 0 ? -ext / 2 : j === NY - 1 ? ext / 2 : 0);
        hz[j].position.set(xc, yc, zc); hz[j].scale.set(0.04, B + ext, 0.04);
      }
      latM.done(ni); extM.done(ne); preM.done(np); vacM.done(nv); latF.done(fi); extF.done(fe); preF.done(fp);
      // lattice lines on the front slice: along each row, and from every atom up to the nearest atom in the row above.
      // The bottom atom of the extra half-plane has nothing below it, which is the ⊥.
      const rows = new Map();
      front.forEach(q => { const r = Math.round(q[1] / B); if (Math.abs(q[1] - r * B) < 0.04) { if (!rows.has(r)) rows.set(r, []); rows.get(r).push(q[0]); } });
      const LP = lines.geometry.attributes.position.array, yL = Y0 - 0.01; let nl = 0;
      const seg2 = (x1, z1, x2, z2) => { if (nl >= 600) return; LP.set([x1, yL, z1, x2, yL, z2], nl * 6); nl++; };
      rows.forEach((xs, r) => {
        xs.sort((p1, p2) => p1 - p2);
        for (let i = 1; i < xs.length; i++) if (xs[i] - xs[i - 1] < 1.5 * B) seg2(xs[i - 1], r * B, xs[i], r * B);
        const up = rows.get(r + 1); if (!up) return;
        xs.forEach(x => { let best = null; up.forEach(u => { if (best === null || Math.abs(u - x) < Math.abs(best - x)) best = u; }); if (best !== null && Math.abs(best - x) < 0.6 * B) seg2(x, r * B, best, (r + 1) * B); });
      });
      lines.geometry.setDrawRange(0, nl * 2); lines.geometry.attributes.position.needsUpdate = true;
      let jogAt = -1;
      for (let j = 0; j < NY - 1; j++) {
        const d = zcs[j + 1] - zcs[j], m = vt[j]; m.visible = Math.abs(d) > 0.02;
        if (m.visible) { m.position.set(S.xc, Y0 + (j + 0.5) * B, (zcs[j] + zcs[j + 1]) / 2); m.scale.set(0.05, Math.abs(d), 0.05); if (jogAt < 0 || Math.abs(j - 2.5) > Math.abs(jogAt - 2.5)) jogAt = j; }
      }
      jogL.visible = jogAt >= 0;
      if (jogAt >= 0) jogL.position.set(S.xc + 0.45, Y0 + (jogAt + 0.5) * B, Math.max(zcs[jogAt], zcs[jogAt + 1]) + 0.25);
      perpL.position.set(S.xc, Y0 - 0.5, zcs[0] - 0.05);
      const flat = Math.max(...zcs) - Math.min(...zcs) < 0.01;
      slipP.visible = slipL.visible = flat; slipP.position.z = zcs[0]; slipL.position.set((KMIN - 1.3) * B, Y0 - 0.3, zcs[0]);
      if (preSum[2]) { env.position.set(preSum[0] / preSum[2], 0, preSum[1] / preSum[2]); env.scale.set(0.8 * B, NY * B + 0.1, 0.8 * B); }
      v.dirty = true; text(S);
    }
    function text(S) {
      const neg = mode === 'neg', rs = S.rr >= 100 ? Math.round(S.rr).toLocaleString('en-US') : S.rr >= 0.01 ? S.rr.toPrecision(2) : sci(S.rr, 1);
      $('#cl-T-v').textContent = (+tS.value).toFixed(2);
      const key = [mode, S.stage, S.nUp, rs, LANG].join('|'); if (key === shown) return; shown = key;
      const T0 = [
        [tx('Glide', '滑移'), tx('The shear stress τ pushes the edge dislocation along its slip plane. The line (red) runs through the whole block, into the screen.', '剪應力 τ 推著刃差排沿滑移面前進。差排線（紅色）貫穿整個原子塊，往螢幕裡面延伸。')],
        [tx('Blocked by the precipitate', '被析出物擋住'), tx('The slip plane (red sheet) runs straight through a precipitate (purple), one atom layer above it and one below, along the whole line. The dislocation would have to cut the particle, so it stops.', '滑移面（紅色薄片）正好穿過析出物（紫色），析出物在滑移面上下各佔一層原子，沿整條差排線都有。差排要過去就得把析出物切開，所以停住了。')],
        neg ? [tx('Climbing down, site by site', '一點一點往下攀移'), tx('An atom from the crystal below jumps onto the edge of the extra half-plane, and the vacancy it leaves (green) diffuses away. That spot of the line steps one plane down. The step between the moved and unmoved parts is a jog, and it runs back along the line.', '下方晶體的一顆原子跳到多餘半原子面的邊緣，留下的空位（綠色）擴散離開。差排線上這一點就往下移一層。移過和還沒移的部分之間的台階就是割階，它沿著差排線往後推進。')]
          : [tx('Climbing up, site by site', '一點一點往上攀移'), tx('A vacancy (green) diffuses in from below. When it reaches the line, the bottom atom of the extra half-plane jumps into it, and that spot of the line steps one plane up. The step between the climbed and unclimbed parts is a jog, and it runs back along the line as more vacancies arrive.', '空位（綠色）從下方擴散過來。它一碰到差排線，多餘半原子面最下面那顆原子就跳進去，差排線上這一點就往上爬一層。爬上去和還沒爬的部分之間的台階就是割階；空位陸續來到，割階沿著差排線往後推進。')],
        [tx('Glide on', '繼續滑移'), neg ? tx('The whole line is one plane lower. Its new slip plane (red sheet) runs just under the precipitate and never crosses it, so it glides on. The precipitate sits in the crystal above the plane: as the line passes underneath, the whole particle shifts one b with that crystal and is never cut.', '整條線低了一層。新的滑移面（紅色薄片）剛好從析出物下面經過，不和它相交，所以差排可以繼續滑。析出物整個在滑移面上方的晶體裡：差排從底下經過時，析出物跟著上方晶體整塊移動一個 b，沒有被切開。') : tx('The whole line is one plane higher. Its new slip plane (red sheet) runs just over the precipitate and never crosses it, so it glides on. The precipitate stays in the crystal below the plane and is never cut.', '整條線高了一層。新的滑移面（紅色薄片）剛好從析出物上面經過，不和它相交，所以差排可以繼續滑。析出物留在滑移面下方的晶體裡，沒有被切開。')],
        [tx('Stuck: vacancies too slow', '卡住了：空位來得太慢'), tx(`In the time that is enough at 0.55 T<sub>m</sub>, ${S.nUp ? `only ${S.nUp} of the ${NY} sites along the line have moved. The rest of the line is` : `not one of the ${NY} sites along the line has moved. The whole line is`} still held by the precipitate, so the dislocation cannot glide on and this creep mechanism stalls. Raise the temperature.`, `在 0.55 T<sub>m</sub> 時足夠移完的時間裡，${S.nUp ? `差排線上 ${NY} 個位置只移了 ${S.nUp} 個，其餘部分` : `差排線上 ${NY} 個位置一個都還沒移，整條線`}還被析出物擋著。差排沒辦法繼續滑，這種潛變機制就停了。把溫度調高試試。`)]
      ][S.stage];
      info.innerHTML = `<p><b>${T0[0]}</b></p><p>${T0[1]}</p><dl class="stats"><dt>${tx('Vacancy jump rate', '空位跳躍頻率')}</dt><dd>${tx(`${rs} × the rate at 0.55 T<sub>m</sub>`, `0.55 T<sub>m</sub> 時的 ${rs} 倍`)}</dd><dt>${neg ? tx('Moved down', '已往下移') : tx('Climbed', '已攀移')}</dt><dd>${S.nUp} / ${NY} ${tx('sites along the line', '個位置')}</dd></dl>`;
    }
    v.rebuild = () => { v.clear(); grp = null; build(); update(); };
    const st = timeline(v, { play: '#cl-play', u: '#cl-u' }, () => 22, update);
    tS.addEventListener('input', () => { shown = ''; update(); });
    seg($('#cl-m'), m => { mode = m; st.u = REDUCED ? 0.92 : 0; shown = ''; v.rebuild(); st.sync(); });
    v.lazy(() => { v.rebuild(); v.frame(V3(0, 0, -0.3), 3.2, [0.22, -1, 0.14]); });
    onLang(() => { shown = ''; v.rebuild(); });
  }

  /* =====================================================================
     08 Deformation map (2D) and Larson–Miller (2D)
     ===================================================================== */
  function secMap() {
    const tS = $('#dm-T'), sS = $('#dm-s'), info = $('#dm-info'), cv = $('#dm-cv'); let box = null;
    // qualitative map: the slip line runs across every temperature; the diffusional/power-law boundary starts on it at 0.4 T_m and falls with T
    const TC = 0.4, TN = 0.5, yieldS = T0 => 0.86 - 0.12 * T0, splitS = T0 => yieldS(TC) - 0.51 * (T0 - TC) / (1 - TC);
    const region = (T0, s) => (s >= yieldS(T0) ? 'pl' : T0 < TC ? 'el' : s >= splitS(T0) ? 'ds' : T0 < TN ? 'co' : 'nh');
    const RG = {
      el: ['Elastic only', '只有彈性', 'Cold and lightly loaded: creep is essentially absent and all strain is elastic, recovered on unloading.', '溫度低、負載輕：幾乎沒有潛變，應變全是彈性的，卸載後就恢復。'],
      pl: ['Plastic deformation (slip)', '塑性變形（滑移）', 'The stress is above the yield strength: the metal yields at once by ordinary dislocation slip, as in Chapter 6, whatever the temperature. This is not creep: it does not wait for time.', '應力已經超過降伏強度：不論溫度多高，金屬都立刻以第 6 章那種一般的差排滑移降伏。這不是潛變，不必等時間。'],
      co: ['Coble creep', 'Coble 潛變', 'Above about 0.4 T<sub>m</sub>, at low stress, atoms and vacancies already move along the grain boundaries, though not yet through the lattice. ε̇ ∝ σ d<sup>−3</sup>: halve the grain size and the rate rises eightfold.', '約 0.4 T<sub>m</sub> 以上、低應力時，原子與空位已經能沿晶界移動，只是還穿不過晶格。ε̇ ∝ σ d<sup>−3</sup>：晶粒尺寸減半，速率變成八倍。'],
      nh: ['Diffusional creep: Nabarro–Herring (and Coble)', '擴散潛變：Nabarro–Herring（加上 Coble）', 'Above 0.5 T<sub>m</sub>, at low stress, atoms also diffuse through the lattice from compressed to tensile faces: ε̇ ∝ σ d<sup>−2</sup>. Coble creep along the boundaries still adds to it and wins in fine grains.', '0.5 T<sub>m</sub> 以上、低應力時，原子也能穿過晶格，從受壓的面擴散到受拉的面：ε̇ ∝ σ d<sup>−2</sup>。沿晶界的 Coble 潛變照樣疊加上去，晶粒細時以它為主。'],
      ds: ['Power-law dislocation creep', '冪律差排潛變', 'Above about 0.5–0.6 T<sub>m</sub>, at medium to high stress: dislocations glide until blocked and climb past obstacles with the help of vacancies. ε̇ ∝ σ<sup>m</sup> with m ≈ 3–5 and no grain-size term, so the rate rises steeply with stress.', '約 0.5–0.6 T<sub>m</sub> 以上、中高應力：差排滑移到被擋住，再靠空位幫忙攀移越過障礙物。ε̇ ∝ σ<sup>m</sup>，m ≈ 3–5，沒有晶粒尺寸項，所以速率隨應力急遽上升。']
    };
    function paint(x, W, H) {
      blank(x, W, H); box = [44, 14, W - 14, H - 40];
      const { X, Y } = frame2d(x, box, [0, 1], [0, 1], { xt: [0, 0.2, 0.4, 0.5, 0.6, 0.8, 1].map(t => [t, t.toFixed(1)]), yt: [], xl: tx('Temperature T / T_m', '溫度 T / T_m'), yl: tx('Stress (low → high)', '應力（低 → 高）'), ylOff: 22 });
      const fill = (pts, c, a) => { x.fillStyle = c; x.globalAlpha = a; x.beginPath(); pts.forEach((p, i) => (i ? x.lineTo(X(p[0]), Y(p[1])) : x.moveTo(X(p[0]), Y(p[1])))); x.closePath(); x.fill(); x.globalAlpha = 1; };
      const ys = yieldS, sp = splitS;
      fill([[0, 0], [TC, 0], [TC, ys(TC)], [0, ys(0)]], COL.corner, 0.12);
      fill([[0, ys(0)], [1, ys(1)], [1, 1], [0, 1]], COL.plane, 0.16);
      fill([[TC, 0], [TN, 0], [TN, sp(TN)], [TC, sp(TC)]], COL.face, 0.09);
      fill([[TN, 0], [1, 0], [1, sp(1)], [TN, sp(TN)]], COL.face, 0.2);
      fill([[TC, sp(TC)], [1, sp(1)], [1, ys(1)], [TC, ys(TC)]], COL.body, 0.16);
      x.strokeStyle = T.line; x.lineWidth = 1.2; x.beginPath();
      x.moveTo(X(0), Y(ys(0))); x.lineTo(X(1), Y(ys(1)));
      x.moveTo(X(TC), Y(0)); x.lineTo(X(TC), Y(ys(TC)));
      x.moveTo(X(TC), Y(sp(TC))); x.lineTo(X(1), Y(sp(1)));
      x.moveTo(X(TN), Y(0)); x.lineTo(X(TN), Y(sp(TN))); x.stroke();
      x.font = FONT(600, 11); x.fillStyle = T.ink; x.textAlign = 'center';
      x.fillText(tx('elastic', '彈性'), X(TC / 2), Y(ys(0) / 2)); x.fillText(tx('plastic (ordinary slip)', '塑性（一般滑移）'), X(0.5), Y((1 + ys(0.5)) / 2) + 4);
      x.save(); x.translate(X((TC + TN) / 2) + 4, Y(0.25)); x.rotate(-Math.PI / 2); x.fillText('Coble', 0, 0); x.restore();
      x.fillText('Nabarro–Herring', X(0.75), Y(0.2)); x.font = FONT(500, 10); x.fillStyle = T.muted; x.fillText(tx('(+ Coble)', '（+ Coble）'), X(0.75), Y(0.2) + 14);
      x.font = FONT(600, 11); x.fillStyle = T.ink; x.fillText(tx('power-law creep', '冪律潛變'), X(0.8), Y(0.6)); x.font = FONT(500, 10); x.fillStyle = T.muted; x.fillText(tx('(dislocation glide + climb)', '（差排滑移＋攀移）'), X(0.8), Y(0.6) + 14);
      const T0 = +tS.value, s = +sS.value; x.fillStyle = T.hi; x.beginPath(); x.arc(X(T0), Y(s), 6, 0, 7); x.fill(); x.strokeStyle = T.stage; x.lineWidth = 2; x.stroke();
    }
    function text() {
      const T0 = +tS.value, s = +sS.value, r = RG[region(T0, s)];
      $('#dm-T-v').textContent = T0.toFixed(2); $('#dm-s-v').textContent = s < 0.33 ? tx('low', '低') : s < 0.66 ? tx('medium', '中') : tx('high', '高');
      info.innerHTML = tx(`<p><b>${r[0]}</b></p><p>${r[2]}</p>`, `<p><b>${r[1]}</b></p><p>${r[3]}</p>`);
    }
    const draw = canvas2d(cv, paint);
    [tS, sS].forEach(e => e.addEventListener('input', () => { draw(); text(); }));
    cv.addEventListener('click', e => {
      if (!box) return; const r = cv.getBoundingClientRect(), px = e.clientX - r.left, py = e.clientY - r.top;
      tS.value = clamp((px - box[0]) / (box[2] - box[0]), 0, 1).toFixed(2); sS.value = clamp((box[3] - py) / (box[3] - box[1]), 0, 1).toFixed(2); draw(); text();
    });
    text(); onLang(text);
    return () => draw();
  }
  function secLM() {
    const tS = $('#lm-T'), lS = $('#lm-t'), info = $('#lm-info'); let ex = 'cm';
    const P = () => (+tS.value + 273) * (20 + +lS.value);
    function paint(x, W, H) {
      blank(x, W, H); const box = [52, 14, W - 16, H - 42];
      const { X, Y } = frame2d(x, box, [500, 1150], [-1, 5], { xt: [500, 600, 700, 800, 900, 1000, 1100].map(t => [t, String(t)]), yt: decades(-1, 5).map(t => [t[0], t[0] >= 0 ? String(10 ** t[0]) : '0.1']), xl: tx('Temperature (°C)', '溫度（°C）'), yl: tx('Rupture time t_r (h)', '斷裂時間 t_r（h）'), ylOff: 44 });
      x.save(); x.beginPath(); x.rect(box[0], box[1], box[2] - box[0], box[3] - box[1]); x.clip();
      const iso = (p, c, w, a) => { x.strokeStyle = c; x.lineWidth = w; x.globalAlpha = a; x.beginPath(); for (let T0 = 500; T0 <= 1150; T0 += 5) { const lt = p / (T0 + 273) - 20, q = [X(T0), Y(lt)]; T0 === 500 ? x.moveTo(...q) : x.lineTo(...q); } x.stroke(); x.globalAlpha = 1; };
      x.font = MFONT(400, 9); x.fillStyle = T.muted; x.textAlign = 'left';
      for (let p = 16000; p <= 32000; p += 1000) { iso(p, T.muted, 1, 0.45); const T0 = p / 25 - 273; if (T0 > 520 && T0 < 1130 && p % 2000 === 0) x.fillText(`${p / 1000}k`, X(T0) + 3, Y(5) + 10); }
      const p0 = P(); iso(p0, COL.body, 2.4, 1);
      x.restore();
      x.fillStyle = T.hi; x.beginPath(); x.arc(X(+tS.value), Y(+lS.value), 6, 0, 7); x.fill();
      x.font = FONT(500, 11); x.fillStyle = COL.body; x.textAlign = 'left'; x.fillText(`P = ${(p0 / 1000).toFixed(1)} × 10³ K·h`, X(+tS.value) + 10, Y(+lS.value) - 8);
    }
    function text() {
      const Tc = +tS.value, lt = +lS.value, t = 10 ** lt, p = P(), TF = Tc * 9 / 5 + 32, PR = (TF + 460) * (20 + lt);
      $('#lm-T-v').textContent = `${Tc} °C = ${Tc + 273} K`; $('#lm-t-v').textContent = `${t < 10 ? t.toPrecision(2) : Math.round(t).toLocaleString('en-US')} h`;
      const T2 = Tc - 80, t2 = 10 ** (p / (T2 + 273) - 20), t2s = t2 >= 1e5 ? sci(t2, 1) : t2 >= 10 ? Math.round(t2).toLocaleString('en-US') : t2.toPrecision(2);
      const exNote = ex === 'cm' ? tx('Example 7.4: DS CM 247 at 207 MPa, P = 27.8 × 10³ K·h (read off slide 51). At 980 °C the answer is 155 h.', '例題 7.4：DS CM 247 在 207 MPa，P = 27.8 × 10³ K·h（從投影片第 51 頁的圖讀出）。980 °C 時答案是 155 h。')
        : tx('Slide 52: γ-TiAl at 40 ksi, 1200 °F. The chart is in Rankine: P = (1200 + 460)(20 + log t) = 38 000 gives t = 776 h for 0.2% creep strain.', '投影片第 52 頁：γ-TiAl 在 40 ksi、1200 °F。這張圖用 Rankine：P = (1200 + 460)(20 + log t) = 38 000，得到 0.2% 潛變應變的時間 t = 776 h。');
      info.innerHTML = `<p>${TeX`P = (${Tc} + 273)(20 + ${lt.toFixed(2)}) = ${(p / 1000).toFixed(2)}\times10^{3}\ \text{K}\cdot\text{h}`}</p><dl class="stats"><dt>${tx('Same P in Rankine-hours', '換成 Rankine·h')}</dt><dd>${Math.round(PR).toLocaleString('en-US')} (${TF.toFixed(0)} °F)</dd><dt>${tx(`Same P, 80 °C cooler (${T2} °C)`, `同一個 P、低 80 °C（${T2} °C）`)}</dt><dd>t<sub>r</sub> ≈ ${t2s} h</dd></dl><p>${exNote}</p>`;
      renderTeX(info);
    }
    const draw = canvas2d($('#lm-cv'), paint);
    const setEx = k => { ex = k; if (k === 'cm') { tS.value = 980; lS.value = (27800 / 1253 - 20).toFixed(2); } else { tS.value = Math.round((1200 - 32) * 5 / 9); lS.value = Math.log10(776).toFixed(2); } draw(); text(); };
    seg($('#lm-ex'), setEx);
    [tS, lS].forEach(e => e.addEventListener('input', () => { draw(); text(); }));
    text(); onLang(text);
    return () => draw();
  }

  /* =====================================================================
     02-1 Charpy V-notch impact test (3D)
     ===================================================================== */
  function secCharpy() {
    let mode = 'brit';
    const v = new Viewer($('#v-charpy'), { view: [0.35, -1, 0.25], label: () => tx('Charpy impact pendulum swinging from height h to break a V-notched bar and rising to h prime', 'Charpy 衝擊擺錘從高度 h 落下打斷 V 型缺口試片，並回擺至高度 h′') });
    const info = $('#ch-info'); let shown = '';
    const STEEL = '#596370', STEEL2 = '#47515d';
    const XP = 0, ZP = 1.55, LP = 2.60, TH0 = 115 * D2R; // pendulum pivot & length
    const ZSPEC = ZP - LP; // specimen center z = -1.05
    // Specimen sits at x = SX so the hammer face (x = +0.17 at the bottom of the swing) just meets its back face.
    // Each half pivots about the inner edge of its anvil (PX, ±PY) and leaves through the gap between the anvils.
    const SX = 0.32, PX = SX + 0.15, PY = 0.58, FRAME_Y = 0.95;
    let pend = null, ptr = null, halfL = null, halfR = null, fracL = null, fracR = null, hMarks = null;

    function buildHalf(sgn) {
      // Half-bar along Y (length 1.25 each, meeting at y = 0). Cross section in X-Z is 0.30 x 0.30; V-notch on +X face near y = 0.
      const g = new THREE.Group();
      const s = new THREE.Shape();
      // Shape in (X, Y), extruded along Z (height 0.30); the V-notch is on the +X face
      if (sgn < 0) {
        s.moveTo(-0.15, -1.25); s.lineTo(0.15, -1.25); s.lineTo(0.15, -0.09); s.lineTo(0.03, 0); s.lineTo(-0.15, 0); s.closePath();
      } else {
        s.moveTo(-0.15, 0); s.lineTo(0.03, 0); s.lineTo(0.15, 0.09); s.lineTo(0.15, 1.25); s.lineTo(-0.15, 1.25); s.closePath();
      }
      const geo = new THREE.ExtrudeGeometry(s, { depth: 0.30, bevelEnabled: false });
      geo.translate(SX, 0, -0.15);
      const bar = new THREE.Mesh(geo, mMetal(METAL)); g.add(bar);
      // Fracture face patch at y = 0 (from x = -0.15 to 0.03, z in [-0.15, 0.15])
      const fg = new THREE.PlaneGeometry(0.18, 0.30); fg.rotateX(sgn < 0 ? Math.PI / 2 : -Math.PI / 2);
      const fm = new THREE.Mesh(fg, mStd(mode === 'duct' ? T.hi : tint(METAL, '#ffffff', 0.35), { rough: mode === 'duct' ? 0.85 : 0.25 }));
      fm.position.set(SX - 0.06, sgn < 0 ? -0.002 : 0.002, 0); fm.visible = false; g.add(fm);
      g.userData.fm = fm;
      return g;
    }

    function build() {
      v.clear();
      // Base & back columns (behind the pendulum at y = FRAME_Y, clear of the broken halves)
      const base = new THREE.Mesh(new THREE.BoxGeometry(3.8, 2.1, 0.24), mMetal(STEEL2));
      base.position.set(0, 0.1, -1.48); v.root.add(base);
      [-1.15, 1.15].forEach(x => {
        const col = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.26, 3.25), mMetal(STEEL));
        col.position.set(x, FRAME_Y, 0.15); v.root.add(col);
      });
      // Top crossbeam & shaft
      const topB = new THREE.Mesh(new THREE.BoxGeometry(2.7, 0.32, 0.24), mMetal(STEEL));
      topB.position.set(0, FRAME_Y, ZP + 0.18); v.root.add(topB);
      rod(v.root, V3(XP, -0.32, ZP), V3(XP, FRAME_Y, ZP), 0.09, mMetal(STEEL2));
      // Twin anvils behind the specimen ends (+X side), so the pendulum strikes from -X toward +X
      [-0.75, 0.75].forEach(y => {
        const anv = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.34, 0.44), mMetal(STEEL));
        anv.position.set(PX + 0.21, y, ZSPEC - 0.14); v.root.add(anv);
      });
      // Dial arc at the top front
      const arcPts = [];
      for (let i = 0; i <= 48; i++) {
        const a = -TH0 + (2 * TH0) * i / 48;
        arcPts.push(V3(XP + 0.62 * Math.sin(a), -0.34, ZP - 0.62 * Math.cos(a)));
      }
      v.root.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(arcPts), new THREE.LineBasicMaterial({ color: T.line })));
      // Pointer (red) indicating highest angle reached
      ptr = new THREE.Group(); ptr.position.set(XP, -0.36, ZP); v.root.add(ptr);
      rod(ptr, V3(0, 0, 0), V3(0, 0, -0.68), 0.028, mStd(T.hi));
      // Pendulum arm + orange hammer head
      pend = new THREE.Group(); pend.position.set(XP, 0, ZP); v.root.add(pend);
      rod(pend, V3(0, 0, 0), V3(0, 0, -LP + 0.12), 0.055, mMetal(STEEL));
      const head = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.38, 0.46), mStd(COL.body, { rough: 0.4 }));
      head.position.set(0, 0, -LP); pend.add(head);
      // Two halves of the notched specimen
      halfL = buildHalf(-1); halfR = buildHalf(1);
      fracL = halfL.userData.fm; fracR = halfR.userData.fm;
      v.root.add(halfL); v.root.add(halfR);
      // Height guides (h and h')
      hMarks = new THREE.Group(); v.root.add(hMarks);
      const z0 = ZP - LP * Math.cos(TH0);
      const e = mode === 'duct' ? 0.84 : 0.08, hp = LP * (1 - Math.cos(TH0)) * (1 - e);
      const th1 = Math.acos(clamp(1 - hp / LP, -1, 1)), z1 = ZP - LP * Math.cos(th1);
      const x0 = XP - LP * Math.sin(TH0), x1 = XP + LP * Math.sin(th1);
      dashed(hMarks, [[V3(x0, 0, z0), V3(-3.05, 0, z0)], [V3(x1, 0, z1), V3(3.05, 0, z1)], [V3(-3.05, 0, ZSPEC), V3(3.05, 0, ZSPEC)]], T.muted, { dash: 0.09, gap: 0.07 });
      label(hMarks, 'h', V3(-3.18, -0.1, (z0 + ZSPEC) / 2), { size: 0.24, color: T.ink });
      label(hMarks, "h′", V3(3.22, -0.1, (z1 + ZSPEC) / 2), { size: 0.24, color: T.hi });
      label(hMarks, tx('V-notch (tension side)', 'V 型缺口（受拉側）'), V3(SX + 0.7, -0.4, ZSPEC - 0.38), { size: 0.16, color: COL.plane });
    }

    // Turn a half (sg = −1 left, +1 right) by phi about its anvil edge (PX, sg·PY), then slide it by dx and drop it by dz
    function placeHalf(h, sg, phi, dx, dz) {
      const a = sg * phi, c = Math.cos(a), s = Math.sin(a), py = sg * PY;
      h.rotation.set(0, 0, a);
      h.position.set(PX - (PX * c - py * s) + dx, py - (PX * s + py * c), ZSPEC + dz);
    }

    function update() {
      if (!pend) return;
      const u = st.u, duct = mode === 'duct', e = duct ? 0.84 : 0.08;
      const th1 = Math.acos(clamp(1 - (1 - Math.cos(TH0)) * (1 - e), -1, 1));
      // Bending before the bar breaks at u = 0.48; the hammer face stays on the bar's back face while it bends
      const bendB = duct ? 0.22 : 0.02, bend = bendB * clamp((u - 0.44) / 0.04, 0, 1);
      const thC = Math.asin(PY * Math.sin(bend) / LP), thB = Math.asin(PY * Math.sin(bendB) / LP);
      let th, pt;
      if (u < 0.12) { th = -TH0; pt = 0; }
      else if (u < 0.44) { const k = smooth(0.12, 0.44, u); th = -TH0 * (1 - Math.sin(k * Math.PI / 2) ** 1.4); pt = 0; }
      else if (u < 0.50) { th = thC; pt = th; }
      else if (u < 0.84) { const k = smooth(0.50, 0.84, u); th = thB + (th1 - thB) * Math.sin(k * Math.PI / 2); pt = th; }
      else { th = th1 * (1 - 0.18 * smooth(0.84, 1.0, u)); pt = th1; }
      pend.rotation.y = -th;
      ptr.rotation.y = -pt;
      const broken = u >= 0.48;
      fracL.visible = fracR.visible = broken;
      if (!broken) { placeHalf(halfL, -1, bend, 0, 0); placeHalf(halfR, 1, bend, 0, 0); }
      else {
        // Swing quickly out of the hammer's path (to 90°), then slide out between the anvils and land on the base
        const turn = smooth(0.48, 0.53, u), slide = smooth(0.53, 0.84, u);
        const phi = bendB + (Math.PI / 2 - bendB) * turn, dx = (duct ? 0.55 : 0.95) * slide, dz = -0.16 * slide;
        placeHalf(halfL, -1, phi, dx, dz); placeHalf(halfR, 1, phi, dx, dz);
      }
      text(u); v.dirty = true;
    }

    function legend() {
      $('#ch-legend').innerHTML = tx('<span><i class="sq" style="background:var(--c-metal)"></i>Notched bar (notch on back face)</span><span><i class="sq" style="background:var(--c-body)"></i>Pendulum hammer</span><span><i class="sq" style="background:var(--hi)"></i>Peak pointer h′ · ductile fracture</span>', '<span><i class="sq" style="background:var(--c-metal)"></i>缺口試片（缺口朝背撞擊面）</span><span><i class="sq" style="background:var(--c-body)"></i>擺錘重錘</span><span><i class="sq" style="background:var(--hi)"></i>最高高度指針 h′・延性斷面</span>');
    }
    function text(u, force) {
      const ph = u < 0.12 ? 0 : u < 0.46 ? 1 : u < 0.84 ? 2 : 3;
      const key = mode + ph + LANG; if (!force && key === shown) return; shown = key;
      const pct = mode === 'duct' ? 84 : 8, hpPct = 100 - pct;
      const desc = [
        tx('Hammer raised to initial height h (potential energy Mgh). Notice the V-notch faces away from the hammer.', '擺錘拉高至起始高度 h（位能 Mgh）。注意 V 型缺口背對擺錘來向。'),
        tx('Pendulum swings down and strikes the back of the bar at maximum speed, pulling the V-notch open in tension.', '擺錘高速落下撞擊試片背面，瞬間將 V 型缺口根部受拉撐開。'),
        mode === 'duct' ? tx('Ductile bar bends plastically and absorbs 84% of Mgh before tearing; the hammer barely rises to h′ = 16% h.', '延性試片先大幅彎曲吸能（吃掉 84% Mgh），擺錘回擺高度 h′ 只剩 16% h。') : tx('Brittle bar snaps flat with almost no bending (only 8% absorbed); the hammer swings high to h′ = 92% h.', '脆性試片幾乎不彎曲就平整斷開（只吸收 8%），擺錘幾乎原高度衝上 h′ = 92% h。'),
        tx(`Pointer locks at h′ = ${hpPct}% h, recording absorbed energy E = Mg(h − h′) = ${pct}% Mgh.`, `紅色指針鎖定最高點 h′ = ${hpPct}% h，讀出吸收能量 E = Mg(h − h′) = ${pct}% Mgh。`)
      ][ph];
      info.innerHTML = `<p><b>${ph + 1}/4 · ${mode === 'duct' ? tx('Ductile (60 °C)', '延性（60 °C）') : tx('Brittle (−2 °C)', '脆性（−2 °C）')}</b></p><p>${desc}</p><dl class="stats"><dt>${tx('Absorbed energy', '吸收能量')}</dt><dd>${pct}% Mgh</dd><dt>h′ / h</dt><dd>${hpPct}%</dd></dl>`;
    }

    v.rebuild = () => { build(); update(); };
    const st = timeline(v, { play: '#ch-play', u: '#ch-u' }, () => 4.8, update);
    seg($('#ch-m'), m => { mode = m; shown = ''; if (v.init) text(st.u, true); else v.rebuild(); st.sync(); });
    v.lazy(() => { build(); v.frame(V3(0.2, 0.1, 0.1), 3.9); update(); });
    legend(); text(st.u, true);
    onLang(() => { shown = ''; legend(); if (v.init) text(st.u, true); else v.rebuild(); });
  }

  /* =====================================================================
     03-2 Fracture toughness test: CT and SENB (ASTM E399, 3D)
     ===================================================================== */
  function secKICTest() {
    let mode = 'ct';
    const v = new Viewer($('#v-kictest'), { view: [0.45, -1, 0.35], label: () => mode === 'ct' ? tx('Compact tension (CT) fracture toughness test with clevis pins, fatigue pre-crack and clip gauge', '緊湊拉伸（CT）破壞韌性試驗：插銷夾具、疲勞預裂紋與裂口張開夾式引伸計') : tx('Single-edge notched bend (SENB) three-point bend test for K_IC', '單邊缺口三點彎曲（SENB）破壞韌性試驗') });
    const info = $('#kt-info'); let shown = '';
    const STEEL = '#596370', STEEL2 = '#47515d';
    let topHalf = null, botHalf = null, preCrack = null, mainCrack = null, pz = null, cod = null, arrows = null, punch = null;

    function buildCT() {
      const B = 1.1; // thick specimen for plane strain
      // Top half (z >= 0) and bottom half (z <= 0) pivoted near tip x = 0.22
      const mkHalf = sg => {
        const g = new THREE.Group();
        const s = new THREE.Shape();
        // Profile in (X, Z): x in [-1.25, 1.35], z from 0 to 1.25; notch cut from x=-1.25 to -0.18 with gap 0.08
        if (sg > 0) {
          s.moveTo(-1.25, 0.12); s.lineTo(-0.28, 0.12); s.lineTo(-0.14, 0); s.lineTo(1.35, 0);
          s.lineTo(1.35, 1.25); s.lineTo(-1.25, 1.25); s.closePath();
        } else {
          s.moveTo(-1.25, -1.25); s.lineTo(1.35, -1.25); s.lineTo(1.35, 0); s.lineTo(-0.14, 0);
          s.lineTo(-0.28, -0.12); s.lineTo(-1.25, -0.12); s.closePath();
        }
        const hole = new THREE.Path(); hole.absarc(-0.55, sg * 0.68, 0.20, 0, Math.PI * 2, true); s.holes.push(hole);
        const geo = new THREE.ExtrudeGeometry(s, { depth: B, bevelEnabled: false });
        geo.rotateX(Math.PI / 2); geo.translate(0, B / 2, 0);
        const m = new THREE.Mesh(geo, mMetal(METAL)); g.add(m);
        // Clevis bracket + pin
        const clev = new THREE.Group();
        [-B / 2 - 0.18, B / 2 + 0.18].forEach(y => {
          const arm = new THREE.Mesh(new THREE.BoxGeometry(0.65, 0.14, 0.95), mMetal(STEEL));
          arm.position.set(-0.55, y, sg * 0.95); clev.add(arm);
        });
        const cap = new THREE.Mesh(new THREE.BoxGeometry(0.65, B + 0.5, 0.22), mMetal(STEEL2));
        cap.position.set(-0.55, 0, sg * 1.48); clev.add(cap);
        const pin = new THREE.Mesh(GEO.cyl, mMetal(STEEL2));
        pin.scale.set(0.18, B + 0.6, 0.18); pin.position.set(-0.55, 0, sg * 0.68); clev.add(pin);
        g.add(clev);
        return g;
      };
      topHalf = mkHalf(1); botHalf = mkHalf(-1);
      v.root.add(topHalf); v.root.add(botHalf);
      // Pre-crack & final crack planes
      preCrack = new THREE.Mesh(new THREE.BoxGeometry(0.40, B + 0.03, 0.035), mStd(T.hi));
      v.root.add(preCrack);
      mainCrack = new THREE.Mesh(new THREE.BoxGeometry(1.10, B + 0.03, 0.045), mStd(T.ink));
      v.root.add(mainCrack);
      pz = new THREE.Mesh(GEO.cyl, mStd(T.hi, { opacity: 0.45 }));
      pz.scale.set(0.16, B + 0.04, 0.16); pz.position.set(0.26, 0, 0); v.root.add(pz);
      // Clip-on COD gauge on the left crack mouth
      cod = new THREE.Group(); v.root.add(cod);
      const cMat = mStd(COL.plane);
      const topArm = new THREE.Mesh(new THREE.BoxGeometry(0.45, 0.18, 0.07), cMat);
      topArm.position.set(-1.42, 0, 0.16); topArm.name = 'top'; cod.add(topArm);
      const botArm = new THREE.Mesh(new THREE.BoxGeometry(0.45, 0.18, 0.07), cMat);
      botArm.position.set(-1.42, 0, -0.16); botArm.name = 'bot'; cod.add(botArm);
      const bridge = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.22, 0.42), mStd(COL.corner));
      bridge.position.set(-1.66, 0, 0); cod.add(bridge);
      arrows = new THREE.Group(); v.root.add(arrows);
      label(v.root, tx('COD gauge', 'COD 引伸計'), V3(-1.95, -0.2, 0.45), { size: 0.17, color: COL.plane });
    }

    function buildSENB() {
      const B = 0.85;
      const mkHalf = sg => {
        const g = new THREE.Group();
        const s = new THREE.Shape();
        // Left (sg < 0): x in [-2.35, 0]; Right (sg > 0): x in [0, 2.35]; bottom V-notch at x=0 from z=-0.55 to -0.22
        if (sg < 0) {
          s.moveTo(-2.35, -0.55); s.lineTo(-0.14, -0.55); s.lineTo(0, -0.22); s.lineTo(0, 0.55); s.lineTo(-2.35, 0.55); s.closePath();
        } else {
          s.moveTo(0.14, -0.55); s.lineTo(2.35, -0.55); s.lineTo(2.35, 0.55); s.lineTo(0, 0.55); s.lineTo(0, -0.22); s.closePath();
        }
        const geo = new THREE.ExtrudeGeometry(s, { depth: B, bevelEnabled: false });
        geo.rotateX(Math.PI / 2); geo.translate(0, B / 2, 0);
        g.add(new THREE.Mesh(geo, mMetal(METAL)));
        return g;
      };
      topHalf = mkHalf(-1); botHalf = mkHalf(1); // left & right halves
      v.root.add(topHalf); v.root.add(botHalf);
      // Lower support rollers
      [-1.85, 1.85].forEach(x => {
        const r = new THREE.Mesh(GEO.cyl, mMetal(STEEL)); r.scale.set(0.18, B + 0.35, 0.18); r.position.set(x, 0, -0.73); v.root.add(r);
        const pad = new THREE.Mesh(new THREE.BoxGeometry(0.6, B + 0.4, 0.18), mMetal(STEEL2)); pad.position.set(x, 0, -0.96); v.root.add(pad);
      });
      // Top center punch
      punch = new THREE.Mesh(GEO.cyl, mStd(COL.body)); punch.scale.set(0.17, B + 0.35, 0.17); punch.position.set(0, 0, 0.73); v.root.add(punch);
      preCrack = new THREE.Mesh(new THREE.BoxGeometry(0.035, B + 0.03, 0.28), mStd(T.hi)); v.root.add(preCrack);
      mainCrack = new THREE.Mesh(new THREE.BoxGeometry(0.045, B + 0.03, 0.50), mStd(T.ink)); v.root.add(mainCrack);
      pz = new THREE.Mesh(GEO.cyl, mStd(T.hi, { opacity: 0.45 })); pz.scale.set(0.14, B + 0.04, 0.14); pz.position.set(0, 0, 0.05); v.root.add(pz);
      cod = new THREE.Group(); v.root.add(cod);
      const cMat = mStd(COL.plane);
      const lArm = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.18, 0.35), cMat); lArm.position.set(-0.22, 0, -0.72); lArm.name = 'top'; cod.add(lArm);
      const rArm = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.18, 0.35), cMat); rArm.position.set(0.22, 0, -0.72); rArm.name = 'bot'; cod.add(rArm);
      const br = new THREE.Mesh(new THREE.BoxGeometry(0.55, 0.20, 0.08), mStd(COL.corner)); br.position.set(0, 0, -0.92); cod.add(br);
      arrows = new THREE.Group(); v.root.add(arrows);
      label(v.root, tx('COD gauge', 'COD 引伸計'), V3(0, -0.25, -1.25), { size: 0.17, color: COL.plane });
    }

    function update() {
      if (!topHalf) return;
      const u = st.u;
      const pre = smooth(0.03, 0.24, u), load = smooth(0.25, 0.72, u), brk = smooth(0.72, 1.0, u);
      const vib = u < 0.24 ? Math.abs(Math.sin(u * Math.PI * 22)) * 0.22 : 0;
      const fMag = u < 0.25 ? vib : (u < 0.74 ? 0.25 + 0.95 * load : 0.12 * (1 - brk));
      arrows.clear();
      if (mode === 'ct') {
        // Each half turns about a hinge in the uncracked ligament (x = XH), so the notch mouth on the left opens
        const XH = 0.8, ang = 0.04 * load + 0.22 * brk, c = Math.cos(ang), sn = Math.sin(ang);
        topHalf.position.set(XH * (1 - c), 0, XH * sn + 0.25 * brk); topHalf.rotation.set(0, ang, 0);
        botHalf.position.set(XH * (1 - c), 0, -XH * sn - 0.25 * brk); botHalf.rotation.set(0, -ang, 0);
        const pinLift = (XH + 0.55) * sn + 0.25 * brk, mouth = (XH + 1.42) * sn + 0.25 * brk;
        preCrack.scale.set(Math.max(0.01, pre), 1, 1); preCrack.position.set(-0.14 + 0.20 * pre, 0, 0); preCrack.visible = pre > 0.02 && brk < 0.1;
        const mc = smooth(0.72, 0.85, u);
        mainCrack.scale.set(Math.max(0.01, mc), 1, 1); mainCrack.position.set(0.25 + 0.55 * mc, 0, 0); mainCrack.visible = mc > 0.02 && brk < 0.35;
        pz.visible = load > 0.05 && brk < 0.15; pz.scale.setScalar(0.10 + 0.18 * load); pz.scale.y = 1.15;
        cod.children.forEach(o => { if (o.name === 'top') o.position.z = 0.16 + mouth; if (o.name === 'bot') o.position.z = -0.16 - mouth; });
        if (fMag > 0.03) [-1, 1].forEach(sg => arrow(arrows, V3(-0.55, 0, sg * (1.62 + pinLift)), V3(-0.55, 0, sg * (1.62 + pinLift + fMag)), 0.075, COL.body));
      } else {
        // Each half turns about the top-centre hinge (compression side), then the bar sinks so its ends stay on the rollers
        const HZ = 0.55, ang = 0.045 * load + 0.22 * brk, c = Math.cos(ang), sn = Math.sin(ang);
        const sink = 1.85 * sn - 1.1 * (c - 1);
        topHalf.position.set(-HZ * sn - 0.22 * brk, 0, HZ * (1 - c) - sink); topHalf.rotation.set(0, ang, 0);
        botHalf.position.set(HZ * sn + 0.22 * brk, 0, HZ * (1 - c) - sink); botHalf.rotation.set(0, -ang, 0);
        punch.position.z = 0.73 - sink;
        preCrack.scale.set(1, 1, Math.max(0.01, pre)); preCrack.position.set(0, 0, -0.22 + 0.14 * pre - sink); preCrack.visible = pre > 0.02 && brk < 0.1;
        const mc = smooth(0.72, 0.85, u);
        mainCrack.scale.set(1, 1, Math.max(0.01, mc)); mainCrack.position.set(0, 0, 0.05 + 0.25 * mc - sink); mainCrack.visible = mc > 0.02 && brk < 0.35;
        pz.visible = load > 0.05 && brk < 0.15; const ps = 0.08 + 0.16 * load; pz.scale.set(ps, 0.9, ps); pz.position.z = 0.05 - sink;
        const mouth = 1.1 * sn + 0.22 * brk;
        cod.position.z = -sink;
        cod.children.forEach(o => { if (o.name === 'top') o.position.x = -0.22 - mouth; if (o.name === 'bot') o.position.x = 0.22 + mouth; });
        if (fMag > 0.03) arrow(arrows, V3(0, 0, 0.95 + fMag - sink), V3(0, 0, 0.95 - sink), 0.075, COL.body);
      }
      text(u); v.dirty = true;
    }

    function legend() {
      $('#kt-legend').innerHTML = tx('<span><i class="sq" style="background:var(--c-metal)"></i>Thick plane-strain specimen</span><span><i class="sq" style="background:var(--hi)"></i>Fatigue pre-crack · plastic zone</span><span><i class="sq" style="background:var(--c-plane)"></i>COD clip gauge</span><span><i style="background:var(--c-body)"></i>Applied load</span>', '<span><i class="sq" style="background:var(--c-metal)"></i>厚平面應變試片</span><span><i class="sq" style="background:var(--hi)"></i>疲勞預裂紋・塑性區</span><span><i class="sq" style="background:var(--c-plane)"></i>COD 夾式引伸計</span><span><i style="background:var(--c-body)"></i>外加負載</span>');
    }
    function text(u, force) {
      const ph = u < 0.25 ? 0 : u < 0.72 ? 1 : 2;
      const key = mode + ph + LANG; if (!force && key === shown) return; shown = key;
      const desc = [
        tx('Low-load cyclic pre-cracking grows an atomically sharp fatigue crack from the machined notch tip—a blunt saw cut alone would overestimate K<sub>IC</sub>.', '先用低負載循環震出一段極尖銳的疲勞預裂紋：若只用機械切口，前端太鈍會高估 K<sub>IC</sub>。'),
        tx('Steady monotonic loading opens the crack mouth (tracked by the COD gauge) while K<sub>I</sub> climbs toward K<sub>IC</sub>.', '穩定單調載入讓裂口張開（由 COD 引伸計記錄），應力強度因子 K<sub>I</sub> 逐漸逼近臨界值 K<sub>IC</sub>。'),
        tx('The instant K<sub>I</sub> hits K<sub>IC</sub>, the crack runs unstably across the remaining ligament and the specimen splits cleanly.', 'K<sub>I</sub> 一碰到 K<sub>IC</sub>，裂紋瞬間失穩貫穿整個剩餘截面，試片脆斷分開。')
      ][ph];
      info.innerHTML = `<p><b>${ph + 1}/3 · ${mode === 'ct' ? tx('Compact tension (CT)', '緊湊拉伸（CT）') : tx('3-point bend (SENB) · not on the slides', '三點彎曲（SENB）・補充，投影片沒講')}</b></p><p>${desc}</p><dl class="stats"><dt>${tx('Standard', '規範')}</dt><dd>ASTM E399</dd><dt>${tx('Load stage', '載入階段')}</dt><dd>${ph === 0 ? tx('pre-crack', '預裂紋') : ph === 1 ? tx('loading', '載入中') : tx('K<sub>I</sub> = K<sub>IC</sub> (fracture)', 'K<sub>I</sub> = K<sub>IC</sub>（脆斷）')}</dd></dl>`;
    }

    v.rebuild = () => { v.clear(); if (mode === 'ct') buildCT(); else buildSENB(); update(); };
    const st = timeline(v, { play: '#kt-play', u: '#kt-u' }, () => 6.2, update);
    seg($('#kt-m'), m => { mode = m; shown = ''; if (v.init) text(st.u, true); else { v.rebuild(); v.frame(V3(0, 0, 0), mode === 'ct' ? 4.3 : 4.7); } st.sync(); });
    v.lazy(() => { v.rebuild(); v.frame(V3(0, 0, 0), 4.3); });
    legend(); text(st.u, true);
    onLang(() => { shown = ''; legend(); if (v.init) text(st.u, true); else v.rebuild(); });
  }

  /* =====================================================================
     05-1 Rotating-beam fatigue test (R. R. Moore, 3D)
     ===================================================================== */
  function secRotFat() {
    let mode = 'hi';
    const v = new Viewer($('#v-rotfat'), { view: [0.35, -1, 0.32], label: () => tx('R. R. Moore rotating-beam fatigue machine: the bent specimen spins under hanging weights', 'R. R. Moore 旋轉彎曲疲勞試驗機：試片受重錘彎曲並高速旋轉') });
    const info = $('#rf-info'); let shown = '';
    const STEEL = '#596370', STEEL2 = '#47515d';
    const NX = 36, NT = 48, LB = 3.0, TURNS = 20; // TURNS: revolutions shown over one play-through
    const rad = x => 0.38 - 0.16 * Math.exp(-((x / 0.65) ** 2));
    let barL = null, barR = null, tracker = null, crackGrp = null, crackArc = null, crackArcK = -1, yoke = null, weightM = null, spinGrp = null;

    function mkBarMesh(x0, x1) {
      // Side surface (NX+1 rings of NT+1 vertices) plus a centre vertex at each end, so the broken ends are solid, not hollow
      const ring = NT + 1, n = (NX + 1) * ring + 2;
      const pos = new Float32Array(n * 3), col = new Float32Array(n * 3), idx = [];
      for (let i = 0; i < NX; i++) for (let j = 0; j < NT; j++) {
        const a = i * (NT + 1) + j, b = a + NT + 1, c = b + 1, d = a + 1;
        idx.push(a, b, d, b, c, d);
      }
      const c0 = (NX + 1) * ring, c1 = c0 + 1;
      for (let j = 0; j < NT; j++) { idx.push(c0, j + 1, j); idx.push(c1, NX * ring + j, NX * ring + j + 1); }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
      geo.setIndex(idx);
      const m = new THREE.Mesh(geo, metalize(new THREE.MeshStandardMaterial({ vertexColors: true, side: THREE.DoubleSide })));
      m.userData.x0 = x0; m.userData.x1 = x1;
      v.root.add(m); return m;
    }

    // Stress colours stay fixed in space (top always compressed, bottom always stretched); the four dark stripes are
    // painted on the metal and turn with it, so the bar is seen to rotate through the fixed stress field.
    function updBarMesh(m, bend, dropZ, tilt, gapX, stressAmp, spin) {
      const pos = m.geometry.attributes.position.array, col = m.geometry.attributes.color.array;
      const x0 = m.userData.x0, x1 = m.userData.x1, left = x1 <= 0;
      const cM = new THREE.Color(METAL), cC = new THREE.Color(COL.corner), cT = new THREE.Color(T.hi), cS = new THREE.Color('#1f242b'), c = new THREE.Color();
      let k = 0;
      for (let i = 0; i <= NX; i++) {
        const x = x0 + (x1 - x0) * i / NX, r = rad(x);
        const pivotFrac = left ? (x - x0) / 1.5 : (x1 - x) / 1.5;
        const sag = -bend * (1 - (x / 1.55) ** 2) - (dropZ + tilt) * pivotFrac;
        const sFactor = stressAmp * Math.exp(-((x / 0.9) ** 2));
        for (let j = 0; j <= NT; j++) {
          const th = 2 * Math.PI * j / NT, dy = r * Math.cos(th), dz = r * Math.sin(th);
          pos[k] = x + (left ? -gapX : gapX) * pivotFrac; pos[k + 1] = dy; pos[k + 2] = sag + dz;
          const q = (dz / r) * sFactor;
          c.copy(cM);
          if (q > 0) c.lerp(cC, Math.min(1, q * 0.85)); else c.lerp(cT, Math.min(1, -q * 0.9));
          const stripe = smooth(0.55, 0.75, Math.cos(4 * (th - spin))); // four bands, each about 30° wide
          c.lerp(cS, 0.8 * stripe);
          col[k] = c.r; col[k + 1] = c.g; col[k + 2] = c.b; k += 3;
        }
      }
      // End caps: centre of the first and last ring
      [0, NX].forEach(i => {
        const x = x0 + (x1 - x0) * i / NX, pivotFrac = left ? (x - x0) / 1.5 : (x1 - x) / 1.5;
        pos[k] = x + (left ? -gapX : gapX) * pivotFrac; pos[k + 1] = 0; pos[k + 2] = -bend * (1 - (x / 1.55) ** 2) - (dropZ + tilt) * pivotFrac;
        col[k] = cM.r; col[k + 1] = cM.g; col[k + 2] = cM.b; k += 3;
      });
      m.geometry.attributes.position.needsUpdate = true; m.geometry.attributes.color.needsUpdate = true; m.geometry.computeVertexNormals();
    }

    function build() {
      v.clear();
      // Base plate
      const base = new THREE.Mesh(new THREE.BoxGeometry(5.6, 1.5, 0.22), mMetal(STEEL2));
      base.position.set(-0.2, 0, -1.65); v.root.add(base);
      // Drive motor on left & bearing pedestals
      const mot = new THREE.Mesh(new THREE.BoxGeometry(0.9, 0.9, 0.95), mMetal(STEEL));
      mot.position.set(-2.35, 0, -0.05); v.root.add(mot);
      const motStand = new THREE.Mesh(new THREE.BoxGeometry(0.8, 0.8, 1.1), mMetal(STEEL2));
      motStand.position.set(-2.35, 0, -1.05); v.root.add(motStand);
      [-1.55, 1.55].forEach(x => {
        const ped = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.65, 1.65), mMetal(STEEL));
        ped.position.set(x, 0, -0.78); v.root.add(ped);
      });
      // Everything on the spindle axis turns with the bar: drive shaft, coupling with a marker, and hex collet nuts
      spinGrp = new THREE.Group(); v.root.add(spinGrp);
      const shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.16, 0.55, 24), mMetal(STEEL2));
      shaft.rotation.z = Math.PI / 2; shaft.position.x = -1.72; spinGrp.add(shaft);
      const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.3, 0.3, 0.2, 32), mMetal(STEEL));
      hub.rotation.z = Math.PI / 2; hub.position.x = -1.86; spinGrp.add(hub);
      const mark = new THREE.Mesh(new THREE.BoxGeometry(0.21, 0.08, 0.12), mStd(T.hi));
      mark.position.set(-1.86, 0, 0.26); spinGrp.add(mark);
      [-1.25, 1.25].forEach(x => {
        const nut = new THREE.Mesh(new THREE.CylinderGeometry(0.46, 0.46, 0.14, 6), mMetal(STEEL));
        nut.rotation.z = Math.PI / 2; nut.position.x = x; spinGrp.add(nut);
      });
      // Specimen left & right halves (meet seamlessly at x = 0 until failure)
      barL = mkBarMesh(-1.5, -0.002); barR = mkBarMesh(0.002, 1.5);
      // Surface tracker sphere spinning with the waist
      tracker = new THREE.Mesh(GEO.sphere, mStd(T.hi));
      tracker.scale.setScalar(0.085); v.root.add(tracker);
      // Fatigue crack at the waist: an arc on the surface that turns with the bar and spreads around it
      crackGrp = new THREE.Group(); v.root.add(crackGrp); crackArc = null; crackArcK = -1;
      // Loading yoke + hanging dead weight
      yoke = new THREE.Group(); v.root.add(yoke);
      [-0.95, 0.95].forEach(x => {
        const brg = new THREE.Mesh(new THREE.CylinderGeometry(0.42, 0.42, 0.22, 24), mMetal(STEEL));
        brg.rotation.z = Math.PI / 2; brg.position.set(x, 0, 0); yoke.add(brg);
        rod(yoke, V3(x, 0, -0.35), V3(x, 0, -0.88), 0.045, mMetal(STEEL2));
      });
      rod(yoke, V3(-0.95, 0, -0.88), V3(0.95, 0, -0.88), 0.045, mMetal(STEEL2));
      rod(yoke, V3(0, 0, -0.88), V3(0, 0, -0.98), 0.05, mMetal(STEEL2));
      // The weight hangs 0.1 above the base and lands on it when the bar breaks
      weightM = new THREE.Mesh(new THREE.CylinderGeometry(0.36, 0.36, 0.38, 24), mStd(COL.body));
      weightM.rotation.x = Math.PI / 2; weightM.position.set(0, 0, -1.15); yoke.add(weightM);
      arrow(yoke, V3(0.65, -0.2, -0.98), V3(0.65, -0.2, -1.38), 0.05, COL.body);
      label(v.root, tx('compression (−σ)', '受壓側（−σ）'), V3(0, -0.35, 0.68), { size: 0.16, color: COL.corner });
      label(v.root, tx('tension (+σ)', '受拉側（+σ）'), V3(0, -0.35, -0.58), { size: 0.16, color: T.hi });
    }

    function update() {
      if (!barL) return;
      const u = st.u, fail = mode === 'hi' && u > 0.78;
      const fProg = fail ? smooth(0.78, 0.92, u) : 0;
      const bend = mode === 'hi' ? 0.16 : 0.09, sAmp = mode === 'hi' ? 1.0 : 0.62;
      // Broken halves droop about the outer supports; at the loading bearings (x = ±0.95) they drop as far as the yoke does
      // The motor's cut-off switch stops the spindle the moment the bar breaks
      const spin = (fail ? 0.78 : u) * TURNS * 2 * Math.PI;
      updBarMesh(barL, bend * (1 - 0.5 * fProg), 0.12 * fProg, 0.15 * fProg, 0.16 * fProg, sAmp * (1 - fProg), spin);
      updBarMesh(barR, bend * (1 - 0.5 * fProg), 0.12 * fProg, 0.15 * fProg, 0.16 * fProg, sAmp * (1 - fProg), spin);
      spinGrp.rotation.x = spin;
      const rw = rad(0);
      tracker.visible = !fail;
      tracker.position.set(0, rw * Math.cos(spin), -bend + rw * Math.sin(spin));
      const cGrow = mode === 'hi' ? smooth(0.45, 0.78, u) : 0, ck = Math.round(cGrow * 24);
      if (ck !== crackArcK) {
        crackArcK = ck;
        if (crackArc) { crackGrp.remove(crackArc); crackArc.geometry.dispose(); crackArc.material.dispose(); crackArc = null; }
        if (ck > 0) {
          const arcLen = 0.25 + (2 * Math.PI - 0.25) * ck / 24;
          crackArc = new THREE.Mesh(new THREE.TorusGeometry(rw + 0.004, 0.022, 8, 48, arcLen), mStd(T.ink));
          crackArc.rotation.y = Math.PI / 2; crackArc.rotation.z = -arcLen / 2; crackGrp.add(crackArc);
        }
      }
      crackGrp.visible = ck > 0 && !fail;
      crackGrp.position.set(0, 0, -bend); crackGrp.rotation.x = spin + Math.PI;
      yoke.position.set(0, 0, -bend * 0.6 - 0.10 * fProg);
      text(u, spin); v.dirty = true;
    }

    function legend() {
      $('#rf-legend').innerHTML = tx('<span><i class="sq" style="background:var(--c-corner)"></i>Compression (−σ)</span><span><i class="sq" style="background:var(--hi)"></i>Tension (+σ) · surface point</span><span><i class="sq" style="background:var(--c-body)"></i>Hanging load</span><span><i class="sq" style="background:#1f242b"></i>Painted stripes turn with the bar</span>', '<span><i class="sq" style="background:var(--c-corner)"></i>受壓側（−σ）</span><span><i class="sq" style="background:var(--hi)"></i>受拉側（+σ）・表面追蹤點</span><span><i class="sq" style="background:var(--c-body)"></i>懸掛重錘</span><span><i class="sq" style="background:#1f242b"></i>深色條紋隨試片轉動</span>');
    }
    function text(u, spin, force) {
      const cyc = mode === 'hi' ? Math.round(clamp(u / 0.78, 0, 1) * 4.2e5) : Math.round(u * 1e7);
      const fail = mode === 'hi' && u > 0.78;
      const sign = Math.sin(spin) >= 0 ? 'compression (−)' : 'tension (+)';
      const signZh = Math.sin(spin) >= 0 ? '受壓（−）' : '受拉（+）';
      const stg = fail ? 2 : (mode === 'hi' && u > 0.45 ? 1 : 0);
      const key = mode + stg + (Math.sin(spin) >= 0 ? 'c' : 't') + Math.round(u * 30) + LANG;
      if (!force && key === shown) return; shown = key;
      const cycStr = cyc >= 1e5 ? sci(cyc, 1) : cyc.toLocaleString('en-US');
      const desc = fail
        ? tx('Above the endurance limit (380 MPa > 310 MPa), a surface crack grows around the waist until the bar snaps.', '應力高於 1047 鋼疲勞限（380 > 310 MPa），表面裂紋沿腰部擴展，最終在約 4.2×10⁵ 次轉斷。')
        : mode === 'lo'
          ? tx('Below the endurance limit (260 MPa < 310 MPa): the red surface point cycles from +σ to −σ every turn, yet reaches 10⁷ cycles intact.', '低於疲勞限（260 < 310 MPa）：紅色表面點每轉一圈都在 +σ 與 −σ 間反覆，卻能撐過 10⁷ 次而不斷。')
          : tx('The stress field stays put (top compressed, bottom stretched) while the bar, marked by its dark stripes, turns through it. Every revolution takes the red surface point through one full tension–compression cycle (R = −1).', '應力分布固定不動（上方受壓、下方受拉），試片帶著深色條紋在其中轉動。每轉一圈，紅色追蹤點就經歷一次完整的拉壓循環（R = −1）。');
      info.innerHTML = `<p><b>${mode === 'hi' ? tx('380 MPa (above S<sub>e</sub>)', '380 MPa（高於疲勞限）') : tx('260 MPa (below S<sub>e</sub>)', '260 MPa（低於疲勞限）')}</b></p><p>${desc}</p><dl class="stats"><dt>${tx('Cycles N', '累積週次 N')}</dt><dd>${cycStr}</dd><dt>${tx('Red tracker now in', '紅點此刻位置')}</dt><dd>${tx(sign, signZh)}</dd></dl>`;
    }

    v.rebuild = () => { build(); update(); };
    const st = timeline(v, { play: '#rf-play', u: '#rf-u' }, () => 6.0, update);
    seg($('#rf-m'), m => { mode = m; shown = ''; if (v.init) text(st.u, 0, true); else v.rebuild(); st.sync(); });
    v.lazy(() => { build(); v.frame(V3(0, 0, -0.2), 4.9); update(); });
    legend(); text(st.u, 0, true);
    onLang(() => { shown = ''; legend(); if (v.init) text(st.u, 0, true); else v.rebuild(); });
  }

  /* =====================================================================
     05-3 Fatigue crack growth rate test (ASTM E647 / Paris law, 3D section)
     ===================================================================== */
  function secFCGR() {
    let mode = 'rev';
    const v = new Viewer($('#v-fcgr'), { view: [0.3, -1, 0.28], label: () => tx('Pre-cracked plate in a servo-hydraulic fatigue frame with potential-drop leads', '夾在伺服液壓疲勞機台上的預裂紋平板，附電位降探針線') });
    const info = $('#fg-info'), W = 0.75, kit = sectionKit(v, W); let shown = '';
    const STEEL = '#596370', PLATE_W = 2.6, PLATE_H = 1.5; // x in [-1.3, 1.3], z in [-1.5, 1.5]
    // Paris law parameters from Example 7.2: KIC=45, a0=1mm, af_rev=44.8mm, Nf_rev=2.79e6; W_plate=50mm
    const A = 2e-12, m = 3, KIC = 45, a0 = 0.001, WP = 0.050, NMAX = 7.0e6;
    const calcAt = u => {
      const N = u * NMAX, smax = 120, smin = mode === 'rev' ? -30 : 30, ds = smax - Math.max(smin, 0);
      const af = (KIC / smax) ** 2 / Math.PI, p = 1 - m / 2;
      const Nf = (af ** p - a0 ** p) / (p * A * ds ** m * Math.PI ** (m / 2));
      const broken = N >= Nf;
      const a = broken ? af : (a0 ** p + p * A * ds ** m * Math.PI ** (m / 2) * N) ** (1 / p);
      return { N, Nf, a, af, ds, smin, broken };
    };

    function update() {
      if (!v.radius) return;
      const u = st.u, r = calcAt(u);
      const cyc = Math.sin(u * 34 * Math.PI); // visual cycle oscillation
      const sNow = 0.5 * (120 + r.smin) + 0.5 * (120 - r.smin) * cyc;
      const open = r.broken ? 0.42 : (sNow > 0 ? 0.02 + 0.06 * (sNow / 120) : 0);
      const sep = r.broken ? 0.38 * smooth(r.Nf / NMAX, Math.min(1, r.Nf / NMAX + 0.12), u) : 0;
      const xTip = -1.3 + (r.a / WP) * PLATE_W;
      kit.begin();
      // Top & bottom servo-hydraulic grips
      kit.D('gTop', RECT(-1.45, 1.45 + open / 2 + sep, 1.45, 1.95 + open / 2 + sep), STEEL, { d: W + 0.35, metal: true });
      kit.D('gBot', RECT(-1.45, -1.95 - open / 2 - sep, 1.45, -1.45 - open / 2 - sep), STEEL, { d: W + 0.35, metal: true });
      // Cracked plate
      if (!r.broken) {
        kit.D('pTop', [[-1.3, open / 2], [xTip, 0], [1.3, 0], [1.3, PLATE_H + open / 2], [-1.3, PLATE_H + open / 2]], METAL, { metal: true });
        kit.D('pBot', [[-1.3, -PLATE_H - open / 2], [1.3, -PLATE_H - open / 2], [1.3, 0], [xTip, 0], [-1.3, -open / 2]], METAL, { metal: true });
        if (sNow > 10) {
          const pzR = 0.07 + 0.16 * (r.a / r.af) * (sNow / 120);
          kit.D('pz', ell(xTip + pzR * 0.45, 0, pzR, pzR * 0.7), T.hi, { d: W + 0.04, op: 0.65 });
        }
      } else {
        kit.D('pTop', RECT(-1.3, sep + 0.22, 1.3, PLATE_H + sep + 0.22), METAL, { metal: true });
        kit.D('pBot', RECT(-1.3, -PLATE_H - sep - 0.22, 1.3, -sep - 0.22), METAL, { metal: true });
      }
      // Potential-drop probes across crack mouth -> meter box at left
      const zOff = r.broken ? sep + 0.22 : open / 2;
      kit.D('pd1', [[-1.25, zOff + 0.16], [-1.85, 0.36], [-1.85, 0.28], [-1.25, zOff + 0.08]], COL.plane, { d: 0.18 });
      kit.D('pd2', [[-1.25, -zOff - 0.08], [-1.85, -0.28], [-1.85, -0.36], [-1.25, -zOff - 0.16]], COL.plane, { d: 0.18 });
      kit.D('box', RECT(-2.45, -0.45, -1.85, 0.45), COL.corner, { d: 0.45 });
      // Pulsing load arrows
      if (!r.broken) {
        const len = 0.2 + 0.75 * Math.abs(sNow) / 120, tens = sNow >= 0;
        const zT = 1.98 + open / 2, zB = -1.98 - open / 2;
        if (tens) {
          kit.arrowD('aT', 0, zT + 0.05, 0, zT + 0.05 + len, COL.body);
          kit.arrowD('aB', 0, zB - 0.05, 0, zB - 0.05 - len, COL.body);
        } else {
          kit.arrowD('aT', 0, zT + 0.1 + len, 0, zT + 0.1, COL.corner);
          kit.arrowD('aB', 0, zB - 0.1 - len, 0, zB - 0.1, COL.corner);
        }
      }
      kit.end();
      text(r, sNow);
    }

    function legend() {
      $('#fg-legend').innerHTML = tx('<span><i class="sq" style="background:var(--c-metal)"></i>Pre-cracked plate</span><span><i class="sq" style="background:var(--c-plane)"></i>Potential-drop leads</span><span><i style="background:var(--c-body)"></i>Tensile load (crack open)</span><span><i style="background:var(--c-corner)"></i>Compressive closure (K<sub>min</sub> = 0)</span>', '<span><i class="sq" style="background:var(--c-metal)"></i>預裂紋平板試片</span><span><i class="sq" style="background:var(--c-plane)"></i>電位降量測導線</span><span><i style="background:var(--c-body)"></i>拉應力（裂紋張開）</span><span><i style="background:var(--c-corner)"></i>壓應力閉合（K<sub>min</sub> = 0）</span>');
    }
    function text(r, sNow, force) {
      const nShow = Math.min(r.N, r.Nf);
      const closed = sNow <= 0, key = mode + r.broken + closed + Math.round(nShow / 1.5e5) + LANG;
      if (!force && key === shown) return; shown = key;
      const desc = r.broken
        ? tx(`Reached a<sub>f</sub> = ${(r.af * 1000).toFixed(1)} mm at N<sub>f</sub> = ${sci(r.Nf, 2)} cycles: K<sub>max</sub> hit K<sub>IC</sub>.`, `已在 N<sub>f</sub> = ${sci(r.Nf, 2)} 週次到達 a<sub>f</sub> = ${(r.af * 1000).toFixed(1)} mm（K<sub>max</sub> = K<sub>IC</sub>）並斷裂。`)
        : (mode === 'rev' && closed
          ? tx('Negative half-cycle (−30 MPa) presses crack faces shut: K<sub>min</sub> = 0, so effective Δσ = 120 MPa.', '壓應力半週期（−30 MPa）把裂紋面壓緊閉合：取 K<sub>min</sub> = 0，因此有效 Δσ = 120 MPa。')
          : tx(`Effective Δσ = ${r.ds} MPa drives da/dN = A(ΔK)³; potential-drop leads measure the growing crack a.`, `有效應力範圍 Δσ = ${r.ds} MPa 推動 da/dN = A(ΔK)³，電位降導線即時追蹤裂紋長度 a。`));
      info.innerHTML = `<p><b>${mode === 'rev' ? tx('+120 / −30 MPa (Ex. 7.2)', '+120／−30 MPa（例題 7.2）') : tx('+120 / +30 MPa (tension–tension)', '+120／+30 MPa（純拉循環）')}</b></p><p>${desc}</p><dl class="stats"><dt>${tx('Cycles N', '週次 N')}</dt><dd>${sci(nShow, 2)} / ${sci(r.Nf, 2)}${r.broken ? tx(' (failed)', '（已斷裂）') : ''}</dd><dt>${tx('Crack length a', '裂紋長度 a')}</dt><dd>${(r.a * 1000).toFixed(1)} / ${(r.af * 1000).toFixed(1)} mm</dd></dl>`;
    }

    v.rebuild = () => { v.clear(); kit.reset(); label(v.root, 'ΔV → a', V3(-2.15, -0.3, 0.72), { size: 0.17, color: COL.corner }); update(); };
    const st = timeline(v, { play: '#fg-play', u: '#fg-u' }, () => 7.5, update);
    seg($('#fg-m'), m => { mode = m; shown = ''; if (v.init) text(calcAt(st.u), 120, true); else update(); st.sync(); });
    v.lazy(() => { v.rebuild(); v.frame(V3(-0.15, 0, 0), 4.7); });
    legend(); text(calcAt(st.u), 120, true);
    onLang(() => { shown = ''; legend(); if (v.init) text(calcAt(st.u), 120, true); else v.rebuild(); });
  }

  /* =====================================================================
     06-1 Constant-load creep test rig (ASTM E139, 3D)
     ===================================================================== */
  function secCrpTest() {
    let mode = 'rupt';
    const v = new Viewer($('#v-crptest'), { view: [0.42, -1, 0.28], label: () => tx('Constant-load high-temperature creep rig with cutaway tube furnace, extensometer and lever-arm dead weight', '高溫恆載潛變試驗機：前剖式圓筒電熱爐、高溫引伸計與槓桿重錘') });
    const info = $('#ct-info'); let shown = '';
    const STEEL = '#596370', STEEL2 = '#47515d';
    const NX = 16, NZ = 24, L0 = 1.65;
    let barTop = null, barBot = null, voids = null, lever = null, upperRod = null, weightGrp = null, extRod = null, extNeedle = null;

    function mkSpec(z0, z1) {
      const n = (NZ + 1) * (NX + 1), pos = new Float32Array(n * 3), idx = [];
      for (let i = 0; i < NZ; i++) for (let j = 0; j < NX; j++) { const a = i * (NX + 1) + j, b = a + NX + 1, c = b + 1, d = a + 1; idx.push(a, b, d, b, c, d); }
      const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(pos, 3)); g.setIndex(idx);
      const m = new THREE.Mesh(g, mMetal(METAL)); m.userData.z0 = z0; m.userData.z1 = z1; v.root.add(m); return m;
    }
    function updSpec(m, zLow, zHigh, neckAmp) {
      const pos = m.geometry.attributes.position.array; let k = 0;
      for (let i = 0; i <= NZ; i++) {
        const s = i / NZ, z = zLow + (zHigh - zLow) * s, r = 0.20 * (1 - neckAmp * Math.exp(-((z / 0.35) ** 2)));
        for (let j = 0; j <= NX; j++) { const th = 2 * Math.PI * j / NX; pos[k++] = -1.1 + r * Math.cos(th); pos[k++] = r * Math.sin(th); pos[k++] = z; }
      }
      m.geometry.attributes.position.needsUpdate = true; m.geometry.computeVertexNormals();
    }

    function build() {
      v.clear();
      // Frame
      const base = new THREE.Mesh(new THREE.BoxGeometry(4.4, 1.5, 0.22), mMetal(STEEL2)); base.position.set(0.1, 0, -2.0); v.root.add(base);
      [-1.95, 0.35].forEach(x => { const c = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.24, 4.1), mMetal(STEEL)); c.position.set(x, 0.45, 0.05); v.root.add(c); });
      const topBeam = new THREE.Mesh(new THREE.BoxGeometry(2.6, 0.3, 0.22), mMetal(STEEL)); topBeam.position.set(-0.8, 0.45, 2.02); v.root.add(topBeam);
      // Lower fixed grip rod
      rod(v.root, V3(-1.1, 0, -1.9), V3(-1.1, 0, -0.82), 0.10, mMetal(STEEL2));
      // Cutaway tube furnace around x = -1.1 (open toward -Y)
      const fProf = [[0.72, -0.95], [0.95, -0.95], [0.95, 0.95], [0.72, 0.95], [0.72, -0.95]].map(p => new THREE.Vector2(p[0], p[1]));
      // Lathe x = r·sin φ, y-after-rotateX = −r·cos φ: a gap centred on φ = 0 opens toward −Y, the camera side, like the coils' gap
      const fGeo = new THREE.LatheGeometry(fProf, 36, Math.PI * 0.38, Math.PI * 1.24);
      fGeo.rotateX(Math.PI / 2);
      const furn = new THREE.Mesh(fGeo, mMetal(STEEL, { rough: 0.72 })); furn.material.side = THREE.DoubleSide; furn.position.set(-1.1, 0, 0); v.root.add(furn);
      // Glowing heating coils inside furnace
      const coilCol = mode === 'rupt' ? '#ff5522' : '#d67828';
      for (let z = -0.68; z <= 0.68; z += 0.22) {
        const ring = new THREE.Mesh(new THREE.TorusGeometry(0.66, 0.03, 8, 28, Math.PI * 1.18), mBasic(coilCol));
        ring.rotation.z = -Math.PI * 0.09; ring.position.set(-1.1, 0, z); v.root.add(ring);
      }
      // Specimen halves & internal tertiary voids
      barTop = mkSpec(0, 1); barBot = mkSpec(-1, 0);
      voids = dots(v.root, 10, 0.045, T.hi);
      // Lever arm pivoted at (-0.1, 0, 1.88): left (-1.1) pulls specimen up, right (+1.55) holds dead weight
      lever = new THREE.Group(); lever.position.set(-0.1, 0, 1.88); v.root.add(lever);
      const fulcrum = new THREE.Mesh(GEO.cyl, mMetal(STEEL2)); fulcrum.scale.set(0.07, 0.5, 0.07); fulcrum.position.set(-0.1, 0.22, 1.88); v.root.add(fulcrum);
      rod(lever, V3(-1.1, 0, 0), V3(1.65, 0, 0), 0.08, mMetal(STEEL));
      upperRod = new THREE.Mesh(GEO.cyl, mMetal(STEEL2)); upperRod.rotation.x = Math.PI / 2; v.root.add(upperRod); // GEO.cyl runs along Y; stand it up along Z
      weightGrp = new THREE.Group(); v.root.add(weightGrp);
      const wScale = mode === 'rupt' ? 1.0 : 0.62;
      rod(weightGrp, V3(1.55, 0, 0), V3(1.55, 0, -2.05), 0.04, mMetal(STEEL2));
      const wt = new THREE.Mesh(new THREE.CylinderGeometry(0.34 * wScale, 0.34 * wScale, 0.52 * wScale, 24), mStd(COL.body));
      wt.rotation.x = Math.PI / 2; wt.position.set(1.55, 0, -2.25); weightGrp.add(wt);
      arrow(weightGrp, V3(2.12, -0.1, -1.95), V3(2.12, -0.1, -2.65), 0.06, COL.body);
      // Purple high-T extensometer rods exiting furnace bottom to gauge scale
      extRod = new THREE.Group(); v.root.add(extRod);
      rod(extRod, V3(-1.1, -0.22, -0.55), V3(-0.55, -0.42, -0.55), 0.03, mStd(COL.plane));
      rod(extRod, V3(-0.55, -0.42, -0.55), V3(-0.55, -0.42, -1.65), 0.03, mStd(COL.plane));
      extNeedle = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.05, 0.05), mStd(T.hi)); v.root.add(extNeedle);
      const scaleBar = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.04, 0.72), mStd(COL.corner));
      scaleBar.position.set(-0.36, -0.42, -1.48); v.root.add(scaleBar);
      label(v.root, tx('Extensometer', '高溫引伸計'), V3(-0.08, -0.5, -1.18), { size: 0.16, color: COL.plane });
      label(v.root, tx('Dead weight', '恆定重錘'), V3(1.55, -0.2, -1.55), { size: 0.16, color: COL.body });
    }

    const creepEps = u => {
      const rupt = mode === 'rupt';
      const el = u < 0.08 ? 0.05 * (u / 0.08) : 0.05 + 0.08 * Math.sqrt((u - 0.08) / 0.2) + (rupt ? 0.25 * Math.max(0, u - 0.28) + 0.32 * smooth(0.70, 0.88, u) ** 2 : 0.14 * Math.max(0, u - 0.08));
      return clamp(el, 0, rupt ? 0.65 : 0.22);
    };

    function update() {
      if (!barTop) return;
      const u = st.u, rupt = mode === 'rupt';
      const eps = creepEps(u);
      const broken = rupt && u > 0.88, drop = broken ? smooth(0.88, 0.98, u) : 0;
      const neck = rupt ? 0.45 * smooth(0.68, 0.88, u) : 0;
      // The pull rod is rigid: the lever's left end (1.0 from the fulcrum) rises exactly as much as the specimen stretches.
      // After rupture the weight falls a further 0.14 rad onto its stop and lifts the upper half with it.
      const zBot = -0.82, dL = L0 * eps * 0.3, zTop = zBot + L0 + dL;
      const angB = Math.asin(Math.min(0.95, dL)), ang = angB + 0.14 * drop, lift = Math.sin(ang) - Math.sin(angB);
      if (!broken) {
        updSpec(barBot, zBot, (zBot + zTop) / 2, neck);
        updSpec(barTop, (zBot + zTop) / 2, zTop, neck);
      } else {
        updSpec(barBot, zBot, (zBot + zTop) / 2 - 0.06, 0.42);
        updSpec(barTop, (zBot + zTop) / 2 + 0.06 + lift, zTop + lift, 0.42);
      }
      // Internal voids during tertiary stage
      const showV = rupt && u > 0.70 && !broken;
      for (let i = 0; i < 10; i++) {
        if (!showV) voids.put(i, 0, 0, 0, 0);
        else { const a = i * 2.1, rr = 0.05 + 0.04 * (i % 3); voids.put(i, -1.1 + rr * Math.cos(a), -0.14, (i - 4.5) * 0.05, smooth(0.70, 0.86, u)); }
      }
      voids.done(showV ? 10 : 0);
      lever.rotation.y = ang; // positive y rotation lifts left (-1.0) and drops right (+1.65)
      const zLeft = 1.88 + 1.0 * Math.sin(ang), zRight = 1.88 - 1.65 * Math.sin(ang);
      upperRod.position.set(-1.1, 0, (zTop + lift + zLeft) / 2); upperRod.scale.set(0.08, zLeft - zTop - lift, 0.08);
      weightGrp.position.set(1.65 * (Math.cos(ang) - 1), 0, zRight - 0.05); // hanger follows the lever tip as it swings in
      const extShift = 0.48 * (eps / 0.65);
      extNeedle.position.set(-0.46, -0.42, -1.22 - extShift);
      text(u, eps, broken); v.dirty = true;
    }

    function legend() {
      $('#ct-legend').innerHTML = tx('<span><i class="sq" style="background:var(--c-metal)"></i>Specimen · cutaway furnace</span><span><i class="sq" style="background:var(--c-body)"></i>Dead weight · heating coils</span><span><i class="sq" style="background:var(--c-plane)"></i>Extensometer</span><span><i style="background:var(--hi)"></i>Tertiary voids · dial pointer</span>', '<span><i class="sq" style="background:var(--c-metal)"></i>試片・前剖電熱爐</span><span><i class="sq" style="background:var(--c-body)"></i>恆定重錘・發熱線圈</span><span><i class="sq" style="background:var(--c-plane)"></i>高溫引伸計</span><span><i style="background:var(--hi)"></i>第三期孔洞・位移指針</span>');
    }
    function text(u, eps, broken, force) {
      const stg = u < 0.08 ? 0 : u < 0.28 ? 1 : (mode === 'creep' || u < 0.70) ? 2 : (broken ? 4 : 3);
      const key = mode + stg + Math.round(eps * 100) + LANG; if (!force && key === shown) return; shown = key;
      const lbls = [
        tx('Instantaneous elastic strain ε₀ as the dead weight is hung.', '掛上重錘瞬間產生彈性伸長 ε₀。'),
        tx('Primary creep: strain hardening slows down the extension rate.', '第一期潛變：應變硬化占上風，伸長速率逐漸趨緩。'),
        mode === 'creep' ? tx('Secondary (steady-state) creep: extensometer moves at a constant slope ε̇<sub>s</sub>; the test ends without breaking the bar.', '第二期穩態潛變：引伸計等速移動，精確量出最小潛變速率 ε̇<sub>s</sub> 後即可結束，不須拉斷。') : tx('Secondary (steady-state) creep: strain hardening balances recovery at constant rate ε̇<sub>s</sub>.', '第二期穩態潛變：應變硬化與熱回復打平，速率維持固定最小值 ε̇<sub>s</sub>。'),
        tx('Tertiary creep: the bar necks inside the furnace and internal voids form, accelerating strain.', '第三期潛變：試片中段開始頸縮並浮現內部微孔洞，變形急速加快。'),
        tx('Creep rupture: the specimen parts and the lever-arm weight drops onto the stop.', '潛變破斷：試片拉斷成兩截，槓桿右端重錘落地。')
      ];
      info.innerHTML = `<p><b>${mode === 'rupt' ? tx('Creep-rupture run', '潛變破斷試驗') : tx('Steady-state creep run', '穩態潛變試驗')}</b></p><p>${lbls[stg]}</p><dl class="stats"><dt>${tx('Standard', '規範')}</dt><dd>ASTM E139</dd><dt>${tx('Gauge strain', '標距應變')}</dt><dd>${(eps * 18).toFixed(1)}%</dd></dl>`;
    }

    v.rebuild = () => { build(); update(); };
    const st = timeline(v, { play: '#ct-play', u: '#ct-u' }, () => 7.5, update);
    seg($('#ct-m'), m => { mode = m; shown = ''; if (v.init) text(st.u, creepEps(st.u), false, true); else v.rebuild(); st.sync(); });
    v.lazy(() => { build(); v.frame(V3(0.1, 0, -0.1), 5.3); update(); });
    legend(); text(st.u, creepEps(st.u), false, true);
    onLang(() => { shown = ''; legend(); if (v.init) text(st.u, creepEps(st.u), false, true); else v.rebuild(); });
  }

  /* =====================================================================
     08-2 Three parallel creep-rupture furnaces (Larson–Miller, 3D)
     ===================================================================== */
  function secLMTest() {
    let mode = 'log';
    const v = new Viewer($('#v-lmtest'), { view: [0.22, -1, 0.26], label: () => tx('Three identical DS CM 247 creep-rupture furnaces under the same 207 MPa load at 1080, 980 and 900 °C', '三座並排的 DS CM 247 潛變破斷爐，承受相同 207 MPa 應力，溫度分別為 1080、980 與 900 °C') });
    const info = $('#lt-info'); let shown = '';
    const STEEL = '#596370', STEEL2 = '#47515d';
    // DS CM 247 at 207 MPa: P = 27800 K·h -> tr(1080C=1353K)=3.52h, tr(980C=1253K)=154.5h, tr(900C=1173K)=5010h
    const RIGS = [
      { x: -2.55, Tc: 1080, tr: 3.52, coil: '#ff4818', note: '3.5 h' },
      { x: 0.0, Tc: 980, tr: 154.5, coil: '#e7852a', note: '155 h' },
      { x: 2.55, Tc: 900, tr: 5010, coil: '#a84b20', note: '5010 h' }
    ];
    let units = [];

    function build() {
      v.clear(); units = [];
      const base = new THREE.Mesh(new THREE.BoxGeometry(7.6, 1.5, 0.22), mMetal(STEEL2)); base.position.set(0, 0, -1.95); v.root.add(base);
      const topB = new THREE.Mesh(new THREE.BoxGeometry(7.6, 0.45, 0.22), mMetal(STEEL)); topB.position.set(0, 0.2, 1.65); v.root.add(topB);
      RIGS.forEach(cfg => {
        const x = cfg.x;
        [-0.75, 0.75].forEach(dx => { const p = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.16, 3.55), mMetal(STEEL)); p.position.set(x + dx, 0.25, -0.15); v.root.add(p); });
        // Cutaway furnace shell & colored coils
        const fGeo = new THREE.LatheGeometry([[0.48, -0.65], [0.64, -0.65], [0.64, 0.65], [0.48, 0.65], [0.48, -0.65]].map(p => new THREE.Vector2(p[0], p[1])), 32, Math.PI * 0.38, Math.PI * 1.24);
        fGeo.rotateX(Math.PI / 2);
        const f = new THREE.Mesh(fGeo, mMetal(STEEL, { rough: 0.72 })); f.material.side = THREE.DoubleSide; f.position.set(x, 0, 0.35); v.root.add(f);
        for (let z = -0.1; z <= 0.8; z += 0.22) {
          const rg = new THREE.Mesh(new THREE.TorusGeometry(0.44, 0.025, 8, 24, Math.PI * 1.18), mBasic(cfg.coil));
          rg.rotation.z = -Math.PI * 0.09; rg.position.set(x, 0, z); v.root.add(rg);
        }
        // Top fixed rod
        rod(v.root, V3(x, 0, 1.62), V3(x, 0, 0.88), 0.07, mMetal(STEEL2));
        // Specimen top & bottom halves
        const topS = new THREE.Mesh(GEO.cyl, mMetal(METAL)), botS = new THREE.Mesh(GEO.cyl, mMetal(METAL));
        topS.rotation.x = botS.rotation.x = Math.PI / 2; // GEO.cyl runs along Y; stand the bars up along Z
        v.root.add(topS); v.root.add(botS);
        // Bottom pull rod + equal 207 MPa orange weight
        const wGrp = new THREE.Group(); v.root.add(wGrp);
        rod(wGrp, V3(x, 0, 0), V3(x, 0, -0.45), 0.06, mMetal(STEEL2));
        const wt = new THREE.Mesh(new THREE.CylinderGeometry(0.28, 0.28, 0.36, 22), mStd(COL.body));
        wt.rotation.x = Math.PI / 2; wt.position.set(x, 0, -0.60); wGrp.add(wt);
        arrow(wGrp, V3(x + 0.42, -0.05, -0.42), V3(x + 0.42, -0.05, -0.88), 0.045, COL.body);
        label(v.root, `${cfg.Tc} °C`, V3(x, -0.35, 1.98), { size: 0.22, color: T.ink });
        label(v.root, `t_r = ${cfg.note}`, V3(x, -0.35, 2.3), { size: 0.17, color: cfg.coil }); // above the rig, clear of the falling weight
        units.push({ cfg, topS, botS, wGrp });
      });
    }

    const curTime = u => (mode === 'log' ? 10 ** (-0.5 + 4.7 * u) : 200 * u);
    function update() {
      if (!units.length) return;
      const u = st.u;
      const tCur = curTime(u); // hours
      units.forEach(o => {
        const { cfg, topS, botS, wGrp } = o, f = tCur / cfg.tr, broken = f >= 1;
        const eps = broken ? 0.38 : 0.38 * (clamp(f, 0, 1) ** 1.6);
        const drop = broken ? Math.min(0.45, 0.45 * (mode === 'log' ? smooth(Math.log10(cfg.tr), Math.log10(cfg.tr) + 0.25, Math.log10(tCur)) : smooth(cfg.tr, cfg.tr + 12, tCur))) : 0;
        const x = cfg.x, L = 1.05 * (1 + eps), zTop = 0.88, zBot = zTop - L;
        if (!broken) {
          topS.position.set(x, 0, zTop - L / 4); topS.scale.set(0.11, L / 2, 0.11);
          botS.position.set(x, 0, zBot + L / 4); botS.scale.set(0.11, L / 2, 0.11);
          wGrp.position.set(0, 0, zBot);
        } else {
          topS.position.set(x, 0, zTop - L / 4 + 0.05); topS.scale.set(0.10, L / 2 - 0.05, 0.10);
          botS.position.set(x, 0, zBot + L / 4 - drop); botS.scale.set(0.10, L / 2 - 0.05, 0.10);
          wGrp.position.set(0, 0, zBot - drop);
        }
      });
      text(tCur); v.dirty = true;
    }

    function legend() {
      $('#lt-legend').innerHTML = tx('<span><i class="sq" style="background:var(--c-metal)"></i>DS CM 247 bars</span><span><i class="sq" style="background:var(--c-body)"></i>Identical 207 MPa weights · furnace heat</span>', '<span><i class="sq" style="background:var(--c-metal)"></i>DS CM 247 試片</span><span><i class="sq" style="background:var(--c-body)"></i>等重 207 MPa 重錘・爐溫</span>');
    }
    function text(tCur, force) {
      const b0 = tCur >= 3.52, b1 = tCur >= 154.5, b2 = tCur >= 5010;
      const key = mode + b0 + b1 + b2 + Math.round(st.u * 40) + LANG;
      if (!force && key === shown) return; shown = key;
      const tStr = tCur >= 100 ? Math.round(tCur).toLocaleString('en-US') : tCur.toFixed(1);
      const desc = mode === 'lin'
        ? tx('On a real linear clock (first 200 h), 1080 °C snaps almost immediately (3.5 h) and 980 °C snaps at 155 h, while 900 °C barely moves.', '在真實線性時間（前 200 h）下，1080 °C 一開始就斷了（3.5 h），980 °C 撐到 155 h 才斷，而 900 °C 幾乎不動如山。')
        : tx('On a log-time clock, equal spacing in log t<sub>r</sub> mirrors equal spacing in 1/T—every furnace reaches the same P = 27.8 × 10³ K·h.', '換成對數時間軸，三爐幾乎等距依序破斷——因為三個 (T, t<sub>r</sub>) 組合都對應同一個 Larson–Miller 參數 P = 27.8 × 10³ K·h。');
      info.innerHTML = `<p><b>${tx('Elapsed time t', '經過時間 t')} = ${tStr} h</b></p><p>${desc}</p><dl class="stats"><dt>1080 °C (1353 K)</dt><dd>${b0 ? tx('ruptured at 3.5 h', '已於 3.5 h 破斷') : tx('creeping', '潛變中')}</dd><dt>980 °C (1253 K)</dt><dd>${b1 ? tx('ruptured at 155 h', '已於 155 h 破斷') : tx('creeping', '潛變中')}</dd><dt>900 °C (1173 K)</dt><dd>${b2 ? tx('ruptured at 5010 h', '已於 5010 h 破斷') : tx('intact', '完好')}</dd></dl>`;
    }

    v.rebuild = () => { build(); update(); };
    const st = timeline(v, { play: '#lt-play', u: '#lt-u' }, () => 7.5, update);
    seg($('#lt-m'), m => { mode = m; shown = ''; if (v.init) text(curTime(st.u), true); else update(); st.sync(); });
    v.lazy(() => { build(); v.frame(V3(0, 0, 0.1), 5.6); update(); });
    legend(); text(curTime(st.u), true);
    onLang(() => { shown = ''; legend(); if (v.init) text(curTime(st.u), true); else v.rebuild(); });
  }

  /* =====================================================================
     09 Quiz
     ===================================================================== */
  let QUIZ; dataset(() => { QUIZ = [
    { q: tx('In a cup-and-cone fracture, why is the centre flat and the rim at 45°?', '杯錐斷口為什麼中央平坦、外圈是 45°？'), o: [tx('Voids join ⟂ to the load; the rim then fails along maximum shear', '孔洞垂直負載連成一片；外圈再沿最大剪應力斷開'), tx('The centre cleaves on a crystal plane; the rim yields in tension', '中央沿晶面劈裂；外圈因拉應力而降伏'), tx('The centre cools faster; the rim stays ductile and stretches', '中央冷得比較快；外圈保持延性而被拉長'), tx('The centre is a fatigue zone; the rim is the final rupture', '中央是疲勞區；外圈是最後的斷裂區')], a: 0, e: tx('Voids nucleate in the neck, coalesce into a central crack perpendicular to the stress, and near the free surface, where the stress turns uniaxial, the crack turns to the 45° plane of maximum shear, τ<sub>max</sub> = σ/2 (slides 3–4).', '孔洞在頸縮處成核，合併成垂直於應力的中央裂紋；接近自由表面時應力變成單軸，裂紋轉向剪應力最大的 45° 面，τ<sub>max</sub> = σ/2（投影片第 3–4 頁）。') },
    { q: tx('Where do microcracks start in a brittle fracture?', '脆性斷裂的微裂紋從哪裡開始？'), o: [tx('Where piled-up dislocations are blocked at an obstacle', '在堆積的差排被障礙物擋住的地方'), tx('Where voids grow inside a neck at high strain', '在高應變下、頸縮內部孔洞長大的地方'), tx('Where vacancies collect on grain boundaries when hot', '在高溫時空位聚集在晶界的地方'), tx('Where the slip bands extrude from the surface', '在滑移帶從表面擠出的地方')], a: 0, e: tx('Dislocations accumulate at obstacles; the stress at the pile-up nucleates a microcrack, which then propagates (slides 5–6).', '差排堆積在障礙物前；堆積處的應力讓微裂紋成核，再擴展開來（投影片第 5–6 頁）。') },
    { q: tx('The Titanic plate passed a tensile test as well as SAE 1020. Why did it fail?', '鐵達尼號的鋼板拉伸試驗和 SAE 1020 一樣好，為什麼還是壞了？'), o: [tx('Its DBTT (32–56 °C) was far above the −2 °C sea', '它的 DBTT（32–56 °C）遠高於 −2 °C 的海水'), tx('Its yield strength was far below the design stress', '它的降伏強度遠低於設計應力'), tx('Its endurance limit was exceeded by the waves', '海浪讓它超過了疲勞限'), tx('Its creep rate was too high at sea temperature', '在海水溫度下潛變速率太高')], a: 0, e: tx('Tensile tests are slow and at room temperature. In impact the plate was brittle below 32 °C (longitudinal) or 56 °C (transverse), and the water was −2 °C (slide 11).', '拉伸試驗是慢速、室溫做的。衝擊時，鋼板在 32 °C（縱向）或 56 °C（橫向）以下就是脆的，而海水是 −2 °C（投影片第 11 頁）。') },
    { q: tx('Al 2024-T851 (K<sub>IC</sub> = 26.4 MPa√m, Y = 1) carries 207 MPa. Largest edge crack?', 'Al 2024-T851（K<sub>IC</sub> = 26.4 MPa√m，Y = 1）承受 207 MPa。最大容許邊緣裂紋是？'), o: [tx('5.2 mm', '5.2 mm'), tx('10.4 mm', '10.4 mm'), tx('16 mm', '16 mm'), tx('41 mm', '41 mm')], a: 0, e: tx('\\(a = \\frac{1}{\\pi}(26.4/207)^2 = 5.18\\times10^{-3}\\) m. 16 mm forgets the 1/π, 41 mm forgets to square, and 10.4 mm is 2a, the largest <i>internal</i> flaw (Problem 7.1, slide p. 17).', '\\(a = \\frac{1}{\\pi}(26.4/207)^2 = 5.18\\times10^{-3}\\) m。16 mm 是漏了 1/π，41 mm 是忘了平方，10.4 mm 是 2a，那是<i>內部</i>缺陷的最大長度（例題 7.1，投影片第 17 頁）。') },
    { q: tx('At the same stress the crack becomes four times longer. K<sub>I</sub> becomes', '應力不變，裂紋變成四倍長。K<sub>I</sub> 變成'), o: [tx('2 times larger', '原來的 2 倍'), tx('4 times larger', '原來的 4 倍'), tx('16 times larger', '原來的 16 倍'), tx('the same as before', '和原來一樣')], a: 0, e: tx('K<sub>I</sub> = Yσ√(πa), so K<sub>I</sub> ∝ √a and √4 = 2. It is K<sub>IC</sub>, not K<sub>I</sub>, that is the material property.', 'K<sub>I</sub> = Yσ√(πa)，所以 K<sub>I</sub> ∝ √a，√4 = 2。材料性質是 K<sub>IC</sub>，不是 K<sub>I</sub>。') },
    { q: tx('How do stage I and stage II fatigue cracks differ?', '第 I 階段與第 II 階段的疲勞裂紋有什麼不同？'), o: [tx('I follows a slip plane slowly; II runs ⟂ to tension faster', 'I 沿滑移面慢慢長；II 垂直拉應力、長得快'), tx('I runs ⟂ to tension slowly; II follows a slip plane faster', 'I 垂直拉應力慢慢長；II 沿滑移面、長得快'), tx('I grows only in compression; II only in tension', 'I 只在壓的時候長；II 只在拉的時候長'), tx('I grows along boundaries; II grows through voids', 'I 沿晶界長；II 穿過孔洞長')], a: 0, e: tx('Stage I: along the plane of high shear, ~10⁻¹⁰ m/cycle. Stage II: perpendicular to the maximum tensile stress, ~10⁻⁶ m/cycle (slide 22).', '第 I 階段沿剪應力大的面，約 10⁻¹⁰ m/週次。第 II 階段垂直最大拉應力，約 10⁻⁶ m/週次（投影片第 22 頁）。') },
    { q: tx('What drives the crack forward in stage II fatigue?', '第 II 階段疲勞，是什麼推動裂紋前進？'), o: [tx('Plasticity at the tip that reverses each cycle', '尖端每個週次都會反轉的塑性變形'), tx('The peak stress reaching the fracture toughness', '最大應力達到破壞韌性'), tx('Atoms diffusing away from the tip', '原子從尖端擴散離開'), tx('Corrosion dissolving the tip each cycle', '每個週次腐蝕溶解尖端')], a: 0, e: tx('Loading blunts the tip, unloading squeezes it shut into a new sharp tip Δa ahead. Fatigue is caused by reversing plasticity, not static stress (slide 32).', '負載上升讓尖端鈍化，卸載把它擠成往前 Δa 的新尖端。疲勞來自反轉的塑性變形，不是靜態應力（投影片第 32 頁）。') },
    { q: tx('Problem 7.2 cycles between +120 and −30 MPa. Which Δσ goes into ΔK?', '例題 7.2 在 +120 與 −30 MPa 之間反覆。ΔK 要用哪個 Δσ？'), o: [tx('120 MPa, the tensile part only', '120 MPa，只算拉的部分'), tx('150 MPa, the full peak-to-peak range', '150 MPa，完整的峰對峰範圍'), tx('90 MPa, the sum of the two values', '90 MPa，兩個值相加'), tx('75 MPa, the stress amplitude', '75 MPa，應力振幅')], a: 0, e: tx('Compression closes the crack and does not grow it, so K<sub>min</sub> = 0 and only the tensile part counts: Δσ = 120 − 0.', '壓應力把裂紋闔上，不會讓它長，所以 K<sub>min</sub> = 0，只算拉的部分：Δσ = 120 − 0。') },
    { q: tx('With m = 3, Δσ is doubled. Fatigue life N<sub>f</sub> becomes', 'm = 3 時把 Δσ 加倍，疲勞壽命 N<sub>f</sub> 變成'), o: [tx('about 1/8 of before', '約原來的 1/8'), tx('about 1/2 of before', '約原來的 1/2'), tx('about 1/4 of before', '約原來的 1/4'), tx('about the same as before', '和原來差不多')], a: 0, e: tx('N<sub>f</sub> ∝ Δσ<sup>−m</sup>: Δσ<sup>m</sup> sits in the denominator, and 2<sup>3</sup> = 8. a<sub>f</sub> also shrinks with a larger σ<sub>max</sub>, so the real drop is slightly more than 8×.', 'N<sub>f</sub> ∝ Δσ<sup>−m</sup>：Δσ<sup>m</sup> 在分母，2<sup>3</sup> = 8。σ<sub>max</sub> 變大時 a<sub>f</sub> 也變小，所以實際下降會比 8 倍再多一點。') },
    { q: tx('During secondary creep the strain rate is constant because', '第二期潛變的應變速率固定，是因為'), o: [tx('strain hardening and recovery balance', '應變硬化和回復打平'), tx('strain hardening has stopped entirely', '應變硬化完全停止'), tx('the neck has stabilized in size', '頸縮的大小已經穩定'), tx('diffusion has stopped at this stage', '這一期擴散已經停止')], a: 0, e: tx('Primary: hardening outpaces recovery, rate falls. Secondary: they balance. Tertiary: necking and voids, rate rises (slide 38).', '第一期：硬化比回復快，速率下降。第二期：兩者打平。第三期：頸縮與孔洞，速率上升（投影片第 38 頁）。') },
    { q: tx('Why are the hottest turbine blades cast as single crystals?', '最熱的渦輪葉片為什麼要鑄成單晶？'), o: [tx('No grain boundaries for boundary diffusion and sliding', '沒有晶界，就沒有晶界擴散與滑移'), tx('More grain boundaries to block dislocations', '更多晶界可以擋住差排'), tx('A lower melting point for easier casting', '熔點比較低，容易鑄造'), tx('A finer grain size for Hall–Petch strength', '晶粒比較細，靠 Hall–Petch 強化')], a: 0, e: tx('Hall–Petch helps at low T, but at high T boundaries are where Coble creep, grain sliding and creep voids happen. Columnar grains remove transverse boundaries; single crystals remove all (slide 44).', 'Hall–Petch 在低溫有用，但高溫時晶界正是 Coble 潛變、晶粒滑移和潛變孔洞發生的地方。柱狀晶去掉橫向晶界，單晶全部去掉（投影片第 44 頁）。') },
    { q: tx('CM 247 at 207 MPa has P = 27.8 × 10³ K·h. Rupture time at 1080 °C?', 'CM 247 在 207 MPa 時 P = 27.8 × 10³ K·h。1080 °C 時的斷裂時間？'), o: [tx('About 3.5 h', '約 3.5 h'), tx('About 1.7 h', '約 1.7 h'), tx('About 155 h', '約 155 h'), tx('About 5.5 × 10⁵ h', '約 5.5 × 10⁵ h')], a: 0, e: tx('\\(\\log t_r = 27\\,800/1353 - 20 = 0.55\\), so \\(t_r = 10^{0.55} \\approx 3.5\\) h. 100 °C hotter cuts the life from 155 h by about 45 times. The traps: 5.5 × 10⁵ h forgets to add 273 (27 800/1080 − 20 = 5.74); 1.7 h takes e<sup>0.55</sup> instead of 10<sup>0.55</sup>, but the log is base 10; 155 h is the 980 °C answer: the same P does not mean the same life.', '\\(\\log t_r = 27\\,800/1353 - 20 = 0.55\\)，所以 \\(t_r = 10^{0.55} \\approx 3.5\\) h。熱 100 °C，壽命就從 155 h 縮短約 45 倍。常見的陷阱：5.5 × 10⁵ h 是忘了加 273（27 800/1080 − 20 = 5.74）；1.7 h 是算成 e<sup>0.55</sup>，但這裡的 log 以 10 為底；155 h 是 980 °C 的答案：P 一樣不代表壽命一樣。') },
    { q: tx('Refining the grain size of a BCC steel moves its DBTT', '把 BCC 鋼的晶粒細化，它的 DBTT 會'), o: [tx('lower: cleavage stress rises more than yield stress', '下降：劈裂應力升得比降伏應力多'), tx('higher: Hall–Petch raises the yield stress', '上升：Hall–Petch 讓降伏應力變高'), tx('nowhere: both stresses rise by the same amount', '不變：兩個應力升高的幅度一樣'), tx('lower: finer grains lower the yield stress', '下降：晶粒變細讓降伏應力變低')], a: 0, e: tx('In the Yoffee diagram σ<sub>FS</sub> > σ<sub>FA</sub> > σ<sub>FL</sub>. Finer grains do raise σ<sub>y</sub> a little (Hall–Petch), but they raise σ<sub>F</sub> much more, so the two lines cross at a lower temperature (slide 12).', 'Yoffee 圖上 σ<sub>FS</sub> > σ<sub>FA</sub> > σ<sub>FL</sub>。晶粒變細確實讓 σ<sub>y</sub> 升高一點（Hall–Petch），但 σ<sub>F</sub> 升得多很多，所以兩條線交在更低溫（投影片第 12 頁）。') },
    { q: tx('4340 steel: K<sub>IC</sub> = 60.4 MPa√m, σ<sub>y</sub> = 1515 MPa, Y = 1. Below what edge crack does it yield before it fractures?', '4340 鋼：K<sub>IC</sub> = 60.4 MPa√m，σ<sub>y</sub> = 1515 MPa，Y = 1。邊緣裂紋短於多少時，它會先降伏而不是先斷？'), o: [tx('0.51 mm', '0.51 mm'), tx('1.6 mm', '1.6 mm'), tx('12.7 mm', '12.7 mm'), tx('0.16 mm', '0.16 mm')], a: 0, e: tx('The transition crack length is where σ<sub>f</sub> = K<sub>IC</sub>/(Y√(πa)) falls to σ<sub>y</sub>: \\(a_t = \\frac{1}{\\pi}(60.4/1515)^2 = 5.1\\times10^{-4}\\) m. A strong, less tough steel is flaw-sensitive at half a millimetre. 1.6 mm forgets the 1/π (slide 19).', '轉換裂紋長度是 σ<sub>f</sub> = K<sub>IC</sub>/(Y√(πa)) 降到 σ<sub>y</sub> 的地方：\\(a_t = \\frac{1}{\\pi}(60.4/1515)^2 = 5.1\\times10^{-4}\\) m。強度高、韌性低的鋼，半公釐的缺陷就有影響。1.6 mm 是漏了 1/π（投影片第 19 頁）。') },
    { q: tx('A broken shaft shows a flat, bright surface with chevron marks. What does it tell you?', '斷掉的軸，斷面平整、明亮，上面有人字紋。這代表什麼？'), o: [tx('Brittle fracture; the chevrons point back to the origin', '脆性斷裂；人字紋指回裂紋起點'), tx('Ductile fracture; the chevrons mark the 45° shear lip', '延性斷裂；人字紋標出 45° 剪切唇'), tx('Fatigue fracture; the chevrons are the beach marks', '疲勞斷裂；人字紋就是海灘紋'), tx('Creep rupture; the chevrons are boundary voids', '潛變破斷；人字紋是晶界孔洞')], a: 0, e: tx('Flat, bright and granular with no shear lip is brittle cleavage at 90° to the load; the chevrons fan out from the flaw where the crack started (slides 6–7).', '平整、明亮、顆粒狀而且沒有剪切唇，是垂直負載的脆性劈裂；人字紋從裂紋起頭的缺陷呈扇形展開（投影片第 6–7 頁）。') },
    { q: tx('An Al 7075-T651 plate (K<sub>IC</sub> = 24.2 MPa√m, Y = 1) at 300 MPa has an <i>internal</i> crack 4.0 mm long, tip to tip. What happens?', 'Al 7075-T651 板（K<sub>IC</sub> = 24.2 MPa√m，Y = 1）承受 300 MPa，裡面有一條<i>內部</i>裂紋，兩端尖端相距 4.0 mm。結果會怎樣？'), o: [tx('K ≈ 23.8 MPa√m, it holds', 'K ≈ 23.8 MPa√m，撐得住'), tx('K ≈ 33.6 MPa√m, it breaks', 'K ≈ 33.6 MPa√m，會斷裂'), tx('K ≈ 16.8 MPa√m, it holds', 'K ≈ 16.8 MPa√m，撐得住'), tx('K ≈ 47.6 MPa√m, it breaks', 'K ≈ 47.6 MPa√m，會斷裂')], a: 0, e: tx('An internal crack of total length 2a enters the formula as a, half its length: a = 2.0 mm, \\(K_I = 300\\sqrt{\\pi \\times 0.002} = 23.8\\) MPa√m, just below K<sub>IC</sub>. Putting in the whole 4.0 mm gives 33.6 MPa√m and a wrong "fracture" (slides p. 13–15).', '總長 2a 的內部裂紋，代進公式的是一半 a：a = 2.0 mm，\\(K_I = 300\\sqrt{\\pi \\times 0.002} = 23.8\\) MPa√m，剛好低於 K<sub>IC</sub>。把 4.0 mm 整條代進去會得到 33.6 MPa√m，誤判成「會斷」（投影片第 13–15 頁）。') },
    { q: tx('Halve the grain size. Coble creep and Nabarro–Herring creep speed up by', '把晶粒尺寸減半。Coble 潛變和 Nabarro–Herring 潛變分別加快'), o: [tx('8 times and 4 times', '8 倍和 4 倍'), tx('4 times and 8 times', '4 倍和 8 倍'), tx('2 times and 2 times', '2 倍和 2 倍'), tx('8 times and 8 times', '8 倍和 8 倍')], a: 0, e: tx('Coble creep runs along grain boundaries, ε̇ ∝ σd<sup>−3</sup>, so 2<sup>3</sup> = 8. Nabarro–Herring runs through the lattice, ε̇ ∝ σd<sup>−2</sup>, so 2<sup>2</sup> = 4. Boundary diffusion is hit harder by grain size because finer grains add both more boundary and shorter paths (slide 43).', 'Coble 潛變沿晶界，ε̇ ∝ σd<sup>−3</sup>，所以 2<sup>3</sup> = 8。Nabarro–Herring 穿過晶格，ε̇ ∝ σd<sup>−2</sup>，所以 2<sup>2</sup> = 4。晶粒變細時，晶界擴散受的影響更大，因為晶界變多、路徑也變短（投影片第 43 頁）。') },
    { q: tx('Under the same creep load, an edge dislocation stuck at a precipitate at 0.4 T<sub>m</sub> gets past it at 0.6 T<sub>m</sub>. Why?', '同樣的潛變負載下，刃差排在 0.4 T<sub>m</sub> 卡在析出物前，到 0.6 T<sub>m</sub> 就能越過。為什麼？'), o: [tx('Vacancies now reach the line fast enough for it to climb', '空位來得夠快，差排可以攀移'), tx('The precipitate softens enough for the line to cut it', '析出物軟到差排可以切過去'), tx('The shear stress on the slip plane rises with heat', '滑移面上的剪應力隨溫度升高'), tx('The extra half-plane melts and reforms one plane up', '多餘半原子面熔掉，在上一層重新長出')], a: 0, e: tx('Climb moves the half-plane edge one atom at a time, and every step needs a vacancy to arrive (or leave) by diffusion. The vacancy jump rate goes as e<sup>−Q/RT</sup>; with Q ≈ 18 RT<sub>m</sub>, going from 0.4 to 0.6 T<sub>m</sub> speeds it up about e<sup>15</sup> ≈ 3 × 10<sup>6</sup> times. The load and the precipitate stay the same (slides 42–43).', '攀移一次只移動半原子面邊緣的一顆原子，每一步都要等空位靠擴散過來（或離開）。空位跳躍頻率隨 e<sup>−Q/RT</sup> 變化；取 Q ≈ 18 RT<sub>m</sub>，從 0.4 升到 0.6 T<sub>m</sub> 約快 e<sup>15</sup> ≈ 3 × 10<sup>6</sup> 倍。負載和析出物都沒變（投影片第 42–43 頁）。') }
  ]; });
  const QUIZ_N = 18;
  const QPERM = (() => { const r = rng(20261204); return Array.from({ length: QUIZ_N }, () => { const p = [0, 1, 2, 3]; for (let i = 3; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [p[i], p[j]] = [p[j], p[i]]; } return p; }); })();
  dataset(() => { QUIZ.forEach((q, i) => { const p = QPERM[i], o = q.o.slice(); q.o = p.map(k => o[k]); q.a = p.indexOf(q.a); }); });

  function boot() {
    if (GL) {
      [heroScene, secFrac, secCharpy, secKIC, secKICTest, secFat, secRotFat, secFCGR, secCrpTest, secCreep, secClimb, secLMTest].forEach(f => { try { f(); } catch (e) { console.error(e); } });
      requestAnimationFrame(loop);
    } else {
      const fallback = () => $$('.stage').forEach(s => { s.innerHTML = tx('<div class="stage-fallback">This browser cannot show 3D (WebGL). Please use a recent version of Chrome, Safari, Edge or Firefox.</div>', '<div class="stage-fallback">這個瀏覽器無法顯示 3D（WebGL）。請改用新版 Chrome、Safari、Edge 或 Firefox。</div>'); });
      fallback(); onLang(fallback);
    }
    [secFS, secDBTT, secYoffee, secAT, secSN, secLife, secCC, secMap, secLM].forEach(f => { try { redraw2D.push(f()); } catch (e) { console.error(e); } });
    secQuiz(); toc();
  }

  function secQuiz() {
    const root = $('#quiz'), sc = $('#quiz-score'); let done = 0, right = 0;
    const verdict = ok => (ok ? tx('<b style="color:var(--ok)">Correct. </b>', '<b style="color:var(--ok)">答對了。</b>') : tx('<b style="color:var(--bad)">Not quite. </b>', '<b style="color:var(--bad)">再想想。</b>'));
    const scoreText = () => { sc.textContent = tx(`Answered ${done} / ${QUIZ.length}, correct ${right}`, `已作答 ${done} / ${QUIZ.length} 題，答對 ${right} 題`); };
    root.innerHTML = QUIZ.map((q, i) => `<div class="q" data-i="${i}"><p class="qt"><span>Q${i + 1}</span><span class="qt-body">${q.q}</span></p><div class="opts">${q.o.map((o, j) => `<button type="button" data-j="${j}"><span class="opt-l">${String.fromCharCode(65 + j)}</span><span>${o}</span></button>`).join('')}</div><p class="explain" hidden></p></div>`).join('');
    root.addEventListener('click', e => {
      const b = e.target.closest('.opts button'); if (!b) return; const box = b.closest('.q'), q = QUIZ[+box.dataset.i], j = +b.dataset.j;
      if (box.dataset.done) return; box.dataset.done = '1'; done++; if (j === q.a) right++;
      $$('.opts button', box).forEach((x, k) => { x.disabled = true; if (k === q.a) x.classList.add('right'); else if (k === j) x.classList.add('wrong'); });
      box.dataset.pick = j; const ex = $('.explain', box); ex.hidden = false; ex.innerHTML = verdict(j === q.a) + q.e; renderTeX(ex);
      scoreText();
    });
    onLang(() => {
      $$('.q', root).forEach((box, i) => {
        const q = QUIZ[i];
        $('.qt-body', box).innerHTML = q.q;
        $$('.opts button', box).forEach((x, j) => { x.lastElementChild.textContent = q.o[j]; });
        if (box.dataset.pick) { const ex = $('.explain', box); ex.innerHTML = verdict(+box.dataset.pick === q.a) + q.e; renderTeX(ex); }
      });
      renderTeX(root);
      scoreText();
    });
    scoreText();
  }

  /* =====================================================================
     TOC highlight
     ===================================================================== */
  function toc() {
    const links = $$('.toc a'), map = new Map(links.map(a => [a.getAttribute('href').slice(1), a]));
    const ob = new IntersectionObserver(es => {
      es.forEach(e => {
        if (!e.isIntersecting) return;
        links.forEach(a => a.classList.remove('on')); const a = map.get(e.target.id); if (!a) return;
        a.classList.add('on');
        // measure against the scrolling list itself: offsetLeft counts from nav.toc and is off by the centred column's margin
        const ol = a.closest('ol'), x = a.getBoundingClientRect().left - ol.getBoundingClientRect().left + ol.scrollLeft;
        if (x < ol.scrollLeft || x + a.offsetWidth > ol.scrollLeft + ol.clientWidth) ol.scrollTo({ left: x - (ol.clientWidth - a.offsetWidth) / 2, behavior: REDUCED ? 'auto' : 'smooth' });
      });
    }, { rootMargin: '-40% 0px -55% 0px' });
    $$('section.unit').forEach(s => ob.observe(s));
  }

  function onTheme() {
    readTheme(); syncTheme();
    VIEWERS.forEach(v => { if (v.rebuild && !v.init) v.rebuild(); v.dirty = true; });
    redraw2D.forEach(f => f && f());
  }
  /* ---------- language switch: text only, nothing is rebuilt or reset ---------- */
  const ANCHORS = 'header.hero, .unit-head, .unit > h3, .lab, .key, .tbl-wrap, .cards, .flow, .unit > .prose, #quiz .q, footer';
  function syncChrome() {
    const zh = LANG === 'zh';
    document.documentElement.lang = zh ? 'zh-Hant' : 'en';
    document.title = tx("Fracture, Fatigue and Creep 3D Classroom", "斷裂、疲勞與潛變 3D 教室");
    $('#lang-zh').setAttribute('aria-pressed', String(zh)); $('#lang-en').setAttribute('aria-pressed', String(!zh));
  }
  function setLang(lang) {
    if (lang === LANG) return;
    // keep the block nearest the top of the viewport where it is, because the two languages wrap differently
    let anchor = null, off = 0, gap = Infinity;
    if (window.scrollY > 2) $$(ANCHORS).forEach(e => { const t = e.getBoundingClientRect().top, g = Math.abs(t - 80); if (g < gap) { gap = g; anchor = e; off = t; } });
    LANG = lang; X.save(lang);
    syncChrome(); X.apply(lang);
    DATA.forEach(f => f());
    VIEWERS.forEach(v => v.applyLang());
    HOOKS.forEach(f => f());
    redraw2D.forEach(f => f && f());
    if (lang === 'zh' && document.fonts && document.fonts.load) document.fonts.load('500 12px "Noto Sans TC"', '入射光相對強度實部虛部').then(() => redraw2D.forEach(f => f && f()), () => {});
    if (!anchor) return;
    let live = true; const stop = () => { live = false; };
    ['wheel', 'touchstart', 'keydown', 'mousedown'].forEach(t => window.addEventListener(t, stop, { once: true, passive: true }));
    const place = () => { if (live && anchor.isConnected) window.scrollTo({ top: anchor.getBoundingClientRect().top + window.scrollY - off, behavior: 'instant' }); };
    place(); requestAnimationFrame(place); [150, 500, 1200].forEach(ms => setTimeout(place, ms));
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(place);
  }
  $('#lang-zh').addEventListener('click', () => setLang('zh'));
  $('#lang-en').addEventListener('click', () => setLang('en'));

  const isDark = () => { const t = document.documentElement.dataset.theme; return t ? t === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches; };
  const syncTheme = () => $('#theme-toggle').setAttribute('aria-pressed', String(isDark()));
  $('#theme-toggle').addEventListener('click', () => {
    const t = isDark() ? 'light' : 'dark'; document.documentElement.dataset.theme = t;
    try { localStorage.setItem('xtal-theme', t); } catch (e) { /* storage unavailable: the choice lasts for this visit */ }
  });

  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', onTheme);
  new MutationObserver(onTheme).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  boot(); syncChrome(); syncTheme(); renderTeX(); onLang(() => renderTeX());
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(onTheme);
})();
