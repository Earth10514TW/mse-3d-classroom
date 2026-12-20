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
     Chapter 8: shared pieces
     ===================================================================== */
  const redraw2D = [];
  const smooth = (a, b, x) => { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
  // ∫₀ˣ smooth(a, b, s) ds
  const smoothInt = (a, b, x) => { if (x <= a) return 0; if (x >= b) return (b - a) / 2 + (x - b); const t = (x - a) / (b - a); return (b - a) * (t ** 3 - t ** 4 / 2); };
  const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
  const lerp = (a, b, t) => a + (b - a) * t;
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
  function frame2d(x, box, xr, yr, o = {}) {
    const [L, Tp, R, B] = box, X = v => L + (v - xr[0]) / (xr[1] - xr[0]) * (R - L), Y = v => B - (v - yr[0]) / (yr[1] - yr[0]) * (B - Tp);
    x.strokeStyle = T.grid; x.lineWidth = 1; x.font = MFONT(400, 10); x.fillStyle = T.muted;
    (o.xt || []).forEach(t => { const px = X(t[0]); x.beginPath(); x.moveTo(px, Tp); x.lineTo(px, B); x.stroke(); x.textAlign = 'center'; x.fillText(t[1], px, B + 13); });
    (o.yt || []).forEach(t => { const py = Y(t[0]); x.beginPath(); x.moveTo(L, py); x.lineTo(R, py); x.stroke(); x.textAlign = 'right'; x.fillText(t[1], L - 5, py + 3); });
    x.strokeStyle = T.line; x.strokeRect(L, Tp, R - L, B - Tp);
    if (o.xl) axisLabel(x, o.xl, (L + R) / 2, B + 29);
    if (o.yl) axisLabel(x, o.yl, L - (o.ylOff || 38), (Tp + B) / 2, -Math.PI / 2);
    return { X, Y, iX: px => xr[0] + (px - L) / (R - L) * (xr[1] - xr[0]), iY: py => yr[0] + (B - py) / (B - Tp) * (yr[1] - yr[0]) };
  }
  const ticks = (a, b, s, f = v => String(v)) => { const o = []; for (let v = Math.ceil(a / s - 1e-9) * s; v <= b + 1e-9; v += s) o.push([v, f(+v.toFixed(6))]); return o; };
  // Monotone cubic through points sorted by x; clamps outside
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
  function tint(a, b, k) { const A = new THREE.Color(a), Bc = new THREE.Color(b); return '#' + A.lerp(Bc, clamp(k, 0, 1)).getHexString(); }
  const rgbOf = c => { const k = new THREE.Color(c); return [Math.round(k.r * 255), Math.round(k.g * 255), Math.round(k.b * 255)]; };
  function clipHalf(poly, a, b, c) {
    const out = [], f = p => a * p[0] + b * p[1] + c;
    for (let i = 0; i < poly.length; i++) {
      const p = poly[i], q = poly[(i + 1) % poly.length], fp = f(p), fq = f(q);
      if (fp >= 0) out.push(p);
      if ((fp >= 0) !== (fq >= 0)) { const t = fp / (fp - fq); out.push([p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t]); }
    }
    return out;
  }
  // Voronoi cells of seeds inside a square of half-size h
  function voronoi(seeds, h) {
    return seeds.map((p, i) => {
      let poly = [[-h, -h], [h, -h], [h, h], [-h, h]];
      seeds.forEach((q, j) => { if (i === j) return; const a = q[0] - p[0], b = q[1] - p[1]; poly = clipHalf(poly, -a, -b, (q[0] * q[0] + q[1] * q[1] - p[0] * p[0] - p[1] * p[1]) / 2); });
      return poly;
    });
  }
  // Instanced spheres whose positions change every frame
  function dots(g, n, r, color, o = {}) {
    const m = new THREE.InstancedMesh(GEO.lo || GEO.sphere, mStd(color, o), n); m.frustumCulled = false; g.add(m);
    const M = new THREE.Matrix4();
    m.put = (i, x, y, z, s = 1) => { M.makeScale(r * s, r * s, r * s); M.setPosition(x, y, z); m.setMatrixAt(i, M); };
    m.done = k => { m.count = k; m.instanceMatrix.needsUpdate = true; };
    return m;
  }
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
  function timeline(v, ids, dur, onU) {
    const playB = $(ids.play), uS = $(ids.u);
    const st = { u: REDUCED ? 0.92 : 0, playing: !REDUCED, last: 0, hold: 0 };
    const sync = () => { playB.textContent = st.playing ? tx('Pause', '暫停') : tx('Play', '播放'); playB.setAttribute('aria-pressed', String(st.playing)); uS.value = Math.round(st.u * 1000); };
    // At the end of a run: hold the last frame, fade the model out, go back to the start, fade it in.
    const HOLD = 1.4, FADE = 0.3;
    const fade = a => { v.cv.style.opacity = a >= 1 ? '' : a.toFixed(3); };
    const unhold = () => { st.hold = 0; fade(1); };
    v.anim = t => {
      if (!st.playing) { st.last = t; return; }
      const dt = st.last ? Math.min(0.1, (t - st.last) / 1000) : 0; st.last = t;
      if (st.hold > 0 || st.u >= 1) {
        st.hold += dt; const h = st.hold - HOLD;
        if (h < 0) return;
        if (h < FADE) { fade(1 - h / FADE); return; }
        if (st.u > 0) { st.u = 0; uS.value = 0; onU(); }
        if (h < 2 * FADE) { fade((h - FADE) / FADE); return; }
        unhold(); return;
      }
      st.u = Math.min(1, st.u + dt / dur()); uS.value = Math.round(st.u * 1000); onU();
    };
    uS.addEventListener('input', () => { st.playing = false; unhold(); st.u = +uS.value / 1000; sync(); onU(); });
    playB.addEventListener('click', () => { st.playing = !st.playing; if (!st.playing) unhold(); sync(); });
    st.unhold = unhold;
    st.sync = sync; sync(); onLang(sync);
    return st;
  }
  // Surface of revolution cut open by a wedge, with both cut faces filled. Lathe frame: Y is the axis.
  function revolve(g, prof, mat, phi0 = 0.25 * Math.PI, phiL = 1.5 * Math.PI) {
    mat.side = THREE.DoubleSide;
    const lg = new THREE.LatheGeometry(prof.map(p => new THREE.Vector2(p[0], p[1])), 56, phi0, phiL);
    g.add(new THREE.Mesh(lg, mat));
    const sh = new THREE.Shape(prof.map(p => new THREE.Vector2(p[0], p[1])));
    [phi0, phi0 + phiL].forEach(ph => { const cg = new THREE.ShapeGeometry(sh); cg.rotateY(ph - Math.PI / 2); g.add(new THREE.Mesh(cg, mat)); });
  }
  const ball = (r, n = 24) => Array.from({ length: n + 1 }, (_, i) => { const t = Math.PI * i / n; return [r * Math.sin(t), -r * Math.cos(t)]; });
  const shellProf = (r0, r1, n = 24) => r0 < 1e-3 ? ball(r1, n) : ball(r1, n).concat(ball(r0, n).reverse());
  function clearGroup(g) { g.traverse(o => { if (o.geometry && !o.geometry.userData.shared) o.geometry.dispose(); if (o.material) { if (o.material.map) o.material.map.dispose(); o.material.dispose(); } }); g.clear(); }
  // Pointer: press or drag inside hit() calls set(px, py). Vertical page scrolling stays with the browser on touch.
  function dragOn(cv, hit, set) {
    cv.style.touchAction = 'pan-y'; cv.style.cursor = 'crosshair';
    let on = false;
    const pt = e => { const r = cv.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
    cv.addEventListener('pointerdown', e => { const p = pt(e); if (!hit(p[0], p[1])) return; on = true; try { cv.setPointerCapture(e.pointerId); } catch (_) {} set(p[0], p[1]); });
    cv.addEventListener('pointermove', e => { if (on) { const p = pt(e); set(p[0], p[1]); } });
    const end = () => { on = false; };
    cv.addEventListener('pointerup', end); cv.addEventListener('pointercancel', end);
  }
  const pct = v => (100 * v).toFixed(1) + '%';
  const f1 = v => (Math.abs(v) < 0.05 ? 0 : v).toFixed(1);

  /* =====================================================================
     Binary phase diagrams: data and reading
     A boundary is a composition x(T). A region holds one or two phases between a left and a right boundary over a
     temperature range; a two-phase region's phases are listed left to right. inv: three-phase lines. comp: line compounds.
     ===================================================================== */
  const crv = pts => mono(pts.slice().sort((p, q) => p[0] - q[0]));   // pts as [T, x]
  const K = v => { const f = () => v; f.k = true; return f; };
  const pw = (Tc, lo, hi) => T => (T < Tc ? lo(T) : hi(T));
  const PCOL = k => ({ L: COL.body, L1: COL.body, L2: tint(COL.body, '#C8467A', 0.35), V: T.muted, a: COL.corner, b: COL.face, g: COL.plane, m1: COL.plane, m2: tint(COL.plane, '#E25C9C', 0.5) }[k] || T.muted);
  const isLiq = k => k[0] === 'L';
  const KIND = { eu: () => tx('eutectic', '共晶'), pe: () => tx('peritectic', '包晶'), mo: () => tx('monotectic', '偏晶') };

  const CUNI = (() => {
    const liq = crv([[1084, 0], [1300, 45], [1350, 62], [1455, 100]]), sol = crv([[1084, 0], [1300, 58], [1350, 74], [1455, 100]]);
    return {
      comp: ['Cu', 'Ni'], xr: [0, 100], Tr: [1000, 1500], xs: 10, Ts: 50, xstep: 0.1, Tstep: 0.5,
      transitions: [[0, 1084, 'a', 'L'], [100, 1455, 'a', 'L']],
      ph: { L: { n: 'L', c: 'L' }, a: { n: 'α', c: 'a' } },
      reg: [
        { p: ['L'], T: [1084, 1500], l: K(0), r: liq, at: [22, 1420] },
        { p: ['L', 'a'], T: [1084, 1455], l: liq, r: sol, at: [58, 1322] },
        { p: ['a'], T: [1000, 1455], l: sol, r: K(100), at: [72, 1150] }
      ],
      inv: [], liq, sol,
      pre: [{ x: 70, T: 1350, l: ['Problem 10: 70% Ni, 1350 °C', '例題 10：70% Ni，1350 °C'] }, { x: 53, T: 1300, l: ['53% Ni, 1300 °C (slide p. 9)', '53% Ni，1300 °C（第 9 頁）'] }, { x: 70, T: 1250, l: ['70% Ni, 1250 °C', '70% Ni，1250 °C'] }]
    };
  })();

  const PBSN = (() => {
    const solA = crv([[183, 19.2], [230, 14.9], [275, 8.5], [327, 0]]), solvA = crv([[0, 1.5], [50, 2], [100, 5], [150, 10.5], [183, 19.2]]);
    const liqL = crv([[183, 61.9], [230, 47.9], [245, 40], [285, 20], [327, 0]]), liqR = crv([[183, 61.9], [232, 100]]);
    const solB = crv([[183, 97.5], [232, 100]]), solvB = crv([[0, 99.8], [100, 99], [183, 97.5]]);
    return {
      comp: ['Pb', 'Sn'], xr: [0, 100], Tr: [0, 350], xs: 10, Ts: 50, xstep: 0.1, Tstep: 0.5,
      transitions: [[0, 327, 'a', 'L'], [100, 232, 'b', 'L']],
      ph: { L: { n: 'L', c: 'L' }, a: { n: 'α', c: 'a' }, b: { n: 'β', c: 'b' } },
      reg: [
        { p: ['L'], T: [183, 350], l: liqL, r: liqR, at: [66, 300] },
        { p: ['a', 'L'], T: [183, 327], l: solA, r: liqL, at: [28, 225] },
        { p: ['L', 'b'], T: [183, 232], l: liqR, r: solB, at: [84, 198] },
        { p: ['a'], T: [0, 327], l: K(0), r: pw(183, solvA, solA), at: [4.5, 250] },
        { p: ['b'], T: [0, 232], l: pw(183, solvB, solB), r: K(100), at: [99, 120] },
        { p: ['a', 'b'], T: [0, 183], l: solvA, r: solvB, at: [55, 90] }
      ],
      inv: [{ T: 183, x: [19.2, 97.5], xm: 61.9, kind: 'eu', p: ['L', 'a', 'b'], w: [61.9, 19.2, 97.5] }],
      pre: [{ x: 40, T: 300, l: ['40% Sn, 300 °C (a)', '40% Sn，300 °C（a）'] }, { x: 40, T: 230, l: ['40% Sn, 230 °C (c)', '40% Sn，230 °C（c）'] }, { x: 40, T: 183, side: 1, l: ['40% Sn, 183 °C + ΔT (d)', '40% Sn，183 °C + ΔT（d）'] }, { x: 40, T: 183, side: -1, l: ['40% Sn, 183 °C − ΔT (e)', '40% Sn，183 °C − ΔT（e）'] }, { x: 61.9, T: 183, side: -1, l: ['Eutectic 61.9% Sn', '共晶 61.9% Sn'] }, { x: 41.2, T: 50, l: ['Problem 26: 41.2% Sn, 50 °C', '習題 26：41.2% Sn，50 °C'] }]
    };
  })();

  const PTAG = (() => {
    const liqA = crv([[1186, 66.3], [1400, 55], [1575, 30], [1769, 0]]), solA = crv([[1186, 10.5], [1400, 7], [1769, 0]]);
    const liqB = crv([[961, 100], [1150, 77], [1186, 66.3]]), solB = crv([[961, 100], [1050, 68], [1150, 48], [1186, 42.4]]);
    const solvA = crv([[400, 0.5], [800, 2], [1000, 4.5], [1186, 10.5]]), solvB = crv([[400, 90], [600, 86], [800, 73], [1000, 56], [1150, 44], [1186, 42.4]]);
    return {
      comp: ['Pt', 'Ag'], xr: [0, 100], Tr: [400, 1900], xs: 10, Ts: 200, xstep: 0.1, Tstep: 0.5,
      transitions: [[0, 1769, 'a', 'L'], [100, 961, 'b', 'L']],
      ph: { L: { n: 'L', c: 'L' }, a: { n: 'α', c: 'a' }, b: { n: 'β', c: 'b' } },
      reg: [
        { p: ['L'], T: [961, 1900], l: pw(1186, liqB, liqA), r: K(100), at: [75, 1550] },
        { p: ['a', 'L'], T: [1186, 1769], l: solA, r: liqA, at: [30, 1400] },
        { p: ['a'], T: [400, 1769], l: K(0), r: pw(1186, solvA, solA), at: [3.2, 1000] },
        { p: ['b', 'L'], T: [961, 1186], l: solB, r: liqB, at: [70, 1100] },
        { p: ['b'], T: [400, 1186], l: solvB, r: pw(961, solB, K(100)), at: [85, 800] },
        { p: ['a', 'b'], T: [400, 1186], l: solvA, r: solvB, at: [30, 750] }
      ],
      inv: [{ T: 1186, x: [10.5, 66.3], xm: 42.4, kind: 'pe', p: ['a', 'L', 'b'], w: [10.5, 66.3, 42.4] }],
      pre: [{ x: 42.4, T: 1400, l: ['42.4% Ag, 1400 °C', '42.4% Ag，1400 °C'] }, { x: 42.4, T: 1186, side: 1, l: ['42.4% Ag, 1186 °C + ΔT', '42.4% Ag，1186 °C + ΔT'] }, { x: 42.4, T: 1186, side: -1, l: ['42.4% Ag, 1186 °C − ΔT', '42.4% Ag，1186 °C − ΔT'] }, { x: 25, T: 1186, side: -1, l: ['25% Ag, 1186 °C − ΔT', '25% Ag，1186 °C − ΔT'] }, { x: 55, T: 1186, side: -1, l: ['55% Ag, 1186 °C − ΔT', '55% Ag，1186 °C − ΔT'] }]
    };
  })();

  const FENI = (() => {
    const liqD = crv([[1517, 5.4], [1538, 0]]), solD = crv([[1517, 4.0], [1538, 0]]);
    const liqG = crv([[1503, 9], [1517, 5.4]]), solG = crv([[1487, 9], [1517, 4.3]]);
    const dgL = crv([[1394, 0], [1517, 4.0]]), dgR = crv([[1394, 0], [1517, 4.3]]);
    return {
      comp: ['Fe', 'Ni'], xr: [0, 9], Tr: [1380, 1560], xs: 1, Ts: 20, xstep: 0.01, Tstep: 0.5,
      transitions: [[0, 1394, 'g', 'd'], [0, 1538, 'd', 'L']],
      ph: { L: { n: 'L', c: 'L' }, d: { n: 'δ', c: 'a' }, g: { n: 'γ', c: 'b' } },
      reg: [
        { p: ['L'], T: [1503, 1560], l: pw(1517, liqG, liqD), r: K(9), at: [6.5, 1545] },
        { p: ['d', 'L'], T: [1517, 1538], l: solD, r: liqD, at: [2.2, 1532] },
        { p: ['d'], T: [1394, 1538], l: K(0), r: pw(1517, dgL, solD), at: [0.6, 1480] },
        { p: ['g', 'L'], T: [1487, 1517], l: solG, r: liqG, at: [7.4, 1504] },
        { p: ['g'], T: [1380, 1517], l: pw(1394, K(0), dgR), r: pw(1487, K(9), solG), at: [6, 1430] },
        { p: ['d', 'g'], T: [1394, 1517], l: dgL, r: dgR, at: [2.9, 1500] }
      ],
      inv: [{ T: 1517, x: [4.0, 5.4], xm: 4.3, kind: 'pe', p: ['d', 'L', 'g'], w: [4.0, 5.4, 4.3] }],
      pre: [{ x: 4.2, T: 1517, side: 1, l: ['Problem 36: 4.2% Ni, 1517 °C + ΔT', '習題 36：4.2% Ni，1517 °C + ΔT'] }, { x: 4.3, T: 1517, side: -1, l: ['4.3% Ni, 1517 °C − ΔT', '4.3% Ni，1517 °C − ΔT'] }, { x: 4.3, T: 1525, l: ['4.3% Ni, 1525 °C', '4.3% Ni，1525 °C'] }]
    };
  })();

  const CUPB = (() => {
    const liq1 = crv([[955, 36], [1000, 21], [1050, 9], [1084.5, 0]]);
    const domeL = crv([[955, 36], [975, 44], [991, 63]]), domeR = crv([[955, 87], [975, 80], [991, 63]]);
    const liq2 = crv([[326, 99.94], [500, 99.2], [700, 97], [850, 93], [955, 87]]);
    const leadEnd = crv([[326, 99.94], [327.502, 100]]);
    return {
      comp: ['Cu', 'Pb'], xr: [0, 100], Tr: [200, 1100], xs: 10, Ts: 100, xstep: 0.01, Tstep: 0.001,
      transitions: [[0, 1084.5, 'a', 'L1'], [100, 327.502, 'b', 'L2']],
      ph: { L: { n: 'L', c: 'L' }, L1: { n: 'L₁', c: 'L1' }, L2: { n: 'L₂', c: 'L2' }, a: { n: 'α', c: 'a' }, b: { n: 'β', c: 'b' } },
      reg: [
        { p: ['a'], T: [200, 1084.5], l: K(0), r: K(0) },
        { p: ['L'], T: [991, 1100], l: liq1, r: K(100), at: [60, 1050] },
        { p: ['L1'], T: [955, 991], l: liq1, r: domeL, at: [24, 975] },
        { p: ['b'], T: [200, 327.502], l: K(100), r: K(100) },
        { p: ['L2'], T: [326, 991], l: pw(955, liq2, domeR), r: leadEnd, at: [95.5, 905] },
        { p: ['L2', 'b'], T: [326, 327.502], l: leadEnd, r: K(100) },
        { p: ['L1', 'L2'], T: [955, 991], l: domeL, r: domeR, at: [66, 975], callout: [84, 1040] },
        { p: ['a', 'L1'], T: [955, 1084.5], l: K(0), r: liq1, at: [8, 975] },
        { p: ['a', 'L2'], T: [326, 955], l: K(0), r: liq2, at: [45, 650] },
        { p: ['a', 'b'], T: [200, 326], l: K(0), r: K(100), at: [45, 260] }
      ],
      inv: [{ T: 955, x: [0, 87], xm: 36, kind: 'mo', p: ['L1', 'a', 'L2'], w: [36, 0, 87] }, { T: 326, x: [0, 100], xm: 99.94, kind: 'eu', p: ['L2', 'a', 'b'], w: [99.94, 0, 100] }],
      pre: [{ x: 70, T: 955, side: 1, l: ['Problem 32: 70% Pb, 955 °C + ΔT', '習題 32：70% Pb，955 °C + ΔT'] }, { x: 70, T: 955, side: -1, l: ['70% Pb, 955 °C − ΔT', '70% Pb，955 °C − ΔT'] }, { x: 70, T: 200, l: ['70% Pb, 200 °C', '70% Pb，200 °C'] }, { x: 36, T: 1020, l: ['36% Pb, 1020 °C', '36% Pb，1020 °C'] }]
    };
  })();

  const MGNI = (() => {
    const A = crv([[506, 23.5], [650, 0]]), B = crv([[506, 23.5], [650, 36], [760, 50.5]]);
    const C = crv([[760, 50.5], [950, 63], [1100, 75], [1147, 82.8]]), D = crv([[1097, 89], [1130, 86], [1147, 82.8]]);
    const E = crv([[1097, 89], [1300, 95], [1455, 100]]);
    return {
      comp: ['Mg', 'Ni'], xr: [0, 100], Tr: [300, 1550], xs: 10, Ts: 200, xstep: 0.1, Tstep: 0.5,
      transitions: [[0, 650, 'a', 'L'], [82.8, 1147, 'm2', 'L'], [100, 1455, 'b', 'L']],
      ph: { L: { n: 'L', c: 'L' }, a: { n: 'α', c: 'a' }, m1: { n: 'Mg₂Ni', c: 'm1' }, m2: { n: 'MgNi₂', c: 'm2' }, b: { n: 'β', c: 'b' } },
      comps: [{ x: 54.6, T1: 760, p: 'm1' }, { x: 82.8, T1: 1147, p: 'm2' }],
      reg: [
        { p: ['a'], T: [300, 650], l: K(0), r: K(0) },
        { p: ['b'], T: [300, 1455], l: K(100), r: K(100) },
        { p: ['L'], T: [506, 1147], l: pw(650, A, K(0)), r: pw(760, B, C) },
        { p: ['L'], T: [1147, 1550], l: K(0), r: E, at: [30, 1300] },
        { p: ['L'], T: [1097, 1147], l: D, r: E },
        { p: ['a', 'L'], T: [506, 650], l: K(0), r: A },
        { p: ['L', 'm1'], T: [506, 760], l: B, r: K(54.6), at: [46, 650] },
        { p: ['L', 'm2'], T: [760, 1147], l: C, r: K(82.8), at: [73, 870] },
        { p: ['m2', 'L'], T: [1097, 1147], l: K(82.8), r: D },
        { p: ['L', 'b'], T: [1097, 1455], l: E, r: K(100), at: [93, 1350] },
        { p: ['a', 'm1'], T: [300, 506], l: K(0), r: K(54.6), at: [24, 400] },
        { p: ['m1', 'm2'], T: [300, 760], l: K(54.6), r: K(82.8), at: [68.7, 500] },
        { p: ['m2', 'b'], T: [300, 1097], l: K(82.8), r: K(100), at: [91.4, 700] }
      ],
      inv: [{ T: 506, x: [0, 54.6], xm: 23.5, kind: 'eu', p: ['L', 'a', 'm1'], w: [23.5, 0, 54.6] }, { T: 760, x: [50.5, 82.8], xm: 54.6, kind: 'pe', p: ['m2', 'L', 'm1'], w: [82.8, 50.5, 54.6] }, { T: 1097, x: [82.8, 100], xm: 89, kind: 'eu', p: ['L', 'm2', 'b'], w: [89, 82.8, 100] }],
      pre: [{ x: 54.6, T: 700, l: ['Mg₂Ni, 700 °C', 'Mg₂Ni，700 °C'] }, { x: 54.6, T: 760, side: 1, l: ['Mg₂Ni composition, 760 °C + ΔT', 'Mg₂Ni 的成分，760 °C + ΔT'] }, { x: 82.8, T: 1146, l: ['MgNi₂ just below its melting point', 'MgNi₂ 熔點正下方'] }, { x: 82.8, T: 1148, l: ['MgNi₂ just above its melting point', 'MgNi₂ 熔點正上方'] }, { x: 23.5, T: 506, side: -1, l: ['Eutectic 23.5% Ni', '共晶 23.5% Ni'] }]
    };
  })();

  // Schematic A–B eutectic for the phase-rule unit
  const SCHEM = (() => {
    const solA = crv([[40, 18], [90, 0]]), solvA = crv([[0, 5], [40, 18]]), liqL = crv([[40, 62], [90, 0]]), liqR = crv([[40, 62], [75, 100]]);
    const solB = crv([[40, 92], [75, 100]]), solvB = crv([[0, 97], [40, 92]]);
    return {
      comp: ['A', 'B'], xr: [0, 100], Tr: [0, 100], xs: 20, Ts: 20, xstep: 0.1, Tstep: 0.5,
      transitions: [[0, 90, 'a', 'L'], [100, 75, 'b', 'L']],
      ph: { L: { n: 'L', c: 'L' }, a: { n: 'α', c: 'a' }, b: { n: 'β', c: 'b' } },
      reg: [
        { p: ['L'], T: [40, 100], l: liqL, r: liqR, at: [55, 85] },
        { p: ['a', 'L'], T: [40, 90], l: solA, r: liqL, at: [28, 55] },
        { p: ['L', 'b'], T: [40, 75], l: liqR, r: solB, at: [82, 50] },
        { p: ['a'], T: [0, 90], l: K(0), r: pw(40, solvA, solA), at: [5, 30] },
        { p: ['b'], T: [0, 75], l: pw(40, solvB, solB), r: K(100), at: [97, 25] },
        { p: ['a', 'b'], T: [0, 40], l: solvA, r: solvB, at: [52, 18] }
      ],
      inv: [{ T: 40, x: [18, 92], xm: 62, kind: 'eu', p: ['L', 'a', 'b'], w: [62, 18, 92] }]
    };
  })();

  const phaseTolerance = 1e-8;
  const fractionUnits = fraction => Math.round(1000 * fraction + 1e-9);
  const crosses = (line, composition) => composition > line.x[0] + phaseTolerance && composition < line.x[1] - phaseTolerance;
  const coolingLines = (diagram, composition) => diagram.inv.filter(line => crosses(line, composition)).sort((first, second) => second.T - first.T);
  function locate(D, x, T, side = 0) {
    const same = (first, second) => Math.abs(first - second) < phaseTolerance;
    const pure = same(x, 0) || same(x, 100);
    const transition = D.transitions.find(([composition, temp]) => same(composition, x) && same(temp, T));
    if (transition) return { kind: 'transition', pure, p: transition.slice(2), w: [x, x] };
    const line = D.inv.find(item => same(T, item.T) && crosses(item, x));
    if (line && !side) return { kind: 'three', inv: line, p: line.p, w: line.w };
    const near = line && side ? (side > 0 ? 'above' : 'below') : null;
    const limit = { near, nl: line };
    const digits = D.xstep < 0.1 ? 2 : 1;
    for (const compound of D.comps || []) if (same(x, compound.x) && (T < compound.T1 || T === compound.T1 && side <= 0)) return { kind: 'one', p: [compound.p], w: [compound.x], f: [1], digits, ...limit };
    let single;
    for (const R of D.reg) {
      if (T < R.T[0] || T > R.T[1]) continue;
      if (near && T === R.T[side > 0 ? 1 : 0]) continue;
      const l = R.l(T), r = R.r(T);
      if (x < l - phaseTolerance || x > r + phaseTolerance) continue;
      if (R.p.length === 1) {
        single ??= { kind: 'one', pure, p: R.p, w: [x], f: [1], R, digits, ...limit };
        continue;
      }
      if (same(l, r)) continue;
      if (same(x, l) || same(x, r)) {
        const index = same(x, l) ? 0 : 1;
        return { kind: 'one', pure, p: [R.p[index]], w: [x], f: [1], R, digits, edge: pure || near ? null : R.p[1 - index], ...limit };
      }
      const fr = (x - l) / (r - l);
      const distance = Math.min(x - l, r - x);
      let precision = Math.min(8, Math.max(digits, Math.ceil(-Math.log10(distance)), Math.ceil(2 - Math.log10(r - l))));
      while (precision < 8) {
        const start = +l.toFixed(precision), end = +r.toFixed(precision);
        if (fractionUnits((x - start) / (end - start)) === fractionUnits(fr)) break;
        precision++;
      }
      return { kind: 'two', p: R.p, w: [l, r], f: [1 - fr, fr], R, digits: precision, ...limit };
    }
    return single || { kind: 'out' };
  }

  function peritecticSnapshot(diagram, composition, line) {
    const [core, liquid, shell] = line.p;
    const before = locate(diagram, composition, line.T, 1);
    const after = locate(diagram, composition, line.T, -1);
    const halfway = phase => ((before.f[before.p.indexOf(phase)] ?? 0) + (after.f[after.p.indexOf(phase)] ?? 0)) / 2;
    return { m: { p: liquid }, g: { p: shell }, f: 1 - halfway(liquid), core: { p: core, f: halfway(core) } };
  }

  function microOf(D, x, T, st) {
    if (!st || st.kind === 'out') return null;
    if (st.kind === 'one') return { m: { p: st.p[0] } };
    if (st.kind === 'three') return st.inv.kind === 'pe' ? peritecticSnapshot(D, x, st.inv) : null;
    if (st.kind === 'transition') return null;
    const [p0, p1] = st.p;
    const grains = index => ({ m: { p: st.p[1 - index] }, g: { p: st.p[index] }, f: st.f[index] });
    if (isLiq(p0) && isLiq(p1)) return { ...grains(x < st.R.l(st.R.T[1]) ? 1 : 0), shape: 'drop' };
    if (isLiq(p0) || isLiq(p1)) return grains(isLiq(p0) ? 1 : 0);
    const eutectic = D.inv.find(line => line.kind === 'eu' && crosses(line, x) && line.p[1] === p0 && line.p[2] === p1);
    if (eutectic) {
      const [x1, x2] = eutectic.x, xm = eutectic.xm;
      const second = composition => clamp((composition - st.w[0]) / (st.w[1] - st.w[0]), 0, 1);
      const lam = { lam: [p0, p1, second(xm)] };
      if (Math.abs(x - xm) < phaseTolerance) return { m: lam, prim: null };
      const left = x < xm, fp = left ? (xm - x) / (xm - x1) : (x - xm) / (x2 - xm), pp = left ? p0 : p1;
      const fraction = left ? second(x1) : 1 - second(x2);
      return { m: lam, g: { p: pp, precipitate: left ? p1 : p0, fraction }, f: fp, prim: [pp, fp] };
    }
    const reaction = D.inv.find(line => line.kind === 'pe' && st.p.includes(line.p[0]) && st.p.includes(line.p[2]));
    if (reaction && (D === FENI || (crosses(reaction, x) && (x - reaction.xm) * (reaction.w[0] - reaction.xm) > 0))) {
      return grains(st.p.indexOf(reaction.p[0]));
    }
    const parent = reaction ? (x <= reaction.x[0] ? 0 : 1) : (st.f[0] >= st.f[1] ? 0 : 1);
    return { m: { p: st.p[parent], precipitate: st.p[1 - parent], fraction: st.f[1 - parent] } };
  }

  // Fixed seeds for the microstructure circles (unit radius)
  const MIC = (() => {
    // The blob draws are no longer drawn; they stay so the random sequence, and so the grain seeds below, do not move
    const r = rng(8081), blobs = []; let n = 0;
    while (blobs.length < 12 && n++ < 5000) { const a = r() * 2 * Math.PI, d = 0.8 * Math.sqrt(r()), x = d * Math.cos(a), y = d * Math.sin(a); if (blobs.every(o => Math.hypot(o.x - x, o.y - y) > 0.36)) blobs.push({ x, y, w: 0.75 + 0.5 * r(), a: r() * 6, b: r() * 6 }); }
    const gs = []; n = 0;
    while (gs.length < 11 && n++ < 5000) { const a = r() * 2 * Math.PI, d = 1.05 * Math.sqrt(r()), x = d * Math.cos(a), y = d * Math.sin(a); if (gs.every(o => Math.hypot(o[0] - x, o[1] - y) > 0.42)) gs.push([x, y]); }
    const cs = [[-0.45, -0.3], [0.5, -0.4], [0.05, 0.55], [-0.6, 0.5]];
    const wob = gs.map(() => [r() * 6, r() * 6]);
    const grain = (index, angle) => 1 + 0.12 * Math.sin(3 * angle + wob[index][0]) + 0.06 * Math.sin(5 * angle + wob[index][1]);
    const alpha = [[-0.52, -0.35], [0.06, -0.59], [0.56, -0.17], [-0.08, 0.02], [-0.45, 0.47], [0.27, 0.55]];
    const beta = [[-0.82, 0.08], [-0.55, -0.45], [-0.48, 0.58], [-0.22, 0.1], [0.07, -0.58], [0.12, 0.48], [0.4, -0.12], [0.67, 0.48], [0.77, -0.35]];
    const rounded = (index, angle) => {
      const [tilt, offset] = wob[index];
      return (0.85 + 0.05 * offset) * (1 + 0.15 * Math.sin(2 * angle + tilt)
        + 0.11 * Math.cos(3 * angle + offset) + 0.05 * Math.sin(5 * angle - tilt));
    };
    const elongated = (index, angle) => {
      const [tilt, offset] = wob[index];
      const axis = angle - (tilt - 3) * 0.045;
      const width = 1 + 0.08 * Math.cos(3 * angle + offset) + 0.05 * Math.sin(7 * angle + tilt);
      return width / Math.hypot(Math.cos(axis), Math.sin(axis) / (2.5 + 0.32 * offset));
    };
    function field(seeds, profile, stretch = 1) {
      const compressed = seeds.map(([left, top]) => [left, top / stretch]);
      const grains = voronoi(compressed, 1.3).map(cell => cell.map(([left, top]) => [left, top * stretch]));
      const distances = [];
      for (let row = -60; row <= 60; row++) for (let column = -60; column <= 60; column++) {
        const left = column / 60, top = row / 60;
        if (left * left + top * top > 1) continue;
        let nearest = 0, shortest = Infinity;
        compressed.forEach(([horizontal, vertical], index) => {
          const distance = (left - horizontal) ** 2 + (top / stretch - vertical) ** 2;
          if (distance < shortest) { shortest = distance; nearest = index; }
        });
        const dx = left - seeds[nearest][0], dy = top - seeds[nearest][1];
        distances.push(Math.hypot(dx, dy) / profile(nearest, Math.atan2(dy, dx)));
      }
      distances.sort((first, second) => first - second);
      const growth = fraction => distances[Math.min(distances.length - 1, Math.floor(fraction * distances.length))];
      return { seeds, grains, profile, growth };
    }
    return {
      grain: field(gs, grain), drop: field(gs, () => 1),
      lead: field(alpha, rounded), tin: field(beta, elongated, 3),
      colonies: voronoi(cs, 1.3).map((p, i) => ({ p, ang: [0.5, -0.7, 1.3, 2.2][i] }))
    };
  })();
  function drawMicro(x, cx, cy, R, desc, diagram) {
    const color = phase => PCOL(diagram.ph[phase].c);
    const phaseFill = phase => tint(color(phase), T.stage, isLiq(phase) ? 0.35 : 0.12);
    x.save(); x.beginPath(); x.arc(cx, cy, R, 0, 7); x.clip();
    const polyPath = (pts, s = R, ox = cx, oy = cy) => { x.beginPath(); pts.forEach((q, i) => (i ? x.lineTo(ox + q[0] * s, oy + q[1] * s) : x.moveTo(ox + q[0] * s, oy + q[1] * s))); x.closePath(); };
    function stripes(c1, c2, f2) {
      MIC.colonies.forEach(c => {
        x.save(); polyPath(c.p); x.clip(); x.fillStyle = phaseFill(c1); x.fillRect(cx - R, cy - R, 2 * R, 2 * R);
        x.translate(cx, cy); x.rotate(c.ang); x.fillStyle = tint(color(c2), T.ink, 0.15); const per = 5.5;
        for (let k = -R * 1.5; k < R * 1.5; k += per) x.fillRect(k, -R * 1.5, per * f2, R * 3);
        x.restore();
      });
    }
    function precipitates(region, path) {
      const spacing = R / 8, random = rng(512);
      const radius = spacing * Math.sqrt(region.fraction / Math.PI);
      x.save(); path(); x.clip(); x.fillStyle = phaseFill(region.precipitate);
      x.beginPath();
      for (let row = -8; row <= 8; row++) for (let column = -8; column <= 8; column++) {
        const px = cx + (column + 0.46 * (random() - 0.5)) * spacing;
        const py = cy + (row + 0.46 * (random() - 0.5)) * spacing;
        x.moveTo(px, py);
        x.ellipse(px, py, radius * 1.35, radius / 1.35, random() * Math.PI, 0, 2 * Math.PI);
      }
      x.fill(); x.restore();
    }
    function fillStyle(s, path) {
      if (s.lam) { x.save(); path(); x.clip(); stripes(s.lam[0], s.lam[1], s.lam[2]); x.restore(); return; }
      x.fillStyle = phaseFill(s.p); path(); x.fill();
      if (s.fraction > 0) precipitates(s, path);
    }
    const whole = () => { x.beginPath(); x.rect(cx - R, cy - R, 2 * R, 2 * R); };
    fillStyle(desc.m, whole);
    const primary = desc.g?.p ?? desc.m.p;
    const field = diagram === PBSN ? (primary === 'b' ? MIC.tin : MIC.lead) : MIC[desc.shape ?? 'grain'];
    if (desc.m.p && !isLiq(desc.m.p)) { x.strokeStyle = tint(color(desc.m.p), T.ink, 0.45); x.lineWidth = 1; field.grains.forEach(g => { polyPath(g); x.stroke(); }); }
    function grow(region, fraction) {
      if (!region || !(fraction > 0)) return;
      const radius = Math.max(1 / R, field.growth(fraction));
      const solid = !isLiq(region.p), edge = tint(color(region.p), T.ink, 0.45);
      const steps = field === MIC.tin ? 96 : 48;
      field.seeds.forEach((g, k) => {
        const disc = () => {
          x.beginPath();
          for (let step = 0; step <= steps; step++) {
            const angle = step / steps * 2 * Math.PI;
            const distance = radius * field.profile(k, angle);
            const px = cx + (g[0] + distance * Math.cos(angle)) * R;
            const py = cy + (g[1] + distance * Math.sin(angle)) * R;
            if (step) x.lineTo(px, py); else x.moveTo(px, py);
          }
          x.closePath();
        };
        x.save(); polyPath(field.grains[k]); x.clip();
        fillStyle(region, disc);
        x.strokeStyle = edge; x.lineWidth = 1; x.globalAlpha = 0.7; disc(); x.stroke();
        if (solid) { disc(); x.clip(); polyPath(field.grains[k]); x.stroke(); }   // grain boundaries where two grains meet
        x.globalAlpha = 1; x.restore();
      });
    }
    grow(desc.g, desc.f);
    if (desc.core) grow(desc.core, desc.core.f);
    x.restore();
    x.strokeStyle = T.line; x.lineWidth = 1.2; x.beginPath(); x.arc(cx, cy, R, 0, 7); x.stroke();
  }

  function plotText(ctx, text, left, top) {
    ctx.save();
    ctx.strokeStyle = T.stage; ctx.lineWidth = 3; ctx.lineJoin = 'round';
    ctx.strokeText(text, left, top);
    ctx.fillText(text, left, top);
    ctx.restore();
  }

  function regionLabel(ctx, region, text, frame, box, options) {
    const { X, Y, iY } = frame;
    const width = ctx.measureText(text).width;
    const vertical = options.showF && region.p.length === 1 && region.p[0] !== 'L';
    const halfW = vertical ? 6 : width / 2 + 2, halfH = vertical ? width / 2 + 2 : 7;
    const targetX = X(region.at[0]), targetY = Y(region.at[1]);
    if (region.callout) {
      const anchor = X(region.callout[0]), baseline = Y(region.callout[1]);
      ctx.save(); ctx.strokeStyle = T.muted; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(targetX, targetY); ctx.lineTo(anchor, baseline + 4); ctx.stroke();
      ctx.textAlign = 'center'; plotText(ctx, text, anchor, baseline);
      ctx.restore();
      return;
    }
    const first = Math.max(box[1], Y(region.T[1])) + halfH;
    const last = Math.min(box[3] - (options.tie ? 28 : 14), Y(region.T[0])) - halfH;
    let best = Infinity, left = clamp(targetX, box[0] + halfW, box[2] - halfW), top = (first + last) / 2;
    for (let row = first; row <= last; row += 3) {
      const temperatures = [iY(row - halfH), iY(row), iY(row + halfH)];
      const start = Math.max(...temperatures.map(temp => X(region.l(temp)))) + halfW;
      const end = Math.min(...temperatures.map(temp => X(region.r(temp)))) - halfW;
      const center = start <= end ? clamp(targetX, start, end) : (start + end) / 2;
      const column = clamp(center, box[0] + halfW, box[2] - halfW);
      let cost = Math.abs(row - targetY) + Math.abs(column - targetX) + 6 * Math.max(0, start - end);
      if (options.point) {
        const [comp, temp] = options.point;
        if (Math.abs(row - Y(temp)) < halfH + 7 && (options.tie || Math.abs(column - X(comp)) < halfW + 8)) cost += 500;
        if (options.tie && row > Y(temp) && options.tie.some(value => Math.abs(column - X(value)) < halfW)) cost += 18;
        if (options.alloy && Math.abs(column - X(comp)) < halfW) cost += 12;
      }
      if (cost < best) { best = cost; left = column; top = row; }
    }
    ctx.save(); ctx.translate(left, top);
    if (vertical) ctx.rotate(-Math.PI / 2);
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    plotText(ctx, text, 0, 0);
    ctx.restore();
  }

  // Draw the fields and boundaries of a diagram into box; returns the mappers
  function drawDiagram(x, D, box, o = {}) {
    const xr = o.xr || D.xr, Tr = o.Tr || D.Tr;
    const fr = frame2d(x, box, xr, Tr, { xt: ticks(xr[0], xr[1], o.xs || D.xs), yt: ticks(Tr[0], Tr[1], o.Ts || D.Ts), xl: o.xl ?? tx(`Weight percent ${D.comp[1]}`, `${D.comp[1]} 的重量百分比（wt%）`), yl: o.yl ?? tx('Temperature (°C)', '溫度（°C）'), ylOff: 40 });
    const { X, Y } = fr;
    x.save(); x.beginPath(); x.rect(box[0], box[1], box[2] - box[0], box[3] - box[1]); x.clip();
    const N = 90, span = R => { const a = Math.max(R.T[0], Tr[0]), b = Math.min(R.T[1], Tr[1]); return [a, b]; };
    D.reg.forEach(R => {
      if (R.p.length !== 1) return; const [a, b] = span(R); if (b <= a) return;
      x.beginPath();
      for (let i = 0; i <= N; i++) { const t = a + (b - a) * i / N, px = X(R.l(t)), py = Y(t); i ? x.lineTo(px, py) : x.moveTo(px, py); }
      for (let i = N; i >= 0; i--) { const t = a + (b - a) * i / N; x.lineTo(X(R.r(t)), Y(t)); }
      x.closePath(); x.fillStyle = PCOL(D.ph[R.p[0]].c); x.globalAlpha = isLiq(R.p[0]) ? 0.13 : 0.17; x.fill(); x.globalAlpha = 1;
    });
    x.strokeStyle = T.ink; x.lineWidth = 1.6; x.globalAlpha = 0.85;
    D.reg.forEach(R => {
      const [a, b] = span(R); if (b <= a) return;
      [R.l, R.r].forEach(f => { if (f.k) return; x.beginPath(); for (let i = 0; i <= N; i++) { const t = a + (b - a) * i / N, px = X(f(t)), py = Y(t); i ? x.lineTo(px, py) : x.moveTo(px, py); } x.stroke(); });
    });
    D.inv.forEach(L => { x.lineWidth = 1.8; x.beginPath(); x.moveTo(X(L.x[0]), Y(L.T)); x.lineTo(X(L.x[1]), Y(L.T)); x.stroke(); });
    (D.comps || []).forEach(c => { x.strokeStyle = PCOL(D.ph[c.p].c); x.lineWidth = 3; x.beginPath(); x.moveTo(X(c.x), Y(Tr[0])); x.lineTo(X(c.x), Y(c.T1)); x.stroke(); });
    x.globalAlpha = 1;
    if (!o.noLabels) {
      x.font = FONT(500, 10.5); x.textAlign = 'center';
      D.reg.forEach(R => {
        if (!R.at || R.at[0] < xr[0] || R.at[0] > xr[1] || R.at[1] < Tr[0] || R.at[1] > Tr[1]) return;
        const s = R.p.map(k => D.ph[k].n).join(' + ') + (o.showF ? ' · F = ' + (3 - R.p.length) : '');
        x.fillStyle = R.p.length === 1 ? tint(PCOL(D.ph[R.p[0]].c), T.ink, 0.35) : T.muted;
        regionLabel(x, R, s, fr, box, o);
      });
      (D.comps || []).forEach(c => { x.save(); x.translate(X(c.x) - 5, Y(Tr[0]) - 8); x.rotate(-Math.PI / 2); x.font = FONT(600, 10.5); x.fillStyle = tint(PCOL(D.ph[c.p].c), T.ink, 0.3); x.textAlign = 'left'; x.fillText(D.ph[c.p].n, 0, 0); x.restore(); });
    }
    x.restore();
    if (!o.noEnds) {
      x.font = MFONT(600, 10); x.fillStyle = T.muted;
      x.textAlign = 'left'; if (xr[0] === 0) x.fillText(D.comp[0], box[0] + 4, box[3] - 5);
      x.textAlign = 'right'; if (xr[1] === 100) x.fillText(D.comp[1], box[2] - 4, box[3] - 5);
    }
    return fr;
  }
  const nm = (D, k) => D.ph[k].n;
  // A phase name as TeX: α → \alpha, Mg₂Ni → Mg_2Ni, upright
  const GREEK = { α: '\\alpha ', β: '\\beta ', γ: '\\gamma ', δ: '\\delta ' };
  const texPh = n => `\\mathrm{${n.replace(/[αβγδ]/g, c => GREEK[c]).replace(/[₀-₉]/g, c => '_' + (c.charCodeAt(0) - 0x2080))}}`;
  const phasePct = value => {
    const smallest = Math.min(value, 1 - value);
    const digits = smallest > 0 && smallest < 0.0005 ? Math.ceil(-Math.log10(smallest)) - 2 : 1;
    return (100 * value).toFixed(digits) + '%';
  };
  const pctT = value => phasePct(value).replace('%', '\\%');
  function reactionText(D, L) {
    const n = k => nm(D, k), w = L.w.map(value => value.toFixed(D === CUPB && L.T === 326 ? 2 : 1));
    return L.kind === 'pe' ? `${n(L.p[0])} (${w[0]}) + ${n(L.p[1])} (${w[1]}) → ${n(L.p[2])} (${w[2]})` : `${n(L.p[0])} (${w[0]}) → ${n(L.p[1])} (${w[1]}) + ${n(L.p[2])} (${w[2]})`;
  }

  const compositionText = (state, value) => value.toFixed(state.digits ?? 1);
  function shownF(st) {
    if (st.kind !== 'two') return st.f;
    const q = fractionUnits(st.f[1]) / 1000;
    if (q === 0 || q === 1) return st.f;
    return [1 - q, q];
  }

  function coolingText(diagram, composition, state, micro) {
    const lines = coolingLines(diagram, composition);
    const eutectic = lines.find(line => line.kind === 'eu');
    const peritectic = lines.find(line => line.kind === 'pe');
    const notes = [];
    if (eutectic) {
      const exact = Math.abs(composition - eutectic.xm) < phaseTolerance;
      const lean = composition < eutectic.xm;
      const type = exact ? tx('Eutectic', '共晶成分') : lean ? tx('Hypoeutectic', '亞共晶') : tx('Hypereutectic', '過共晶');
      const solid = nm(diagram, eutectic.p[lean ? 1 : 2]);
      const label = peritectic ? tx('Solid before the eutectic', '共晶反應前的固相') : tx('Proeutectic', '初晶');
      const prefix = `<b>${type}</b> · `;
      if (exact) notes.push(prefix + tx(`No primary solid. All liquid freezes at ${eutectic.T} °C.`, `沒有初晶，液相在 ${eutectic.T} °C 全部凝固成共晶組織。`));
      else if (micro?.prim) {
        const fraction = micro.prim[1];
        notes.push(prefix + `${label} ${solid} ${phasePct(fraction)} · ${tx('Eutectic constituent', '共晶組織')} ${phasePct(1 - fraction)}`);
        notes.push(tx(`These amounts follow from the solid and liquid just above ${eutectic.T} °C. The table counts each phase at the selected temperature.`, `這兩個比例取自 ${eutectic.T} °C 正上方的固相與液相。表格列出目前溫度下各相的總量。`));
      } else {
        notes.push(prefix + `${label} ${solid} · ` + tx(`Remaining liquid freezes at ${eutectic.T} °C.`, `剩餘液相在 ${eutectic.T} °C 凝固成共晶組織。`));
      }
    } else if (diagram === PBSN && !state.pure) {
      const matrix = composition < diagram.inv[0].xm ? 'α' : 'β';
      notes.push(tx(`Solidification ends as ${matrix}. No eutectic forms.`, `凝固完成時只有 ${matrix}，沒有共晶組織。`));
    }
    if (peritectic) {
      const [core, liquid, shell] = peritectic.p.map(phase => nm(diagram, phase));
      const remaining = Math.abs(composition - peritectic.xm) < phaseTolerance ? null
        : (composition - peritectic.xm) * (peritectic.w[0] - peritectic.xm) > 0 ? core : liquid;
      const end = remaining ? tx(`${remaining} remains just after the reaction.`, `反應剛結束時還有 ${remaining}。`) : tx(`Only ${shell} remains just after the reaction.`, `反應剛結束時只剩 ${shell}。`);
      notes.unshift(tx(`${core} forms first. At ${peritectic.T} °C, ${shell} grows around ${core} at the liquid interface. `, `最先形成的是 ${core}。在 ${peritectic.T} °C，${shell} 從固液界面開始包覆 ${core}。`) + end);
    }
    if (micro?.shape === 'drop') {
      const drop = nm(diagram, micro.g.p), parent = nm(diagram, micro.m.p);
      notes.unshift(tx(`Two liquids. ${drop} droplets separate from ${parent}.`, `兩相都是液體。${drop} 從 ${parent} 中分離成液滴。`));
    } else if (lines.some(line => line.kind === 'mo')) {
      notes.unshift(tx('At 955 °C, L₁ transforms into α and L₂. On further cooling, α grows in L₂.', '在 955 °C，L₁ 轉變成 α 和 L₂。繼續降溫，α 在 L₂ 中長大。'));
    }
    return notes.map(note => `<p>${note}</p>`).join('');
  }

  // The reading as text: phases, compositions, amounts, lever arithmetic
  function readText(D, x, T, st, mic) {
    const B = D.comp[1], wt = v => `${compositionText(st, v)} wt% ${B}`, N = k => nm(D, k);
    if (st.kind === 'out') return `<p>${tx('Outside the diagram.', '超出相圖範圍。')}</p>`;
    if (st.kind === 'transition') {
      const title = !st.p.some(isLiq) ? tx('Solid-state transition', '固態轉變點')
        : st.pure ? tx('Melting point', '熔點') : tx('Congruent melting', '一致熔融點');
      const subject = st.pure ? D.comp[x === 0 ? 0 : 1] : N(st.p[0]);
      return `<h4>${subject} · ${title} · ${T} °C</h4><p><b>${st.p.map(N).join(' + ')}</b> · F = 0</p><p>${tx('At fixed pressure both phases can coexist here. They have the same composition, so the lever rule cannot determine their amounts.', '固定壓力下，兩相可以在這個溫度共存。兩相的成分相同，無法用槓桿法則決定各相比例。')}</p>`;
    }
    const path = coolingText(D, x, st, mic);
    let near = '';
    if (st.near) near = `<p>${st.near === 'above' ? tx(`Just above the ${st.nl.T} °C ${KIND[st.nl.kind]()} line (+ΔT): read at the line itself.`, `剛好在 ${st.nl.T} °C ${KIND[st.nl.kind]()}線上方（+ΔT）：在線上讀。`) : tx(`Just below the ${st.nl.T} °C ${KIND[st.nl.kind]()} line (−ΔT): the reaction has finished.`, `剛好在 ${st.nl.T} °C ${KIND[st.nl.kind]()}線下方（−ΔT）：反應已經完成。`)}</p>`;
    if (st.kind === 'three') {
      const L = st.inv;
      const example = mic?.core ? `<p>${tx('The sketch assumes 50% reaction progress. Temperature and composition alone do not fix the amounts.', '圖中假設包晶反應進行到一半。單靠溫度與成分無法決定三相比例。')}</p>` : '';
      return `<h4>${tx(`On the ${KIND[L.kind]()} line, ${L.T} °C`, `在 ${L.T} °C 的${KIND[L.kind]()}線上`)}</h4>${path}${example}<p>${tx('Three phases coexist, P = 3: ', '三相共存，P = 3：')}${TeX`F = C - P + 1 = 2 - 3 + 1 = 0`}${tx('. On cooling:', '。冷卻時：')}</p><p><b>${reactionText(D, L)}</b></p><p>${tx(`Numbers are wt% ${B}. The amounts change while the reaction runs; read them a little above (+ΔT) or below (−ΔT).`, `數字是 wt% ${B}。反應進行時各相的量一直在變；在稍上方（+ΔT）或稍下方（−ΔT）讀。`)}</p>`;
    }
    const H = k => N(k).replace(/[₀-₉]/g, c => `<sub>${c.charCodeAt(0) - 0x2080}</sub>`); // the heading font has no ₂
    const fixed = D.comps?.some(compound => compound.p === st.p[0]);
    const head = st.edge
      ? `<h4>${tx('Phase boundary', '相界')} · ${H(st.p[0])} + ${H(st.edge)} · F = 1</h4><p>${tx(`At this endpoint the fraction of ${N(st.edge)} tends to zero.`, `在連結線的這一端，${N(st.edge)} 的比例趨近於零。`)}</p>`
      : st.kind === 'one'
      ? `<h4>${tx('One phase: ', '單相：')}${H(st.p[0])} · ${fixed ? tx('Fixed composition', '固定成分') : st.pure ? 'F = 1' : 'F = 2'}</h4>`
      : `<h4>${tx('Two phases: ', '兩相：')}${H(st.p[0])} + ${H(st.p[1])} · F = 1</h4>`;
    const fr = shownF(st);
    let rows;
    if (st.kind === 'one') rows = `<tr><td>${N(st.p[0])}</td><td class="num">${wt(st.w[0] ?? x)}</td><td class="num">100%</td></tr>`;
    else rows = st.p.map((k, i) => `<tr><td>${N(k)}</td><td class="num">${wt(st.w[i])}</td><td class="num">${phasePct(fr[i])}</td></tr>`).join('');
    const tbl = `<table><thead><tr><th>${tx('Phase', '相')}</th><th>${tx('Composition', '成分')}</th><th>${tx('Amount (wt%)', '量（wt%）')}</th></tr></thead><tbody>${rows}</tbody></table>`;
    let lever = '';
    if (st.kind === 'two') {
      const [a, b] = st.w, s0 = N(st.p[0]), s1 = N(st.p[1]);
      const A = compositionText(st, a), Bv = compositionText(st, b), X0 = compositionText(st, x), d = (p, q) => compositionText(st, +p - +q);
      const line = (s, p, q, f) => `X_{${texPh(s)}} &= \\dfrac{${p} - ${q}}{${Bv} - ${A}} = \\dfrac{${d(p, q)}}{${d(Bv, A)}} = ${pctT(f)}`;
      lever = `<p>${tx(`Lever: each phase gets the arm on the far side, over the whole tie line (${A} to ${Bv}).`, `槓桿：每一相的比例 = 對側臂長 ÷ 連結線全長（${A} 到 ${Bv}）。`)}</p><div class="eq calc">${tex(`\\begin{aligned}${line(s0, Bv, X0, fr[0])} \\\\[10pt] ${line(s1, X0, A, fr[1])}\\end{aligned}`, true)}</div>`;
    }
    let micro = '';
    if (mic?.m.lam && !mic.prim) micro = `<p>${tx('100% eutectic constituent, shown as fine layers of both phases.', '100% 共晶組織，圖中以兩相交錯的細層片表示。')}</p>`;
    const region = mic?.g?.fraction ? mic.g : mic?.m;
    if (region?.fraction > 0) {
      const phase = N(region.precipitate), matrix = N(region.p);
      micro += `<p>${tx(`The fine particles show ${phase} precipitating from ${matrix} as solubility falls. The table includes all ${phase}.`, `固溶度隨降溫降低，${matrix} 內的細小顆粒是析出的 ${phase}。表格已把這些 ${phase} 算進去。`)}</p>`;
    }
    return head + path + near + micro + tbl + lever;
  }

  // An interactive diagram: sliders, draggable point, tie line, lever and microstructure
  function reader(cfg) {
    const cv = $(cfg.cv), xS = $(cfg.x), TS = $(cfg.T), info = $(cfg.info), pre = $(cfg.pre);
    let D = cfg.D, map = null, box = null;
    const st = { x: +xS.value, T: +TS.value, side: 0 };
    let examples = [];
    const jumps = document.createElement('div');
    jumps.className = 'ctl';
    TS.parentElement.after(jumps);
    function reactionButtons() {
      const lines = coolingLines(D, st.x);
      const key = lines.map(line => `${KIND[line.kind]()}-${line.T}`).join(',');
      if (jumps.dataset.lines !== key) {
        jumps.dataset.lines = key;
        jumps.style.display = lines.length ? '' : 'none';
        jumps.innerHTML = lines.map(line => {
          const kind = KIND[line.kind]();
          const title = `${kind[0].toUpperCase()}${kind.slice(1)} · ${line.T} °C`;
          const buttons = [1, 0, -1].map(side => {
            const caption = side === 1 ? tx('Before +ΔT', '反應前 +ΔT') : side === -1 ? tx('After −ΔT', '反應後 −ΔT') : tx('On line', '反應中');
            return `<button type="button" data-v="${line.T}/${side}">${caption}</button>`;
          }).join('');
          return `<div class="row"><span class="ctl-label">${title}</span><div class="seg" role="group" aria-label="${title}">${buttons}</div></div>`;
        }).join('');
      }
      setSeg(jumps, `${st.T}/${st.side}`);
    }
    seg(jumps, value => {
      [st.T, st.side] = value.split('/').map(Number);
      TS.value = st.T;
      presets();
      upd();
    });
    function setD(nd, keep) {
      D = nd; xS.min = D.xr[0]; xS.max = D.xr[1]; xS.step = D.xstep; TS.min = D.Tr[0]; TS.max = D.Tr[1]; TS.step = D.Tstep;
      examples = [...D.pre, ...D.transitions.map(([composition, temp, solid, product]) => {
        const label = composition === 0 ? D.comp[0] : composition === 100 ? D.comp[1] : nm(D, solid);
        const pair = `${nm(D, solid)} ⇌ ${nm(D, product)}`;
        return { x: composition, T: temp, l: [`${label} · ${temp} °C (${pair})`, `${label} · ${temp} °C（${pair}）`] };
      })];
      if (D === CUPB) examples.push({ x: 99.99, T: 326.5, l: ['99.99% Pb, 326.5 °C', '99.99% Pb，326.5 °C'] });
      if (D === PBSN) examples.push({ x: 80, T: 183, side: -1, l: ['Hypereutectic 80% Sn', '過共晶 80% Sn'] });
      if (D === MGNI) examples.push({ x: 52, T: 760, side: 1, l: ['52% Ni · two reactions', '52% Ni · 包晶再共晶'] });
      if (!keep || D === CUPB) { st.x = examples[0].x; st.T = examples[0].T; st.side = examples[0].side || 0; }
      xS.value = st.x; TS.value = st.T; presets();
    }
    function presets() {
      if (!pre) return;
      pre.innerHTML = examples.map((p, i) => `<button type="button" data-v="${i}">${tx(p.l[0], p.l[1])}</button>`).join('');
      const i = examples.findIndex(p => Math.abs(p.x - st.x) < 1e-6 && Math.abs(p.T - st.T) < 1e-6 && (p.side || 0) === st.side);
      setSeg(pre, String(i));
    }
    if (pre) seg(pre, v => { const p = examples[+v]; st.x = p.x; st.T = p.T; st.side = p.side || 0; xS.value = st.x; TS.value = st.T; upd(); });
    function Ttxt() {
      return `${st.T} °C${st.side ? (st.side > 0 ? ' + ΔT' : ' − ΔT') : ''}`;
    }
    function paint(x, W, H) {
      blank(x, W, H);
      const wide = W >= 380 && H < 600; let mc;
      if (wide) { const dw = Math.round(W * (W >= 600 ? 0.6 : 0.64)); box = [56, 16, dw, H - 98]; const cw = W - dw; mc = { R: Math.max(40, Math.min(cw / 2 - (W >= 600 ? 26 : 12), (H - 130) / 2)) }; mc.cx = dw + cw / 2 + 6; mc.cy = 52 + mc.R; }
      else { const dh = Math.round(H * 0.56); box = [50, 14, W - 14, dh]; mc = { R: Math.max(40, Math.min(W / 2 - 34, (H - dh - 140) / 2)) }; mc.cx = W / 2; mc.cy = dh + 104 + mc.R; }
      const s = locate(D, st.x, st.T, st.side);
      map = drawDiagram(x, D, box, { showF: cfg.showF, point: [st.x, st.T], alloy: true, tie: s.kind === 'two' && s.w });
      const { X, Y } = map;
      // tie line
      if (s.kind === 'two') {
        const [a, b] = s.w, py = Y(st.T);
        x.strokeStyle = T.ink; x.lineWidth = 2.2; x.beginPath(); x.moveTo(X(a), py); x.lineTo(X(b), py); x.stroke();
        s.p.forEach((k, i) => {
          const px = X(s.w[i]); x.setLineDash([3, 3]); x.strokeStyle = T.muted; x.lineWidth = 1; x.beginPath(); x.moveTo(px, py); x.lineTo(px, box[3]); x.stroke(); x.setLineDash([]);
          x.fillStyle = PCOL(D.ph[k].c); x.beginPath(); x.arc(px, py, 5, 0, 7); x.fill(); x.strokeStyle = T.stage; x.lineWidth = 1.5; x.stroke();
        });
      } else if (s.kind === 'three') {
        const L = s.inv; x.strokeStyle = T.hi; x.lineWidth = 3; x.beginPath(); x.moveTo(X(L.x[0]), Y(L.T)); x.lineTo(X(L.x[1]), Y(L.T)); x.stroke();
        L.p.forEach((k, i) => { x.fillStyle = PCOL(D.ph[k].c); x.beginPath(); x.arc(X(L.w[i]), Y(L.T), 5.5, 0, 7); x.fill(); x.strokeStyle = T.stage; x.lineWidth = 1.5; x.stroke(); });
      }
      // vertical alloy line and the state point
      x.setLineDash([2, 4]); x.strokeStyle = T.hi; x.globalAlpha = 0.6; x.lineWidth = 1; x.beginPath(); x.moveTo(X(st.x), box[1]); x.lineTo(X(st.x), box[3]); x.stroke(); x.setLineDash([]); x.globalAlpha = 1;
      x.fillStyle = T.hi; x.beginPath(); x.arc(X(st.x), Y(st.T), 6, 0, 7); x.fill(); x.strokeStyle = T.stage; x.lineWidth = 2; x.stroke();
      if (s.kind === 'two') {
        x.font = MFONT(600, 10); x.textAlign = 'left';
        let previousEnd = box[0];
        s.p.forEach((key, index) => {
          const label = `${D.ph[key].n} ${compositionText(s, s.w[index])}`, width = x.measureText(label).width;
          const px = X(s.w[index]), left = clamp(index ? px + 5 : px - width - 5, box[0] + 3, box[2] - width - 3);
          const baseline = box[3] - 17 - (left < previousEnd ? 14 : 0);
          x.fillStyle = tint(PCOL(D.ph[key].c), T.ink, 0.3);
          plotText(x, label, left, Math.abs(baseline - 4 - Y(st.T)) < 12 ? baseline - 24 : baseline);
          previousEnd = left + width + 4;
        });
      }
      // lever
      if (s.kind === 'two') {
        const yb = box[3] + 43, zoom = X(s.w[1]) - X(s.w[0]) < 50;
        const a = zoom ? box[0] + 34 : X(s.w[0]), b = zoom ? box[2] - 34 : X(s.w[1]);
        const f = lerp(a, b, s.f[1]);
        x.strokeStyle = T.ink; x.lineWidth = 3; x.beginPath(); x.moveTo(a, yb); x.lineTo(b, yb); x.stroke();
        x.fillStyle = T.hi; x.beginPath(); x.moveTo(f, yb + 2); x.lineTo(f - 7, yb + 13); x.lineTo(f + 7, yb + 13); x.closePath(); x.fill();
        let lastR = -1e9;
        s.p.forEach((k, i) => {
          const px = i ? b : a, hgt = 6 + 24 * s.f[i], wdt = 16 + 14 * s.f[i];
          x.strokeStyle = T.muted; x.lineWidth = 1; x.beginPath(); x.moveTo(px, yb); x.lineTo(px, yb + 6); x.stroke();
          x.fillStyle = PCOL(D.ph[k].c); x.globalAlpha = 0.85; x.fillRect(px - wdt / 2, yb + 6, wdt, hgt); x.globalAlpha = 1;
          x.font = MFONT(600, 10); x.fillStyle = T.ink; x.textAlign = 'left';
          const lab = `${D.ph[k].n} ${phasePct(shownF(s)[i])}`, lw = x.measureText(lab).width;
          // beside the weight if there is room, otherwise under it
          let lx = i ? px + wdt / 2 + 4 : px - wdt / 2 - 4 - lw, ly = yb + 18;
          if (lx < 2 || lx + lw > W - 2) { lx = clamp(px - lw / 2, 2, W - lw - 2); ly = yb + 6 + hgt + 12; }
          if (lx < lastR + 4 && i) lx = Math.min(lastR + 4, W - lw - 2);
          x.fillText(lab, lx, ly); lastR = lx + lw;
        });
        x.font = FONT(500, 10); x.fillStyle = T.muted; x.textAlign = 'left';
        x.fillText(zoom ? tx('Expanded', '放大槓桿') : tx('Lever', '槓桿'), box[0] - 48, yb + 3);
        if (zoom) {
          x.textAlign = 'center';
          x.fillText(s.w.map(value => compositionText(s, value)).join(' – ') + ' wt%', (a + b) / 2, yb + 31);
        }
      }
      // microstructure
      const mic = microOf(D, st.x, st.T, s);
      const title = mic?.core ? tx('Peritectic · halfway', '包晶反應一半（示意）') : tx('Microstructure (schematic)', '顯微組織（示意）');
      x.font = FONT(600, 11); x.fillStyle = T.muted; x.textAlign = 'center';
      x.fillText(title, mc.cx, mc.cy - mc.R - 10, 2 * mc.R + 24);
      if (mic) drawMicro(x, mc.cx, mc.cy, mc.R, mic, D);
      else if (s.kind === 'three' || s.kind === 'transition') {
        x.fillText(s.kind === 'three' ? tx('Three phases', '三相共存') : tx('Coexistence', '兩相共存'), mc.cx, mc.cy - 16);
        x.fillText(s.p.map(key => D.ph[key].n).join(' + '), mc.cx, mc.cy);
        x.fillText(tx('Try ±ΔT', '移到 ±ΔT 比較'), mc.cx, mc.cy + 19);
      }
      cfg.extra && cfg.extra(x, map, box, s);
      paint.s = s; paint.mic = mic;
    }
    const draw = canvas2d(cv, paint);
    function text() {
      reactionButtons();
      $(cfg.x + '-v').textContent = `${D.xstep < 0.1 ? st.x.toFixed(2) : f1(st.x)} wt% ${D.comp[1]}`;
      $(cfg.T + '-v').textContent = Ttxt();
      const s = locate(D, st.x, st.T, st.side); info.innerHTML = readText(D, st.x, st.T, s, microOf(D, st.x, st.T, s)) + (cfg.more ? cfg.more(D, st, s) : '');
    }
    function upd() { draw(); text(); }
    function fromSliders() {
      st.x = +xS.value; st.T = +TS.value; st.side = 0;
      if (pre) setSeg(pre, '');
      upd();
    }
    xS.addEventListener('input', fromSliders);
    TS.addEventListener('input', fromSliders);
    dragOn(cv, (px, py) => box && px >= box[0] && px <= box[2] && py >= box[1] && py <= box[3], (px, py) => {
      if (!map) return;
      xS.value = map.iX(px);
      TS.value = map.iY(py);
      fromSliders();
    });
    setD(D, true); text();
    onLang(() => { presets(); text(); });
    return { draw: () => draw(), setD: nd => { setD(nd); upd(); }, st, get D() { return D; } };
  }

  /* =====================================================================
     01 Phase rule: water, iron and a binary at 1 atm
     ===================================================================== */
  function secRule() {
    const cv = $('#pr-cv'), aS = $('#pr-a'), bS = $('#pr-b'), info = $('#pr-info'), pre = $('#pr-p');
    let mode = 'w', map = null, box = null;
    const TK = c => c + 273.15;
    const triple = [0.01, Math.log10(4.58)], normal = Math.log10(760);
    const reciprocal = temp => 1 / TK(triple[0]) - 1 / TK(temp);
    const W = {
      Tr: [-40, 140], Pr: [-1, 4],
      vap: temp => triple[1] + (normal - triple[1]) * (reciprocal(temp) / reciprocal(100)),
      sub: temp => triple[1] + 5900 * reciprocal(temp) / Math.LN10,
      melt: lp => triple[0] * (760 - 10 ** lp) / (760 - 4.58),
      tp: triple
    };
    const FE = { Pr: [-12, 4], Tr: [400, 2000], A: 7.15, B: 21000, lines: [[910, 'a', 'g'], [1394, 'g', 'd'], [1538, 'd', 'L']] };
    FE.lpv = t => FE.A - FE.B / TK(t);            // vapor boundary: log P at temperature t
    const st = { w: [50, Math.log10(158.49)], fe: [-2, 1200], bin: [30, 60] };
    const AX = {
      w: { a: W.Tr, b: W.Pr, la: () => tx('Temperature', '溫度'), lb: () => tx('Pressure (log)', '壓力（對數）'), va: v => `${v.toFixed(2)} °C`, vb: v => `${+(10 ** v).toFixed(2)} torr` },
      fe: { a: FE.Pr, b: FE.Tr, la: () => tx('Pressure (log)', '壓力（對數）'), lb: () => tx('Temperature', '溫度'), va: v => `≈ ${sci(10 ** v, 4)} atm`, vb: v => `${v.toFixed(1)} °C` },
      bin: { a: [0, 100], b: [0, 100], la: () => tx('Composition, % B', '成分，% B'), lb: () => tx('Temperature (relative)', '溫度（相對）'), va: v => `${v.toFixed(1)}% B`, vb: v => v.toFixed(1) }
    };
    const PRE = {
      w: [{ v: triple, l: ['Triple point', '三相點'] }, { v: [100, normal], l: ['Boiling at 760 torr', '760 torr 沸點'] }, { v: st.w, l: ['Liquid', '液相'] }, { v: [0, normal], l: ['Melting at 760 torr', '760 torr 熔點'] }],
      fe: [{ v: [FE.lpv(910), 910], l: ['α–γ–vapor', 'α–γ–氣'] }, { v: [FE.lpv(1538), 1538], l: ['δ–L–vapor', 'δ–L–氣'] }, { v: [0, 1200], l: ['γ at 1 atm', '1 atm 的 γ'] }, { v: [FE.lpv(1394), 1394], l: ['γ–δ–vapor', 'γ–δ–氣'] }, { v: [0, 1538], l: ['Melting at 1 atm', '1 atm 熔點'] }],
      bin: [{ v: [62, 40], l: ['Eutectic point', '共晶點'] }, { v: [0, 90], l: ['Pure A melts', '純 A 熔點'] }, { v: [30, 60], l: ['L + α', 'L + α'] }, { v: [100, 75], l: ['Pure B melts', '純 B 熔點'] }]
    };
    function phases(a, b) {
      const equal = (left, right) => Math.abs(left - right) < 1e-12;
      if (mode === 'w') {
        if (a === triple[0] && equal(b, triple[1])) return { p: ['s', 'L', 'V'], C: 1 };
        const ice = a < triple[0], boundary = ice ? W.sub(a) : W.vap(a);
        if (equal(b, boundary)) return { p: [ice ? 's' : 'L', 'V'], C: 1 };
        if (b < boundary) return { p: ['V'], C: 1 };
        if (b < triple[1]) return { p: ['s'], C: 1 };
        const melting = W.melt(b);
        return { p: equal(a, melting) ? ['s', 'L'] : [a < melting ? 's' : 'L'], C: 1 };
      }
      if (mode === 'fe') {
        const lv = FE.lpv(b);
        const vapor = equal(a, lv);
        if (!vapor && a < lv) return { p: ['V'], C: 1 };
        const transition = FE.lines.find(([temp]) => b === temp);
        const solidOrLiquid = FE.lines.find(([temp]) => b < temp)?.[1] || 'L';
        const condensed = transition ? transition.slice(1) : [solidOrLiquid];
        return { p: vapor ? [...condensed, 'V'] : condensed, C: 1 };
      }
      const state = locate(SCHEM, a, b);
      return { p: state.edge ? [...state.p, state.edge] : state.p, C: state.pure ? 1 : 2, edge: state.edge };
    }
    const NAME = k => ({ s: tx('ice', '冰'), L: tx('liquid', '液相'), V: tx('vapor', '氣相'), a: 'α', g: 'γ', d: 'δ', b: 'β' }[k]);
    const CK = k => ({ s: 'a', L: 'L', V: 'V', a: 'a', g: 'b', d: 'g', b: 'b' }[k]);
    function paint(x, Wd, H) {
      blank(x, Wd, H);
      box = [62, 30, Wd - 18, H - 40];
      if (mode === 'bin') { map = drawDiagram(x, SCHEM, box, { showF: true, point: st[mode], xl: tx('Composition, % B', '成分，% B'), yl: tx('Temperature', '溫度'), Ts: 20 }); }
      else {
        const ax = AX[mode];
        if (mode === 'w') map = frame2d(x, box, W.Tr, W.Pr, { xt: ticks(-40, 140, 20), yt: ticks(-1, 4, 1, v => '10' + SUPS(v)), xl: tx('Temperature of H₂O (°C)', 'H₂O 的溫度（°C）'), yl: tx('Pressure (torr)', '壓力（torr）'), ylOff: 44 });
        else map = frame2d(x, box, FE.Pr, FE.Tr, { xt: ticks(-12, 4, Wd < 340 ? 4 : 2, v => '10' + SUPS(v)), yt: ticks(400, 2000, 200), xl: tx('Pressure (atm)', '壓力（atm）'), yl: tx('Temperature (°C)', '溫度（°C）'), ylOff: 44 });
        const { X, Y } = map, N = 120;
        x.save(); x.beginPath(); x.rect(box[0], box[1], box[2] - box[0], box[3] - box[1]); x.clip();
        const fillPoly = (pts, k) => { x.beginPath(); pts.forEach((p, i) => (i ? x.lineTo(X(p[0]), Y(p[1])) : x.moveTo(X(p[0]), Y(p[1])))); x.closePath(); x.fillStyle = PCOL(k); x.globalAlpha = k === 'V' ? 0.1 : 0.16; x.fill(); x.globalAlpha = 1; };
        const line = pts => { x.beginPath(); pts.forEach((p, i) => (i ? x.lineTo(X(p[0]), Y(p[1])) : x.moveTo(X(p[0]), Y(p[1])))); x.stroke(); };
        if (mode === 'w') {
          const tp = W.tp, sub = [], vap = [], mel = [];
          for (let i = 0; i <= N; i++) { const t = -40 + (tp[0] + 40) * i / N; sub.push([t, W.sub(t)]); }
          for (let i = 0; i <= N; i++) { const t = tp[0] + (140 - tp[0]) * i / N; vap.push([t, W.vap(t)]); }
          for (let i = 0; i <= 20; i++) { const lp = tp[1] + (4 - tp[1]) * i / 20; mel.push([W.melt(lp), lp]); }
          fillPoly([[-40, 4], ...mel.slice().reverse(), ...sub.slice().reverse()], 'a');
          fillPoly([...mel, [140, 4], ...vap.slice().reverse()], 'L');
          fillPoly([[-40, -1], ...sub, ...vap, [140, -1]], 'V');
          x.strokeStyle = T.ink; x.lineWidth = 1.7; line(sub); line(vap); line(mel);
          x.setLineDash([4, 4]); x.strokeStyle = T.muted; x.lineWidth = 1; line([[-40, normal], [140, normal]]); x.setLineDash([]);
          x.font = FONT(600, 11); x.textAlign = 'center';
          [[-20, 3.5, 'a', tx('Solid (ice)', Wd < 350 ? '冰' : '固相（冰）')], [55, 3.3, 'L', tx('Liquid', '液相')], [80, 0, 'V', tx('Vapor', '氣相')]].forEach(([a, b, k, s]) => { x.fillStyle = tint(PCOL(k), T.ink, 0.35); x.fillText(s, X(a), Y(b), k === 'a' ? X(0) - X(-40) - 5 : 80); });
          x.font = FONT(500, 10); x.fillStyle = T.muted; x.textAlign = 'left'; x.fillText('760 torr', X(-38), Y(Math.log10(760)) - 4);
          x.fillText(tx('triple point 0.01 °C, 4.58 torr', '三相點 0.01 °C、4.58 torr'), X(tp[0]) + 8, Y(tp[1]) + 14);
        } else {
          const vp = []; for (let i = 0; i <= N; i++) { const t = 400 + 1600 * i / N; vp.push([FE.lpv(t), t]); }
          const bands = [[400, 910, 'a'], [910, 1394, 'b'], [1394, 1538, 'g'], [1538, 2000, 'L']];
          bands.forEach(([t0, t1, k]) => { const seg = vp.filter(p => p[1] >= t0 && p[1] <= t1); fillPoly([[FE.lpv(t0), t0], ...seg, [FE.lpv(t1), t1], [4, t1], [4, t0]], k); });
          fillPoly([[-12, 400], ...vp, [-12, 2000]], 'V');
          x.strokeStyle = T.ink; x.lineWidth = 1.7; line(vp);
          FE.lines.forEach(([t]) => line([[FE.lpv(t), t], [4, t]]));
          x.setLineDash([4, 4]); x.strokeStyle = T.muted; x.lineWidth = 1; line([[0, 400], [0, 2000]]); x.setLineDash([]);
          x.font = FONT(600, 11); x.textAlign = 'center';
          [[1, 650, 'a', 'α (BCC)'], [1, 1150, 'b', 'γ (FCC)'], [1, 1466, 'g', 'δ (BCC)'], [1, 1770, 'L', tx('Liquid', '液相')], [-9, 1700, 'V', tx('Vapor', '氣相')]].forEach(([a, b, k, s]) => { x.fillStyle = tint(PCOL(k), T.ink, 0.35); plotText(x, s, k === 'V' ? X(a) : X(0) + 25, Y(b) + 4); });
          x.font = MFONT(500, 10); x.fillStyle = T.muted; x.textAlign = 'right'; FE.lines.forEach(([t]) => plotText(x, `${t} °C`, X(4) - 4, Y(t) + (t === 1394 ? 13 : -4)));
          x.font = FONT(500, 10); x.textAlign = 'left'; x.fillText('1 atm', X(0) + 4, Y(430));
        }
        x.restore();
      }
      const [a, b] = st[mode], P = phases(a, b), { X, Y } = map;
      x.fillStyle = T.hi; x.beginPath(); x.arc(X(a), Y(b), 7, 0, 7); x.fill(); x.strokeStyle = T.stage; x.lineWidth = 2; x.stroke();
      const F = P.C - P.p.length + (mode === 'bin' ? 1 : 2);
      x.font = FONT(700, 12); x.fillStyle = T.hi; x.textAlign = 'center';
      x.fillText(`P = ${P.p.length}, F = ${F}`, (box[0] + box[2]) / 2, 17);
    }
    const draw = canvas2d(cv, paint);
    function sync() {
      const ax = AX[mode], [a, b] = st[mode];
      const steps = { w: [0.01, 'any'], fe: ['any', 0.1], bin: [0.1, 0.1] }[mode];
      Object.assign(aS, { min: ax.a[0], max: ax.a[1], step: steps[0], value: a });
      Object.assign(bS, { min: ax.b[0], max: ax.b[1], step: steps[1], value: b });
      aS.setAttribute('aria-valuetext', ax.va(a)); bS.setAttribute('aria-valuetext', ax.vb(b));
    }
    function text() {
      const ax = AX[mode], [a, b] = st[mode], P = phases(a, b), C = P.C, n = P.p.length, cond = mode === 'bin';
      $('#pr-a-l').textContent = ax.la(); $('#pr-b-l').textContent = ax.lb(); $('#pr-a-v').textContent = ax.va(a); $('#pr-b-v').textContent = ax.vb(b);
      aS.setAttribute('aria-label', ax.la()); bS.setAttribute('aria-label', ax.lb());
      const F = C - n + (cond ? 1 : 2), names = P.p.map(k => (mode === 'bin' ? nm(SCHEM, k) : NAME(k))).join(' + ');
      const rule = tex(cond ? `F = C - P + 1 = ${C} - ${n} + 1 = \\mathbf{${F}}` : `F = C - P + 2 = ${C} - ${n} + 2 = \\mathbf{${F}}`, true);
      const say = P.edge ? tx(`At the boundary, the fraction of ${NAME(P.edge)} tends to zero.`, `在相界上，${NAME(P.edge)} 的比例趨近於零。`)
        : cond && C === 1 ? (n === 2
        ? tx('At fixed pressure, solid and liquid coexist only at the melting temperature.', '定壓下，純物質只有在熔點才能固液共存。')
        : tx('At fixed pressure and pure composition, only temperature can vary.', '純物質的成分固定，定壓下只有溫度可以改變。'))
        : cond && n === 3 ? tx('Temperature and phase compositions are fixed. The phase fractions can vary.', '溫度和各相成分固定，各相所占的比例可以改變。')
        : cond && n === 2 ? tx('Temperature sets both phase compositions. Overall composition sets their fractions.', '溫度決定兩相的成分。溫度固定時，整體成分決定兩相的比例。')
        : F === 2 ? tx('You can change both variables a little and still have the same phases.', '兩個變數都可以稍微改變，相不會變。')
        : F === 1 ? tx('Change one variable and the other must follow the boundary, or a phase disappears.', '改一個變數，另一個就得跟著邊界走，否則會少掉一相。')
        : tx('An invariant point: any change at all loses a phase.', '不變點：任何改變都會少掉一相。');
      const note = mode === 'fe' ? `<p>${tx('Schematic only. The vapor pressure is approximate and transition temperatures are held constant with pressure. Triple-point pressures are model estimates.', '鐵的蒸氣壓曲線為近似值，圖中忽略壓力對相變溫度的影響。三相點壓力是模型估計值。')}</p>` : '';
      info.innerHTML = `<h4>${names || '—'}</h4><p>C = ${C}, P = ${n}${cond ? tx(', pressure fixed at 1 atm', '，壓力固定在 1 atm') : ''}</p><div class="eq calc">${rule}</div><p>${say}</p>${note}`;
    }
    function presets() { pre.innerHTML = PRE[mode].map((p, i) => `<button type="button" data-v="${i}">${tx(p.l[0], p.l[1])}</button>`).join(''); }
    seg(pre, v => { st[mode] = PRE[mode][+v].v.slice(); sync(); draw(); text(); });
    seg($('#pr-m'), v => { mode = v; presets(); sync(); draw(); requestAnimationFrame(text); });
    function changePoint(first, second) {
      st[mode] = [first, second];
      sync(); setSeg(pre, ''); draw(); text();
    }
    const rounded = (value, axis) => {
      if (mode === 'w') return axis === 0 ? +value.toFixed(2) : Math.log10(+(10 ** value).toFixed(2));
      if (mode === 'fe' && axis === 0) return Math.log10(+(10 ** value).toPrecision(5));
      return +value.toFixed(1);
    };
    const fromSl = event => {
      const [first, second] = st[mode];
      if (event.target === aS) changePoint(rounded(+aS.value, 0), second);
      else changePoint(first, rounded(+bS.value, 1));
    };
    aS.addEventListener('input', fromSl); bS.addEventListener('input', fromSl);
    dragOn(cv, (px, py) => box && px >= box[0] && px <= box[2] && py >= box[1] && py <= box[3], (px, py) => {
      const ax = AX[mode];
      changePoint(rounded(clamp(map.iX(px), ...ax.a), 0), rounded(clamp(map.iY(py), ...ax.b), 1));
    });
    presets(); sync(); text(); onLang(() => { presets(); sync(); text(); });
    return () => { draw(); text(); };
  }
  const SUPS = n => String(n).replace(/[-\d]/g, c => SUP[c]);

  /* =====================================================================
     02 Cooling curves: crucible (3D) and curves → diagram (2D)
     ===================================================================== */
  const COOL = (() => {
    const { liq, sol } = CUNI, Lh = 320, Tenv = 700, out = {};
    const inv = (f, x0) => { let a = 1084, b = 1455; for (let i = 0; i < 60; i++) { const m = (a + b) / 2; if (f(m) < x0) a = m; else b = m; } return (a + b) / 2; };
    [0, 20, 50, 80, 100].forEach(x0 => {
      const pure = x0 === 0 || x0 === 100, Tm = x0 === 0 ? 1084 : 1455;
      const TL = pure ? Tm : inv(liq, x0), TS = pure ? Tm : inv(sol, x0);
      const fs = t => (t >= TL ? 0 : t <= TS ? 1 : (x0 - liq(t)) / (sol(t) - liq(t)));
      const Hof = t => t + Lh * (1 - fs(t));
      const state = H => {
        if (pure) { if (H >= Tm + Lh) return [H - Lh, 0]; if (H <= Tm) return [H, 1]; return [Tm, 1 - (H - Tm) / Lh]; }
        let a = 900, b = 1800; for (let i = 0; i < 40; i++) { const m = (a + b) / 2; if (Hof(m) < H) a = m; else b = m; } const t = (a + b) / 2; return [t, fs(t)];
      };
      let H = Hof(Math.max(1380, (pure ? Tm : TL) + 60)), t = 0; const pts = [];
      for (let k = 0; k < 40000; k++) { const [Tt, f] = state(H); pts.push([t, Tt, f]); if (Tt < (pure ? Tm : TS) - 70 || Tt < 1000) break; const dt = 0.0015; H -= 1.0 * (Tt - Tenv) * dt; t += dt; }
      out[x0] = { pts, TL, TS, x0, tEnd: pts[pts.length - 1][0] };
    });
    out.tMax = Math.max(...[0, 20, 50, 80, 100].map(k => out[k].tEnd));
    out.at = (x0, u) => { const c = out[x0], tt = u * c.tEnd, P = c.pts; let lo = 0, hi = P.length - 1; while (hi - lo > 1) { const m = (lo + hi) >> 1; if (P[m][0] < tt) lo = m; else hi = m; } return P[lo]; };
    return out;
  })();
  function secCool() {
    let x0 = 50, st = null;
    const info = $('#cc-info');
    function paint(x, W, H) {
      blank(x, W, H);
      const mid = Math.round(W * 0.55), b1 = [44, 14, mid - 10, H - 38], b2 = [mid + 40, 14, W - 12, H - 38], Tr = [1000, 1560];
      const m1 = frame2d(x, b1, [0, COOL.tMax], Tr, { xt: [], yt: ticks(1000, 1550, 100), xl: tx('Time →', '時間 →'), yl: tx('Temperature (°C)', '溫度（°C）'), ylOff: 34 });
      const m2 = drawDiagram(x, CUNI, b2, { Tr, xs: 20, Ts: 100, yl: '', noEnds: true, noLabels: true, xl: tx('wt% Ni', 'wt% Ni') });
      const u = st ? st.u : 0.5, now = COOL.at(x0, u);
      [0, 20, 50, 80, 100].forEach(k => {
        const c = COOL[k], sel = k === x0;
        x.strokeStyle = sel ? T.ink : T.muted; x.globalAlpha = sel ? 1 : 0.4; x.lineWidth = sel ? 2.2 : 1;
        x.beginPath(); c.pts.forEach((p, i) => { if (sel && p[0] > now[0]) return; const px = m1.X(p[0]), py = m1.Y(p[1]); i ? x.lineTo(px, py) : x.moveTo(px, py); }); x.stroke();
        if (sel) { x.globalAlpha = 0.25; x.beginPath(); c.pts.forEach((p, i) => { if (p[0] < now[0]) return; const px = m1.X(p[0]), py = m1.Y(p[1]); x.lineTo(px, py); }); x.stroke(); }
        x.globalAlpha = 1;
        [c.TL, c.TS].forEach((Tb, j) => { x.fillStyle = sel ? (j ? COL.corner : COL.body) : T.muted; x.beginPath(); x.arc(m2.X(k), m2.Y(Tb), sel ? 5 : 3.2, 0, 7); x.fill(); });
      });
      const c = COOL[x0];
      // bends on the selected curve (first solid, last liquid) and the guides across to the diagram
      const tA = (c.pts.find(q => q[2] > 1e-4) || c.pts[0])[0], tB = (c.pts.find(q => q[2] >= 0.999) || c.pts[c.pts.length - 1])[0];
      [[tA, c.TL, COL.body], [tB, c.TS, COL.corner]].forEach(([tb, Tb, col]) => {
        const px = m1.X(tb);
        x.setLineDash([3, 4]); x.strokeStyle = col; x.lineWidth = 1; x.beginPath(); x.moveTo(px, m1.Y(Tb)); x.lineTo(m2.X(x0), m2.Y(Tb)); x.stroke(); x.setLineDash([]);
        x.fillStyle = col; x.beginPath(); x.arc(px, m1.Y(Tb), 4, 0, 7); x.fill();
      });
      x.fillStyle = T.hi; x.beginPath(); x.arc(m1.X(now[0]), m1.Y(now[1]), 6, 0, 7); x.fill();
      x.setLineDash([2, 3]); x.strokeStyle = T.hi; x.beginPath(); x.moveTo(m2.X(x0), m2.Y(1560)); x.lineTo(m2.X(x0), m2.Y(1000)); x.stroke(); x.setLineDash([]);
      x.beginPath(); x.arc(m2.X(x0), m2.Y(now[1]), 5, 0, 7); x.fill();
      x.font = FONT(500, 10); x.fillStyle = T.muted; x.textAlign = 'left';
      plotText(x, tx('liquidus', '液相線'), b2[0] + 4, m2.Y(1420));
      x.textAlign = 'right'; plotText(x, tx('solidus', '固相線'), b2[2] - 4, m2.Y(1150));
    }
    const draw = canvas2d($('#cc-cv'), paint);
    function text() {
      const c = COOL[x0], [t, Tt, fs] = COOL.at(x0, st ? st.u : 0.5), pure = c.TL === c.TS;
      const stage = fs <= 0 ? tx('Cooling liquid: the curve falls smoothly.', '液體冷卻中：曲線平順下降。') : fs >= 0.999 ? tx('All solid: the curve falls steeply again.', '已全部凝固：曲線又變陡。')
        : pure ? tx('Thermal arrest: the latent heat released by freezing exactly replaces the heat lost, so the temperature stays put.', '熱停滯：凝固放出的潛熱剛好補上散失的熱，溫度停住不動。')
        : tx('Freezing between liquidus and solidus: latent heat slows the fall, so the curve is flatter but still drops.', '在液相線與固相線之間凝固：潛熱讓降溫變慢，曲線比較平但仍在下降。');
      const lims = pure ? tx(`Melting point ${Math.round(c.TL)} °C: one flat arrest.`, `熔點 ${Math.round(c.TL)} °C：一段平的停滯。`) : tx(`Liquidus ${Math.round(c.TL)} °C, solidus ${Math.round(c.TS)} °C: two bends, no flat part.`, `液相線 ${Math.round(c.TL)} °C、固相線 ${Math.round(c.TS)} °C：兩個轉折點，沒有平台。`);
      info.innerHTML = `<h4>${x0 === 0 ? tx('Pure Cu', '純 Cu') : x0 === 100 ? tx('Pure Ni', '純 Ni') : `Cu–${x0} wt% Ni`}</h4><p>${lims}</p><table><tbody><tr><th>${tx('Temperature', '溫度')}</th><td class="num">${Math.round(Tt)} °C</td></tr><tr><th>${tx('Solid fraction', '固體比例')}</th><td class="num">${pct(fs)}</td></tr></tbody></table><p>${stage}</p>`;
    }
    let upd3d = () => {};
    if (GL) {
      const v = new Viewer($('#v-cool'), { view: [0.35, -1, 0.5], label: () => tx('A crucible cut open, with the solid growing in from the walls as the melt cools', '剖開的坩堝，熔液冷卻時固體從壁面往內長') });
      let g, dyn;
      const Ri = 1.0, Hf = 1.5;
      const shell = fs => { if (fs <= 0) return 0; if (fs >= 1) return Ri; let a = 0, b = Ri; for (let i = 0; i < 40; i++) { const s = (a + b) / 2, f = 1 - (Ri - s) ** 2 * (Hf - s) / (Ri * Ri * Hf); if (f < fs) a = s; else b = s; } return (a + b) / 2; };
      v.rebuild = () => {
        v.clear(); g = new THREE.Group(); g.rotation.x = Math.PI / 2; v.root.add(g);
        revolve(g, [[0, -0.18], [1.2, -0.18], [1.2, 1.78], [1.0, 1.78], [1.0, 0], [0, 0]], mMetal(METAL));
        const tc = new THREE.Mesh(GEO.cyl, mMetal('#B0B8C2')); tc.scale.set(0.035, 1.6, 0.035); tc.position.set(0, 1.55, 0); g.add(tc);
        const tip = new THREE.Mesh(GEO.sphere, mStd(T.hi)); tip.scale.setScalar(0.06); tip.position.set(0, 0.75, 0); g.add(tip);
        dyn = new THREE.Group(); g.add(dyn); upd3d();
      };
      upd3d = () => {
        if (!dyn) return; clearGroup(dyn);
        const [, Tt, fs] = COOL.at(x0, st ? st.u : 0.5), s = shell(fs), rc = Ri - s;
        if (s > 0.004) revolve(dyn, rc > 0.004 ? [[0, 0], [Ri, 0], [Ri, Hf], [rc, Hf], [rc, s], [0, s]] : [[0, 0], [Ri, 0], [Ri, Hf], [0, Hf]], mStd(COL.corner, { rough: 0.55 }));
        if (rc > 0.004 && s < Hf - 0.004) { const hot = clamp((Tt - 1000) / 560, 0, 1); revolve(dyn, [[0, s], [rc, s], [rc, Hf], [0, Hf]], mStd(COL.body, { emissive: new THREE.Color(COL.body).multiplyScalar(0.15 + 0.35 * hot) })); }
        v.dirty = true;
      };
      st = timeline(v, { play: '#cc-play', u: '#cc-u' }, () => 9, () => { upd3d(); draw(); text(); });
      v.lazy(() => { v.rebuild(); v.frame(V3(0, 0, 0.75), 1.9); });
    } else st = { u: 0.5 };
    seg($('#cc-x'), v => { x0 = +v; upd3d(); draw(); text(); });
    text(); onLang(text);
    return () => draw();
  }

  /* ---------- 2-1 DSC ---------- */
  function secDSC() {
    const S = $('#dsc-T'), info = $('#dsc-info');
    const G = (t, m, s) => Math.exp(-(((t - m) / s) ** 2) / 2);
    const sig = t => -0.08 * smooth(73, 82, t) + 0.55 * G(t, 136.8, 5.5) - 0.85 * (t < 254 ? G(t, 254, 6.5) : G(t, 254, 3.2)) - 0.03;
    function paint(x, W, H) {
      blank(x, W, H);
      const wide = W >= 560, Tn = +S.value;
      const cell = wide ? [14, 14, Math.round(W * 0.36), H - 14] : [14, 10, W - 14, Math.round(H * 0.42)];
      const box = wide ? [cell[2] + 56, 20, W - 16, H - 40] : [56, cell[3] + 26, W - 16, H - 38];
      // cell: furnace, two holders, pans, thermocouples
      const cw = cell[2] - cell[0], ch = cell[3] - cell[1], ox = cell[0], oy = cell[1];
      x.strokeStyle = T.line; x.lineWidth = 1.2; x.fillStyle = tint(METAL, T.stage, 0.65); x.fillRect(ox + cw * 0.08, oy + ch * 0.12, cw * 0.84, ch * 0.7); x.strokeRect(ox + cw * 0.08, oy + ch * 0.12, cw * 0.84, ch * 0.7);
      const heat = clamp((Tn - 40) / 250, 0, 1);
      x.fillStyle = tint(T.stage, T.hi, 0.12 + 0.35 * heat); x.fillRect(ox + cw * 0.12, oy + ch * 0.16, cw * 0.76, ch * 0.62);
      const state = Tn < 77.7 ? 0 : Tn < 132 ? 1 : Tn < 248 ? 2 : 3;
      const sampleC = state === 3 ? COL.body : state === 2 ? tint(COL.body, COL.plane, 0.6) : tint(COL.body, T.stage, 0.45);
      [[0.3, COL.corner, tx('Reference', '參考'), false], [0.7, sampleC, tx('Sample', '試樣'), true]].forEach(([fx, c, s, samp]) => {
        const cx = ox + cw * fx, py = oy + ch * 0.5;
        x.fillStyle = METAL; x.fillRect(cx - cw * 0.04, py + 6, cw * 0.08, ch * 0.32);
        x.fillStyle = samp ? tint(METAL, '#ffffff', 0.3) : tint(COL.corner, T.stage, 0.25); x.fillRect(cx - cw * 0.14, py, cw * 0.28, 8);
        if (samp) { x.fillStyle = c; x.beginPath(); x.ellipse(cx, py - 4, cw * 0.09, 6, 0, 0, 7); x.fill(); }
        x.font = FONT(600, 10.5); x.fillStyle = T.ink; x.textAlign = 'center'; x.fillText(s, cx, py - 18);
      });
      const dq = sig(Tn);
      if (Math.abs(dq) > 0.06) { const cx = ox + cw * 0.7, py = oy + ch * 0.5 - 26; dq < 0 ? arrow2d(x, cx, py - 26, cx, py, T.hi, 2) : arrow2d(x, cx, py, cx, py - 26, T.hi, 2); }
      x.font = FONT(500, 10); x.fillStyle = T.muted; x.textAlign = 'center'; x.fillText(tx(`furnace ${Tn} °C`, `爐溫 ${Tn} °C`), ox + cw / 2, oy + ch * 0.92);
      // trace
      const m = frame2d(x, box, [40, 290], [-1, 0.75], { xt: ticks(50, 290, 50), yt: [[-0.6, '−0.6'], [0, '0'], [0.6, '0.6']], xl: tx('Temperature (°C)', '溫度（°C）'), yl: tx('Heat flow (mW/mg)', '熱流（mW/mg）'), ylOff: 40 });
      x.strokeStyle = T.muted; x.globalAlpha = 0.4; x.lineWidth = 1; x.beginPath(); for (let t = 40; t <= 290; t += 1) { const px = m.X(t), py = m.Y(sig(t)); t > 40 ? x.lineTo(px, py) : x.moveTo(px, py); } x.stroke(); x.globalAlpha = 1;
      x.strokeStyle = COL.body; x.lineWidth = 2.2; x.beginPath(); for (let t = 40; t <= Tn; t += 0.5) { const px = m.X(t), py = m.Y(sig(t)); t > 40 ? x.lineTo(px, py) : x.moveTo(px, py); } x.stroke();
      x.fillStyle = T.hi; x.beginPath(); x.arc(m.X(Tn), m.Y(sig(Tn)), 5.5, 0, 7); x.fill();
      x.font = FONT(500, 10); x.fillStyle = T.muted; x.textAlign = 'center';
      x.textAlign = 'left'; plotText(x, tx('glass transition 77.7 °C', '玻璃轉換 77.7 °C'), box[0] + 4, m.Y(0.18));
      x.textAlign = 'center'; plotText(x, tx('exotherm ↑ crystallization', '放熱 ↑ 結晶'), m.X(137), m.Y(0.64));
      x.textAlign = 'right'; plotText(x, tx('endotherm ↓ melting', '吸熱 ↓ 熔化'), m.X(238), m.Y(-0.78));
    }
    const draw = canvas2d($('#dsc-cv'), paint);
    function text() {
      const Tn = +S.value; $('#dsc-T-v').textContent = `${Tn} °C`;
      const s = Tn < 70 ? tx('Glassy polymer heating at a constant rate. Sample and reference rise together; the small offset is the sample\'s heat capacity: a flat baseline.', '玻璃態高分子以等速升溫。試樣和參考盤一起升溫；小小的偏移來自試樣的熱容：平的基線。')
        : Tn < 90 ? tx('Glass transition: the chains start to move, the heat capacity jumps, and the baseline steps down. No latent heat, so no peak.', '玻璃轉換：分子鏈開始能動，熱容跳升，基線往下一階。沒有潛熱，所以沒有峰。')
        : Tn < 125 ? tx('Rubbery and amorphous: baseline again, lower than before.', '橡膠態、非晶：又是基線，比之前低一點。')
        : Tn < 150 ? tx('Cold crystallization: chains pack into crystals and release heat. The sample runs hotter than the reference, T<sub>S</sub> > T<sub>r</sub>: an exotherm, upward.', '冷結晶：分子鏈排進晶體、放出熱。試樣比參考盤熱，T<sub>S</sub> > T<sub>r</sub>：放熱峰，朝上。')
        : Tn < 240 ? tx('Semicrystalline solid: baseline.', '半結晶固體：基線。')
        : Tn < 262 ? tx('Melting: the crystals absorb latent heat. The sample lags behind, T<sub>S</sub> < T<sub>r</sub>: an endotherm, downward. The area under it is the heat of fusion (38.8 J/g on the slide).', '熔化：晶體吸收潛熱。試樣落後參考盤，T<sub>S</sub> < T<sub>r</sub>：吸熱峰，朝下。峰的面積就是熔化熱（投影片上是 38.8 J/g）。')
        : tx('Melt: baseline again.', '熔融態：又是基線。');
      info.innerHTML = `<p>${s}</p><p>${tx('Heat flow: ', '熱流：')}\\(\\dot Q = C_r\\,(T_S - T_r)/\\Delta t\\)</p>`; renderTeX(info);
    }
    S.addEventListener('input', () => { draw(); text(); });
    text(); onLang(text);
    return () => draw();
  }

  /* =====================================================================
     03 Cu–Ni reader and the Hume-Rothery grid
     ===================================================================== */
  function secCuNi() { const r = reader({ cv: '#cn-cv', x: '#cn-x', T: '#cn-T', info: '#cn-info', pre: '#cn-p', D: CUNI }); return r.draw; }
  function secHR() {
    const E = [['Ag', 'FCC', 0.144], ['Pd', 'FCC', 0.137], ['Cu', 'FCC', 0.128], ['Au', 'FCC', 0.144], ['Ni', 'FCC', 0.125], ['Al', 'FCC', 0.143], ['Pb', 'FCC', 0.175], ['Rh', 'FCC', 0.134], ['Pt', 'FCC', 0.138], ['Na', 'BCC', 0.185], ['W', 'BCC', 0.137], ['Ta', 'BCC', 0.143], ['K', 'BCC', 0.231], ['Mo', 'BCC', 0.136]];
    const BOOK = ['Ag-Pd', 'Ag-Au', 'Ag-Rh', 'Pd-Pt', 'Pd-Rh', 'Pd-Au', 'Au-Pt', 'Ta-Mo', 'Ta-W'];
    const n = E.length, info = $('#hr-info'); let sel = [2, 4], map = null;
    const test = (i, j) => { const [, s1, r1] = E[i], [, s2, r2] = E[j], d = Math.abs(r1 - r2) / Math.min(r1, r2); return { same: s1 === s2, d, ok: s1 === s2 && d <= 0.15 }; };
    function paint(x, W, H) {
      blank(x, W, H);
      const L = 30, Tp = 28, s = Math.floor(Math.min((W - L - 10) / n, (H - Tp - 10) / n));
      map = { L, Tp, s };
      x.font = MFONT(600, Math.min(11, s * 0.42)); x.textAlign = 'center';
      E.forEach((e, i) => { x.fillStyle = T.ink; x.fillText(e[0], L + i * s + s / 2, Tp - 14); x.fillStyle = T.muted; x.font = MFONT(400, Math.min(8.5, s * 0.32)); x.fillText(e[1], L + i * s + s / 2, Tp - 4); x.font = MFONT(600, Math.min(11, s * 0.42)); x.textAlign = 'right'; x.fillStyle = T.ink; x.fillText(e[0], L - 5, Tp + i * s + s / 2 + 4); x.textAlign = 'center'; });
      for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
        const px = L + j * s, py = Tp + i * s;
        if (i === j) { x.fillStyle = T.grid; x.fillRect(px + 1, py + 1, s - 2, s - 2); continue; }
        const t = test(i, j); x.fillStyle = t.ok ? COL.corner : t.same ? COL.body : T.muted; x.globalAlpha = t.ok ? 0.75 : t.same ? 0.45 : 0.22; x.fillRect(px + 1, py + 1, s - 2, s - 2); x.globalAlpha = 1;
        const key = [E[i][0], E[j][0]];
        if (BOOK.includes(key.join('-')) || BOOK.includes(key.reverse().join('-'))) { x.fillStyle = T.stage; x.beginPath(); x.arc(px + s / 2, py + s / 2, Math.max(2, s * 0.12), 0, 7); x.fill(); }
      }
      const [a, b] = sel; [[a, b], [b, a]].forEach(([i, j]) => { x.strokeStyle = T.hi; x.lineWidth = 2.5; x.strokeRect(L + j * s + 1, Tp + i * s + 1, s - 2, s - 2); });
    }
    const draw = canvas2d($('#hr-cv'), paint);
    function text() {
      const [i, j] = sel, t = test(i, j), [e1, s1, r1] = E[i], [e2, s2, r2] = E[j];
      const inBook = BOOK.includes(`${e1}-${e2}`) || BOOK.includes(`${e2}-${e1}`);
      const verdict = t.ok ? tx('Passes both rules: complete solid solubility is possible. Rules 3 and 4 (similar electronegativity, the same valency) still have to be checked.', '兩條都通過：有可能完全固溶。第 3、4 條（電負度相近、價數相同）還要另外檢查。')
        : !t.same ? tx('Different crystal structures: one cannot dissolve the other at every composition, because the solid solution would have to change lattice somewhere along the way.', '晶體結構不同：不可能在所有成分都互溶，因為固溶體走到某個成分就得換晶格。')
        : tx('Same structure, but the radii differ by more than 15%: the lattice strain limits the solubility.', '結構相同，但半徑相差超過 15%：晶格應變限制了溶解度。');
      info.innerHTML = `<h4>${e1}–${e2}</h4><table><tbody><tr><th>${tx('Structures', '晶體結構')}</th><td>${s1} / ${s2}</td></tr><tr><th>${tx('Atomic radii', '原子半徑')}</th><td class="num">${r1.toFixed(3)} / ${r2.toFixed(3)} nm</td></tr></tbody></table><p>${tx('Radius difference, over the smaller radius:', '半徑差（除以較小的半徑）：')}</p><div class="eq calc">${tex(`\\frac{\\Delta r}{r_\\text{small}} = \\dfrac{${Math.max(r1, r2).toFixed(3)} - ${Math.min(r1, r2).toFixed(3)}}{${Math.min(r1, r2).toFixed(3)}} = ${(100 * t.d).toFixed(1)}\\% ${t.d <= 0.15 ? '\\le' : '>'} 15\\%`, true)}</div><p>${verdict}</p><p>${inBook ? tx('This pair is in the exercise answer list (white dot).', '這一對在習題解答的清單裡（白點）。') : t.ok ? tx('Not in the exercise answer list, though it passes the same two tests.', '雖然通過同樣兩項檢查，但不在習題解答的清單裡。') : ''}</p>`;
    }
    $('#hr-cv').addEventListener('click', e => {
      if (!map) return; const r = e.currentTarget.getBoundingClientRect(), j = Math.floor((e.clientX - r.left - map.L) / map.s), i = Math.floor((e.clientY - r.top - map.Tp) / map.s);
      if (i < 0 || j < 0 || i >= n || j >= n || i === j) return; sel = [i, j]; draw(); text();
    });
    $('#hr-cv').style.cursor = 'pointer';
    text(); onLang(text);
    return () => draw();
  }

  /* =====================================================================
     04 Coring: Scheil-type solidification of 70 Ni–30 Cu, liquation on reheating
     ===================================================================== */
  const CORE = (() => {
    const { liq, sol } = CUNI, x0 = 70;
    const inv = (f, v) => { let a = 1084, b = 1455; for (let i = 0; i < 60; i++) { const m = (a + b) / 2; if (f(m) < v) a = m; else b = m; } return (a + b) / 2; };
    const TL = inv(liq, x0), TS = inv(sol, x0);
    const Ts = [], fs = [], xs = [], xb = [], xl = [];
    let f = 0, T = TL, prev = liq(TL);
    while (T > 1084.6 && f < 0.9995) {
      // Scheil balance with a little back-diffusion in the solid (factor 0.85 instead of 1)
      T -= 0.25; const xL = liq(T), xS = sol(T), df = (1 - 0.85 * f) * (xL - prev) / (xL - xS); prev = xL;
      if (df > 0) f += df;
      const fc = Math.min(f, 1);
      Ts.push(T); fs.push(fc); xs.push(xS); xb.push((x0 - (1 - fc) * xL) / fc); xl.push(xL);
    }
    const TsolX = v => inv(sol, v), TliqX = v => inv(liq, v); // local solidus and liquidus of composition v
    const prof = q => { let lo = 0, hi = fs.length - 1; if (q <= fs[0]) return xs[0]; if (q >= fs[hi]) return xs[hi]; while (hi - lo > 1) { const m = (lo + hi) >> 1; if (fs[m] < q) lo = m; else hi = m; } return xs[lo]; };
    const atT = t => { let k = Ts.findIndex(v => v <= t); if (k < 0) k = Ts.length - 1; return k; };
    return { x0, TL, TS, Ts, fs, xs, xb, xl, prof, atT, TsolX, TliqX, Tend: Ts[Ts.length - 1] };
  })();
  // Grain seeds inside the unit circle for the coring pictures
  const CSEED = (() => { const r = rng(4242), s = []; let n = 0; while (s.length < 9 && n++ < 5000) { const a = r() * 2 * Math.PI, d = 0.95 * Math.sqrt(r()), p = [d * Math.cos(a), d * Math.sin(a)]; if (s.every(q => Math.hypot(q[0] - p[0], q[1] - p[1]) > 0.5)) s.push(p); } return s; })();
  // Paint grains pixel by pixel. pix(rho, s) → [r,g,b] for a pixel at relative distance rho (0 centre, 1 boundary);
  // s is how many pixels one unit of rho spans there, for drawing lines one pixel wide
  function paintGrains(x, cx, cy, R, pix) {
    const n = Math.max(40, Math.round(2 * R)), img = x.createImageData(n, n), d = img.data;
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const u = (i + 0.5) / n * 2 - 1, v = (j + 0.5) / n * 2 - 1, k = 4 * (j * n + i);
      if (u * u + v * v > 1) { d[k + 3] = 0; continue; }
      let d1 = 9, d2 = 9; for (const s of CSEED) { const q = Math.hypot(u - s[0], v - s[1]); if (q < d1) { d2 = d1; d1 = q; } else if (q < d2) d2 = q; }
      const rho = 2 * d1 / (d1 + d2), boundary = (d2 - d1) * n / 2 < 1.1;
      const c = boundary && !pix.liquid ? null : pix(rho, n * (d1 + d2) / 4, u, v, boundary);
      const col = c || pix.edge; d[k] = col[0]; d[k + 1] = col[1]; d[k + 2] = col[2]; d[k + 3] = 255;
    }
    const oc = document.createElement('canvas'); oc.width = n; oc.height = n; oc.getContext('2d').putImageData(img, 0, 0);
    x.imageSmoothingEnabled = true; x.drawImage(oc, cx - R, cy - R, 2 * R, 2 * R);
    x.strokeStyle = T.line; x.lineWidth = 1.2; x.beginPath(); x.arc(cx, cy, R, 0, 7); x.stroke();
  }
  // α colour by composition: deep blue Ni-rich (85 wt% Ni) to pale blue Cu-rich (45 wt% Ni), the same in both themes
  const niCol = (() => { const cache = {}; return xv => { const k = Math.round(clamp(xv, 30, 90) * 2); if (!cache[k]) cache[k] = rgbOf(tint(tint(COL.corner, '#0E1E5A', 0.35), tint(COL.corner, '#FFFFFF', 0.72), clamp((85 - k / 2) / 40, 0, 1))); return cache[k]; }; })();
  // Cored grains as layers, as in Fig. 8.10: one flat colour per 4 wt% Ni and a line where the layer changes.
  // xAt(rho) is the local composition (null for liquid).
  const LAYER = 4;
  function layered(xAt, rho, s) {
    const v = xAt(rho), v2 = xAt(Math.min(1, rho + 1 / s)), b = Math.floor(v / LAYER);
    if (v2 != null && Math.floor(v2 / LAYER) !== b) return rgbOf(tint(COL.corner, T.ink, 0.55));
    return niCol((b + 0.5) * LAYER);
  }
  function coringLayout(W, H) {
    const wide = W >= 380 && H < 560;
    if (wide) { const dw = Math.round(W * 0.55); const R = Math.min((W - dw) / 2 - 24, (H - 60) / 2); return { box: [56, 16, dw, H - 40], mc: { cx: dw + (W - dw) / 2 + 8, cy: 26 + R, R } }; }
    const dh = Math.round(H * 0.5), R = Math.min(W / 2 - 30, (H - dh - 80) / 2); return { box: [50, 14, W - 14, dh], mc: { cx: W / 2, cy: dh + 60 + R, R } };
  }
  function secCore() {
    const S = $('#ne-T'), info = $('#ne-info'); let mode = 'fast';
    const eqFs = t => (t >= CORE.TL ? 0 : t <= CORE.TS ? 1 : (CORE.x0 - CUNI.liq(t)) / (CUNI.sol(t) - CUNI.liq(t)));
    function paint(x, W, H) {
      blank(x, W, H);
      const Tn = +S.value, { box, mc } = coringLayout(W, H);
      const m = drawDiagram(x, CUNI, box, { xr: [40, 100], Tr: [1240, 1470], xs: 10, Ts: 50, noLabels: true });
      const { X, Y } = m;
      x.save(); x.beginPath(); x.rect(box[0], box[1], box[2] - box[0], box[3] - box[1]); x.clip();
      if (mode === 'fast') { x.strokeStyle = T.hi; x.lineWidth = 2; x.setLineDash([6, 4]); x.beginPath(); CORE.Ts.forEach((t, i) => { const px = X(CORE.xb[i]), py = Y(t); i ? x.lineTo(px, py) : x.moveTo(px, py); }); x.stroke(); x.setLineDash([]); }
      x.setLineDash([2, 4]); x.strokeStyle = T.muted; x.lineWidth = 1; x.beginPath(); x.moveTo(X(70), box[1]); x.lineTo(X(70), box[3]); x.stroke(); x.setLineDash([]);
      x.strokeStyle = T.hi; x.globalAlpha = 0.7; x.beginPath(); x.moveTo(box[0], Y(Tn)); x.lineTo(box[2], Y(Tn)); x.stroke(); x.globalAlpha = 1;
      if (Tn < CORE.TL) {
        const xL = CUNI.liq(Tn), xS = CUNI.sol(Tn), done = mode === 'eq' ? Tn <= CORE.TS : Tn <= CORE.Tend;
        if (!done) { [[xL, COL.body], [xS, COL.corner]].forEach(([v, c]) => { x.fillStyle = c; x.beginPath(); x.arc(X(v), Y(Tn), 5, 0, 7); x.fill(); }); }
        if (mode === 'fast' && !done) { const k = CORE.atT(Tn); x.fillStyle = T.hi; x.beginPath(); x.arc(X(CORE.xb[k]), Y(Tn), 5, 0, 7); x.fill(); }
      }
      x.font = FONT(500, 10); x.fillStyle = T.muted; x.textAlign = 'left';
      plotText(x, tx('liquidus', '液相線'), X(48), Y(1380));
      x.textAlign = 'right'; plotText(x, tx('solidus', '固相線'), X(96), Y(1340));
      if (mode === 'fast') { x.fillStyle = T.hi; plotText(x, tx('non-equilibrium solidus', '非平衡固相線'), X(96), Y(1262)); }
      x.restore();
      // grains
      let pix;
      const liqC = rgbOf(tint(COL.body, T.stage, 0.35));
      if (mode === 'eq') { const f = eqFs(Tn), xs = Tn <= CORE.TS ? 70 : CUNI.sol(Tn), c = niCol(xs); pix = r => (r * r <= f ? c : liqC); pix.edge = f >= 1 ? rgbOf(tint(COL.corner, T.ink, 0.5)) : liqC; }
      else { const k = CORE.atT(Tn), f = Tn >= CORE.TL ? 0 : CORE.fs[k], xAt = r => (r * r <= f ? CORE.prof(r * r) : null); pix = (r, s) => (r * r <= f ? layered(xAt, r, s) : liqC); pix.edge = f >= 0.999 ? rgbOf(tint(COL.corner, T.ink, 0.5)) : liqC; }
      paintGrains(x, mc.cx, mc.cy, mc.R, pix);
      x.font = FONT(600, 11); x.fillStyle = T.muted; x.textAlign = 'center'; x.fillText(`${Tn} °C`, mc.cx, mc.cy + mc.R + 16);
    }
    const draw = canvas2d($('#ne-cv'), paint);
    function text() {
      const Tn = +S.value; $('#ne-T-v').textContent = `${Tn} °C`;
      const fe = eqFs(Tn), k = CORE.atT(Tn), ff = Tn >= CORE.TL ? 0 : CORE.fs[k], f = mode === 'eq' ? fe : ff;
      let rows = `<tr><th>${tx('Solid fraction', '固體比例')}</th><td class="num">${pct(f)}</td></tr>`;
      if (Tn < CORE.TL && f < 0.999) {
        rows += `<tr><th>${tx('Liquid composition', '液體成分')}</th><td class="num">${f1(CUNI.liq(Tn))} wt% Ni</td></tr>`;
        rows += mode === 'eq' ? `<tr><th>${tx('Solid composition (all of it)', '固體成分（全部一樣）')}</th><td class="num">${f1(CUNI.sol(Tn))} wt% Ni</td></tr>` : `<tr><th>${tx('Newest solid layer', '最新一層固體')}</th><td class="num">${f1(CUNI.sol(Tn))} wt% Ni</td></tr><tr><th>${tx('Average solid', '固體平均成分')}</th><td class="num">${f1(CORE.xb[k])} wt% Ni</td></tr>`;
      }
      let msg;
      if (Tn >= CORE.TL) msg = tx(`Above the liquidus (${Math.round(CORE.TL)} °C): all liquid.`, `在液相線（${Math.round(CORE.TL)} °C）以上：全是液體。`);
      else if (mode === 'eq') msg = Tn > CORE.TS ? tx('Diffusion keeps every bit of solid at the solidus composition: the grains are evenly shaded and darken together as they grow.', '擴散讓每一塊固體都保持在固相線成分：晶粒顏色均勻，長大時一起變深。') : tx(`Solid below ${Math.round(CORE.TS)} °C, uniform at 70 wt% Ni.`, `${Math.round(CORE.TS)} °C 以下全部凝固，成分均勻，都是 70 wt% Ni。`);
      else msg = (Tn <= CORE.TS && ff < 0.999 ? tx(`In equilibrium this alloy would already be solid (solidus ${Math.round(CORE.TS)} °C); cooled fast, ${pct(1 - ff)} is still liquid. `, `平衡時這個合金早就凝固完了（固相線 ${Math.round(CORE.TS)} °C）；冷得快，還有 ${pct(1 - ff)} 是液體。`) : '')
        + tx('Each layer keeps the composition it froze with: dark Ni-rich centres, pale Cu-rich edges. The red dashed line is the average solid, the non-equilibrium solidus.', '每一層都保留凝固當下的成分：中心深色富 Ni，邊緣淺色富 Cu。紅色虛線是固體的平均成分，也就是非平衡固相線。');
      info.innerHTML = `<table><tbody>${rows}</tbody></table><p>${msg}</p>`;
    }
    seg($('#ne-m'), v => { mode = v; draw(); text(); });
    S.addEventListener('input', () => { draw(); text(); });
    text(); onLang(text);
    return () => draw();
  }
  function secLiq() {
    const hS = $('#lq-h'), TS = $('#lq-T'), info = $('#lq-info');
    const xmin = CORE.xs[CORE.xs.length - 1], xmax = CORE.xs[0];
    const loc = (rho, h) => CORE.x0 + (CORE.prof(rho * rho) - CORE.x0) * (1 - h);
    function melted(h, Tn) {
      const lo = CORE.x0 + (xmin - CORE.x0) * (1 - h), hi = CORE.x0 + (xmax - CORE.x0) * (1 - h);
      if (Tn <= CORE.TsolX(lo)) return 0;
      if (Tn >= CORE.TliqX(hi)) return 1;
      const xL = CUNI.liq(Tn), xS = CUNI.sol(Tn), span = Math.max(1e-6, xS - xL);
      let s = 0, N = 400;
      for (let i = 0; i < N; i++) {
        const q = (i + 0.5) / N, w = CORE.x0 + (CORE.prof(q) - CORE.x0) * (1 - h);
        if (w <= xL) s += 1;
        else if (w < xS) s += (xS - w) / span;
      }
      return s / N;
    }
    function paint(x, W, H) {
      blank(x, W, H);
      const h = +hS.value / 100, Tn = +TS.value, { box, mc } = coringLayout(W, H);
      const m = drawDiagram(x, CUNI, box, { xr: [40, 100], Tr: [1200, 1470], xs: 10, Ts: 50, noLabels: true });
      const { X, Y } = m, lo = CORE.x0 + (xmin - CORE.x0) * (1 - h), hi = CORE.x0 + (xmax - CORE.x0) * (1 - h);
      const Tlo = CORE.TsolX(lo), Thi = CORE.TliqX(hi), mf = melted(h, Tn);
      x.save(); x.beginPath(); x.rect(box[0], box[1], box[2] - box[0], box[3] - box[1]); x.clip();
      // vertical alloy composition line and equilibrium solidus line
      x.setLineDash([2, 4]); x.strokeStyle = T.muted; x.lineWidth = 1;
      x.beginPath(); x.moveTo(X(CORE.x0), box[1]); x.lineTo(X(CORE.x0), box[3]); x.stroke();
      x.beginPath(); x.moveTo(box[0], Y(CORE.TS)); x.lineTo(box[2], Y(CORE.TS)); x.stroke();
      x.setLineDash([]);
      // solid-liquid temperature range of the casting [Tsol(lo), Tliq(hi)] and local composition band
      x.fillStyle = T.muted; x.globalAlpha = 0.16; x.fillRect(box[0], Y(Thi), box[2] - box[0], Y(Tlo) - Y(Thi)); x.globalAlpha = 1;
      x.fillStyle = T.muted; x.globalAlpha = 0.35; x.fillRect(X(lo) - (hi - lo < 0.3 ? 1.5 : 0), box[3] - 14, Math.max(3, X(hi) - X(lo)), 10); x.globalAlpha = 1;
      x.font = FONT(500, 10); x.fillStyle = T.muted; x.textAlign = 'center';
      plotText(x, h >= 0.995 ? tx('uniform 70 wt% Ni', '均勻 70 wt% Ni') : tx('local compositions in the casting', '鑄件裡的局部成分'), X(70), box[3] - 18);
      x.strokeStyle = T.hi; x.lineWidth = 2; x.beginPath(); x.moveTo(box[0], Y(Tn)); x.lineTo(box[2], Y(Tn)); x.stroke();
      const xS = CUNI.sol(Tn), xL = CUNI.liq(Tn);
      if (mf > 0) {
        x.fillStyle = T.hi; x.globalAlpha = 0.55;
        x.fillRect(X(lo) - (hi - lo < 0.3 ? 1.5 : 0), box[3] - 14, Math.max(3, X(Math.min(xS, hi)) - X(lo)), 10);
        x.globalAlpha = 1;
      }
      if (mf > 0 && mf < 1) {
        [[xL, T.hi], [xS, COL.corner]].forEach(([v, c]) => { x.fillStyle = c; x.beginPath(); x.arc(X(v), Y(Tn), 5, 0, 7); x.fill(); x.strokeStyle = T.stage; x.lineWidth = 1.4; x.stroke(); });
      }
      x.font = FONT(500, 10); x.fillStyle = T.muted; x.textAlign = 'left';
      plotText(x, tx('liquidus', '液相線'), X(48), Y(1395));
      plotText(x, tx(`alloy solidus ${f1(CORE.TS)} °C`, `平衡固相線 ${f1(CORE.TS)} °C`), box[0] + 4, Y(CORE.TS) - 5);
      x.textAlign = 'right'; plotText(x, tx('solidus', '固相線'), X(96), Y(1290));
      x.restore();
      const edge = rgbOf(tint(COL.corner, T.ink, 0.5)), red = rgbOf(T.hi);
      const coverage = mf > 0 ? Math.min(1, 0.14 + Math.sqrt(mf / 0.08)) : 0;
      const pix = (radius, scale, horizontal, vertical, boundary) => {
        const variation = 0.5 + 0.25 * (Math.sin(27 * horizontal + 12 * vertical) + Math.sin(35 * vertical - 9 * horizontal));
        const depth = mf + Math.min(mf, 1 - mf) * (variation * 2 - 1);
        if (mf >= 1 || (boundary ? variation > 1 - coverage : radius ** 2 > 1 - depth)) return red;
        return boundary ? edge : layered(position => loc(position, h), radius, scale);
      };
      pix.liquid = mf > 0;
      pix.edge = edge;
      paintGrains(x, mc.cx, mc.cy, mc.R, pix);
    }
    const draw = canvas2d($('#lq-cv'), paint);
    function text() {
      const h = +hS.value / 100, Tn = +TS.value; $('#lq-h-v').textContent = `${Math.round(h * 100)}%`; $('#lq-T-v').textContent = `${Tn} °C`;
      const lo = CORE.x0 + (xmin - CORE.x0) * (1 - h), hi = CORE.x0 + (xmax - CORE.x0) * (1 - h);
      const Tlo = CORE.TsolX(lo), Thi = CORE.TliqX(hi), mf = melted(h, Tn), xL = CUNI.liq(Tn);
      const mfTxt = mf > 0 && mf < 0.001 ? '< 0.1%' : pct(mf);
      let rows = `<tr><th>${tx('Grain-edge composition', '晶粒邊緣成分')}</th><td class="num">${f1(lo)} wt% Ni</td></tr>`
        + `<tr><th>${tx('Onset of melting (local solidus)', '起熔溫度（邊緣固相線）')}</th><td class="num">${f1(Tlo)} °C</td></tr>`
        + `<tr><th>${tx('Liquid fraction', '液相比例')}</th><td class="num">${mf === 0 ? '0.0%' : mfTxt}</td></tr>`;
      if (mf > 0 && mf < 1) rows += `<tr><th>${tx('Liquid composition', '液相成分')}</th><td class="num">${f1(xL)} wt% Ni (${f1(100 - xL)}% Cu)</td></tr>`;
      let msg;
      if (mf === 0) msg = tx(`No melting: ${Tn} °C is below the lowest local solidus in the casting (${f1(Tlo)} °C), so no liquid film forms.`, `沒有熔化：${Tn} °C 低於鑄件最低的局部固相線（${f1(Tlo)} °C），不會產生晶界液膜。`);
      else if (mf >= 1) msg = tx(`Completely liquid: ${Tn} °C is above the liquidus everywhere in the casting (${f1(Thi)} °C).`, `完全熔化：${Tn} °C 已高於鑄件所有位置的液相線（${f1(Thi)} °C），整塊合金皆為液相。`);
      else if (Tn < CORE.TS) msg = tx(`Below the alloy solidus (${f1(CORE.TS)} °C), Cu-rich edges have already produced ${mfTxt} liquid. A continuous film can weaken the casting.`, `雖然還低於合金的平衡固相線（${f1(CORE.TS)} °C），富 Cu 的晶粒邊緣已先熔出 ${mfTxt} 的液相。若液相連成薄膜，鑄件強度會下降。`);
      else if (h >= 0.99) msg = tx(`Overheated liquation (Fig. 8.11): the casting is homogenized, but ${Tn} °C exceeds the equilibrium solidus (${f1(CORE.TS)} °C). ${mfTxt} liquid nucleates along the grain boundaries with the Cu-rich liquidus composition (${f1(xL)} wt% Ni); on refreezing, Cu is rejected into the melted zone and leaves Cu-rich boundaries.`, `過熱局部熔化（圖 8.11）：鑄件雖已均質，但 ${Tn} °C 已超過平衡固相線（${f1(CORE.TS)} °C），沿晶界熔出 ${mfTxt} 的液膜。液膜成分落在液相線上（${f1(xL)} wt% Ni，富 Cu）；重新凝固時固相再把 Cu 排入熔融區，使晶界留下富 Cu 帶。`);
      else msg = tx(`Liquation: ${Tn} °C exceeds both the grain-edge solidus (${f1(Tlo)} °C) and the equilibrium solidus (${f1(CORE.TS)} °C). ${mfTxt} of the casting is Cu-rich liquid (${f1(xL)} wt% Ni) concentrated along the grain boundaries.`, `局部熔化：${Tn} °C 已超過晶界起熔點（${f1(Tlo)} °C）與平衡固相線（${f1(CORE.TS)} °C），鑄件熔出 ${mfTxt} 的富 Cu 液相（${f1(xL)} wt% Ni），在晶界形成連續液膜。`);
      info.innerHTML = `<table><tbody>${rows}</tbody></table><p>${msg}</p>`;
    }
    [hS, TS].forEach(s => s.addEventListener('input', () => { draw(); text(); }));
    text(); onLang(text);
    return () => draw();
  }

  /* =====================================================================
     05–07 readers
     ===================================================================== */
  function secPbSn() {
    const note = $('#ps-note');
    return reader({ cv: '#ps-cv', x: '#ps-x', T: '#ps-T', info: '#ps-info', pre: '#ps-p', D: PBSN, more: (diagram, state) => {
      note.hidden = Math.abs(state.x - 41.2) > 1e-6 || state.T !== 50;
      return '';
    } }).draw;
  }
  function secPeri() {
    const r = reader({ cv: '#pt-cv', x: '#pt-x', T: '#pt-T', info: '#pt-info', pre: '#pt-p', D: PTAG });
    seg($('#pt-d'), v => r.setD(v === 'feni' ? FENI : PTAG));
    return r.draw;
  }
  function secMono() {
    const r = reader({ cv: '#mt-cv', x: '#mt-x', T: '#mt-T', info: '#mt-info', pre: '#mt-p', D: CUPB, more: (D, st, s) => {
      if (D === CUPB && st.x >= 99.94 && st.T >= 326 && st.T <= 327.502) {
        return `<p>${tx('The Pb-rich liquidus is interpolated between 99.94 wt% Pb at 326 °C and pure Pb at 327.502 °C. The full diagram cannot resolve this narrow field.', '富鉛端液相線以 326 °C 的 99.94 wt% Pb 和純鉛熔點 327.502 °C 內插。這段相區在全圖上很難分辨。')}</p>`;
      }
      if (D !== MGNI) return '';
      if (Math.abs(st.x - 82.8) < 1e-6 && Math.abs(st.T - 1147) < 3) return `<p>${tx('MgNi₂ melts congruently at 1147 °C. Solid and liquid have the same composition.', 'MgNi₂ 在 1147 °C 一致熔融，固體與液體成分相同。')}</p>`;
      if (Math.abs(st.x - 54.6) < 1e-6 && st.T >= 760 && s.kind === 'two') return `<p>${tx('On heating through 760 °C, Mg₂Ni decomposes into MgNi₂ + L.', '加熱越過 760 °C，Mg₂Ni 分解成 MgNi₂ + L，屬於不一致熔融。')}</p>`;
      return '';
    } });
    seg($('#mt-d'), v => r.setD(v === 'mgni' ? MGNI : CUPB));
    return r.draw;
  }

  /* ---------- 7-1 invariant shapes ---------- */
  function secInv() {
    let cur = 'eu'; const info = $('#iv-info');
    const DEF = {
      eu: { n: ['Eutectic', '共晶'], up: 'L', l: 'S₁', r: 'S₂', type: 'split', eq: 'L → S₁ + S₂', ex: ['Pb–Sn, 183 °C (Unit 5); Mg–Ni, 506 and 1097 °C', 'Pb–Sn，183 °C（第 5 單元）；Mg–Ni，506 與 1097 °C'] },
      ed: { n: ['Eutectoid', '共析'], up: 'S₁', l: 'S₂', r: 'S₃', type: 'split', eq: 'S₁ → S₂ + S₃', ex: ['Same shape as a eutectic, all solid', '形狀和共晶一樣，全是固相'] },
      pe: { n: ['Peritectic', '包晶'], dn: 'S₂', l: 'S₁', r: 'L', type: 'join', eq: 'S₁ + L → S₂', ex: ['Pt–Ag, 1186 °C; Fe–Ni, 1517 °C (Unit 6); Mg–Ni, 760 °C', 'Pt–Ag，1186 °C；Fe–Ni，1517 °C（第 6 單元）；Mg–Ni，760 °C'] },
      pd: { n: ['Peritectoid', '包析'], dn: 'S₃', l: 'S₁', r: 'S₂', type: 'join', eq: 'S₁ + S₂ → S₃', ex: ['Same shape as a peritectic, all solid', '形狀和包晶一樣，全是固相'] },
      mo: { n: ['Monotectic', '偏晶'], up: 'L₁', l: 'S₁', r: 'L₂', type: 'mono', eq: 'L₁ → S₁ + L₂', ex: ['Cu–Pb, 955 °C (this unit)', 'Cu–Pb，955 °C（本單元）'] },
      md: { n: ['Monotectoid', '固相偏晶'] , up: 'S₁', l: 'S₂', r: 'S₃', type: 'mono', eq: 'S₁ → S₂ + S₃', ex: ['Same shape as a monotectic, all solid', '形狀和偏晶一樣，全是固相'] }
    };
    const ORDER = ['mo', 'md', 'eu', 'ed', 'pe', 'pd'];
    function glyph(x, k, cx, cy, w, sel) {
      const d = DEF[k], h = w * 0.34, L = cx - w * 0.38, R = cx + w * 0.38;
      x.strokeStyle = sel ? T.hi : T.ink; x.lineWidth = sel ? 2.4 : 1.6; x.fillStyle = sel ? T.hi : T.ink;
      x.beginPath(); x.moveTo(L, cy); x.lineTo(R, cy); x.stroke();
      const line = (a, b, c, e) => { x.beginPath(); x.moveTo(a, b); x.lineTo(c, e); x.stroke(); };
      if (d.type === 'split') { line(cx, cy, cx - w * 0.22, cy - h); line(cx, cy, cx + w * 0.22, cy - h); }
      else if (d.type === 'join') { line(cx, cy, cx - w * 0.16, cy + h); line(cx, cy, cx + w * 0.16, cy + h); }
      else { x.beginPath(); x.moveTo(cx - w * 0.1, cy); x.quadraticCurveTo(cx + w * 0.1, cy - h * 1.3, R, cy); x.stroke(); line(cx - w * 0.1, cy, cx - w * 0.26, cy - h); }
      line(L, cy, L - w * 0.07, cy - h * 0.8); line(L, cy, L - w * 0.03, cy + h * 0.9); line(R, cy, R + w * 0.07, cy - h * 0.8); line(R, cy, R + w * 0.03, cy + h * 0.9);
      x.save();
      x.font = FONT(600, 11); x.textAlign = 'center'; x.textBaseline = 'middle';
      if (d.up) x.fillText(d.up, d.type === 'mono' ? cx - w * 0.09 : cx, cy - h * 0.68);
      if (d.dn) x.fillText(d.dn, cx, cy + h * 0.78);
      const joining = d.type === 'join', labelY = cy + h * (joining ? -0.38 : 0.38);
      const gap = w * (joining ? 0.055 : 0.025) + 5;
      x.textAlign = 'right'; x.fillText(d.l, L - gap, labelY);
      x.textAlign = 'left'; x.fillText(d.r, R + gap, labelY);
      x.textAlign = 'center'; x.fillStyle = sel ? T.hi : T.muted; x.fillText(tx(d.n[0], d.n[1]), cx, cy + h + 15);
      x.restore();
    }
    function paint(x, W, H) {
      blank(x, W, H);
      const cols = W >= 420 ? 3 : 2, rows = Math.ceil(ORDER.length / cols), cw = W / cols, ch = H / rows;
      const width = Math.min(cw * 0.74, (cw - 40) / 0.87, ch * 0.95, 210);
      ORDER.forEach((k, i) => glyph(x, k, cw * (i % cols) + cw / 2, ch * Math.floor(i / cols) + ch * 0.42, width, k === cur));
    }
    const draw = canvas2d($('#iv-cv'), paint);
    function text() { const d = DEF[cur]; info.innerHTML = `<h4>${tx(d.n[0], d.n[1])}</h4><p><b>${d.eq}</b> ${tx('on cooling', '（冷卻時）')}</p><p>${d.type === 'join' ? tx('Two phases meet above the line and form one new phase below it: the Λ opens downward.', '線上方的兩相在線下方合成一個新相：Λ 往下開。') : tx('One phase above the line splits into two below it: the V points down onto the line.', '線上方的一相在線下方分成兩相：V 往下指向那條線。')}</p><p>${tx('Example: ', '例子：')}${tx(d.ex[0], d.ex[1])}</p>`; }
    seg($('#iv-m'), v => { cur = v; draw(); text(); });
    text(); onLang(text);
    return () => draw();
  }

  /* =====================================================================
     08-1 Composition triangle
     ===================================================================== */
  function secTri() {
    const aS = $('#tr-a'), bS = $('#tr-b'), info = $('#tr-info'); let geo = null, st = { a: 40, b: 40 };
    const PT = { x: { a: 40, b: 40 }, y: { a: 20, b: 30 } };
    function paint(x, W, H) {
      blank(x, W, H);
      const side = Math.min(W - 70, (H - 86) / 0.866), cx = W / 2, top = 26, h = side * 0.866;
      const A = [cx, top], B = [cx - side / 2, top + h], C = [cx + side / 2, top + h];
      const P = (a, b) => { const c = 100 - a - b; return [(a * A[0] + b * B[0] + c * C[0]) / 100, (a * A[1] + b * B[1] + c * C[1]) / 100]; };
      geo = { A, B, C, side, h };
      x.strokeStyle = T.grid; x.lineWidth = 1;
      for (let k = 10; k < 100; k += 10) {
        [[[k, 0], [k, 100 - k]], [[0, k], [100 - k, k]], [[100 - k, 0], [0, 100 - k]]].forEach(([p, q]) => { const s = P(...p), e = P(...q); x.beginPath(); x.moveTo(s[0], s[1]); x.lineTo(e[0], e[1]); x.stroke(); });
      }
      x.strokeStyle = T.line; x.lineWidth = 1.5; x.beginPath(); x.moveTo(...A); x.lineTo(...B); x.lineTo(...C); x.closePath(); x.stroke();
      x.font = MFONT(400, 9.5); x.fillStyle = T.muted;
      for (let k = 20; k < 100; k += 20) {
        let p = P(k, 100 - k); x.textAlign = 'right'; x.fillText(String(k), p[0] - 12, p[1] + 3);
        p = P(0, k); x.textAlign = 'center'; x.fillText(String(k), p[0], p[1] + 17);
        p = P(100 - k, 0); x.textAlign = 'left'; x.fillText(String(k), p[0] + 12, p[1] + 3);
      }
      x.font = FONT(700, 12); x.fillStyle = T.ink; x.textAlign = 'center'; x.fillText(tx('100% A', '100% A'), A[0], A[1] - 8);
      x.fillText('100% B', B[0], B[1] + 16); x.fillText('100% C', C[0], C[1] + 16);
      const { a, b } = st, c = 100 - a - b, p = P(a, b);
      // perpendicular from A to BC, ticked at the point's A level
      const foot = [(B[0] + C[0]) / 2, B[1]];
      x.setLineDash([4, 4]); x.strokeStyle = COL.corner; x.lineWidth = 1.2; x.beginPath(); x.moveTo(...A); x.lineTo(...foot); x.stroke(); x.setLineDash([]);
      // lines through the point parallel to each side: each meets the reading for one component
      [[COL.corner, P(a, 0), P(a, 100 - a)], [COL.face, P(0, b), P(100 - b, b)], [COL.plane, P(100 - c, 0), P(0, 100 - c)]].forEach(([col, s, e]) => { x.strokeStyle = col; x.lineWidth = 2; x.beginPath(); x.moveTo(s[0], s[1]); x.lineTo(e[0], e[1]); x.stroke(); });
      x.fillStyle = COL.corner; const yA = A[1] + h * (1 - a / 100); x.beginPath(); x.arc(foot[0], yA, 4, 0, 7); x.fill();
      x.fillStyle = T.hi; x.beginPath(); x.arc(p[0], p[1], 7, 0, 7); x.fill(); x.strokeStyle = T.stage; x.lineWidth = 2; x.stroke();
      x.font = MFONT(600, 11); x.textAlign = 'center'; x.fillStyle = T.hi; x.fillText(`(A, B, C) = (${a}, ${b}, ${c})`, cx, B[1] + 40);
      x.textAlign = 'left';
      [['x', 40, 40], ['y', 20, 30]].forEach(([s, aa, bb]) => {
        const q = P(aa, bb);
        if (Math.hypot(q[0] - p[0], q[1] - p[1]) < 10) return;
        x.fillStyle = T.muted; x.beginPath(); x.arc(q[0], q[1], 3.5, 0, 7); x.fill();
        x.font = FONT(600, 11); x.textAlign = q[0] < p[0] ? 'right' : 'left';
        plotText(x, s, q[0] + (q[0] < p[0] ? -6 : 6), q[1] + 4);
      });
    }
    const draw = canvas2d($('#tr-cv'), paint);
    function text() {
      const { a, b } = st, c = 100 - a - b; $('#tr-a-v').textContent = `${a}%`; $('#tr-b-v').textContent = `${b}%`;
      info.innerHTML = `<table><tbody><tr><th style="color:var(--c-corner)">A</th><td class="num">${a}%</td></tr><tr><th style="color:var(--c-face)">B</th><td class="num">${b}%</td></tr><tr><th style="color:var(--c-plane)">C</th><td class="num">${c}%</td></tr></tbody></table><p>${tx(`The blue line is parallel to side BC, the side with no A, and sits ${a}% of the way from BC up toward corner A; read it on side AB. Green and purple do the same for B and C. A + B + C = ${a + b + c}%.`, `藍線平行於不含 A 的 BC 邊，位置在從 BC 往 A 角 ${a}% 的地方；在 AB 邊上讀它。綠線和紫線同樣讀出 B 和 C。A + B + C = ${a + b + c}%。`)}</p>`;
    }
    function set(a, b, from) { a = clamp(Math.round(a), 0, 100); b = clamp(Math.round(b), 0, 100); if (a + b > 100) { if (from === 'a') b = 100 - a; else a = 100 - b; } st = { a, b }; aS.value = a; bS.value = b; draw(); text(); }
    aS.addEventListener('input', () => { setSeg($('#tr-p'), ''); set(+aS.value, st.b, 'a'); });
    bS.addEventListener('input', () => { setSeg($('#tr-p'), ''); set(st.a, +bS.value, 'b'); });
    seg($('#tr-p'), v => set(PT[v].a, PT[v].b));
    dragOn($('#tr-cv'), () => !!geo, (px, py) => {
      const { A, B, C } = geo, det = (B[1] - C[1]) * (A[0] - C[0]) + (C[0] - B[0]) * (A[1] - C[1]);
      let la = ((B[1] - C[1]) * (px - C[0]) + (C[0] - B[0]) * (py - C[1])) / det, lb = ((C[1] - A[1]) * (px - C[0]) + (A[0] - C[0]) * (py - C[1])) / det;
      la = Math.max(0, la); lb = Math.max(0, lb); const s = la + lb; if (s > 1) { la /= s; lb /= s; }
      setSeg($('#tr-p'), ''); set(la * 100, lb * 100);
    });
    text(); onLang(text);
    return () => draw();
  }

  /* =====================================================================
     Ternary eutectic model (hero and unit 08). Corners: A top, B left, C right. Height = temperature.
     ===================================================================== */
  const TER = (() => {
    const Tm = [900, 820, 760], k = 1000, p = 1.25, T0 = 0, T1 = 1000, S = 3.2, Hh = 1.5;
    const V = [[0, S / Math.sqrt(3)], [-S / 2, -S / (2 * Math.sqrt(3))], [S / 2, -S / (2 * Math.sqrt(3))]];
    const liqs = c => c.map((ci, i) => Tm[i] - k * (1 - ci) ** p);
    const top = c => { const t = liqs(c); let i = 0; if (t[1] > t[i]) i = 1; if (t[2] > t[i]) i = 2; return [t[i], i, t]; };
    const xy = c => [c[0] * V[0][0] + c[1] * V[1][0] + c[2] * V[2][0], c[0] * V[0][1] + c[1] * V[1][1] + c[2] * V[2][1]];
    const z = t => (t - T0) / (T1 - T0) * Hh;
    // ternary eutectic: lowest point of the liquidus
    const compositionAt = temp => Tm.map(melting => 1 - (Math.max(0, melting - temp) / k) ** (1 / p));
    function liquidRegion(temp) {
      const [maxA, maxB, maxC] = compositionAt(temp);
      const triangle = [[0, 0], [1, 0], [0, 1]];
      const polygon = clipHalf(clipHalf(clipHalf(triangle, -1, 0, maxA), 0, -1, maxB), 1, 1, maxC - 1);
      const fraction = polygon.reduce((sum, point, index) => {
        const next = polygon[(index + 1) % polygon.length];
        return sum + point[0] * next[1] - point[1] * next[0];
      }, 0);
      return { fraction, corners: polygon.map(([first, second]) => [first, second, 1 - first - second]) };
    }
    let lower = T0, upper = Math.min(...Tm);
    for (let iteration = 0; iteration < 48; iteration++) {
      const mid = (lower + upper) / 2;
      if (compositionAt(mid).reduce((sum, value) => sum + value, 0) < 1) lower = mid;
      else upper = mid;
    }
    const cE = compositionAt(upper);
    const n = 64, verts = [], tris = [];
    for (let i = 0; i <= n; i++) for (let j = 0; j <= n - i; j++) verts.push([i / n, j / n, (n - i - j) / n]);
    const id = (i, j) => { let s = 0; for (let q = 0; q < i; q++) s += n - q + 1; return s + j; };
    for (let i = 0; i < n; i++) for (let j = 0; j < n - i; j++) { tris.push([id(i, j), id(i + 1, j), id(i, j + 1)]); if (j < n - i - 1) tris.push([id(i + 1, j), id(i + 1, j + 1), id(i, j + 1)]); }
    // pairwise valleys, kept where the pair is on top
    const valleys = [];
    [[0, 1, 2], [0, 2, 1], [1, 2, 0]].forEach(([a, b, c]) => {
      const f = verts.map(v => { const t = liqs(v); return t[a] - t[b]; }), top2 = verts.map(v => { const t = liqs(v); return Math.max(t[a], t[b]) >= t[c] - 1e-9; });
      tris.forEach(tr => {
        if (!tr.every(q => top2[q])) return;
        const pts = []; for (let e = 0; e < 3; e++) { const q0 = tr[e], q1 = tr[(e + 1) % 3]; if ((f[q0] > 0) !== (f[q1] > 0)) { const s = f[q0] / (f[q0] - f[q1]); pts.push(verts[q0].map((v, m) => v + (verts[q1][m] - v) * s)); } }
        if (pts.length === 2) valleys.push(pts);
      });
    });
    return { Tm, T0, T1, S, Hh, V, liqs, top, xy, z, TE: upper, cE, verts, tris, valleys, liquidRegion };
  })();
  const PRIM = () => [COL.corner, COL.face, COL.plane];
  function ternaryScene(v, o = {}) {
    let g, surf, plane, cont, structure, labels = [];
    const P3 = c => { const [x, y] = TER.xy(c); return V3(x, y, TER.z(TER.top(c)[0])); };
    function build() {
      v.clear(); g = new THREE.Group(); v.root.add(g); labels = [];
      const { V, Hh } = TER, mLine = mStd(T.muted, { rough: 0.8 }), cols = PRIM();
      // prism frame
      V.forEach((p, i) => { const q = V[(i + 1) % 3]; rod(g, V3(p[0], p[1], 0), V3(q[0], q[1], 0), 0.018, mLine); rod(g, V3(p[0], p[1], 0), V3(p[0], p[1], Hh), 0.012, mLine); rod(g, V3(p[0], p[1], Hh), V3(q[0], q[1], Hh), 0.008, mLine); });
      // liquidus surface
      const pos = [], col = [], c = new THREE.Color();
      TER.verts.forEach(vt => { const [xx, yy] = TER.xy(vt), [t, i] = TER.top(vt); pos.push(xx, yy, TER.z(t)); c.set(cols[i]); col.push(c.r, c.g, c.b); });
      const geo = new THREE.BufferGeometry(); geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
      geo.setIndex(TER.tris.flat()); geo.computeVertexNormals();
      surf = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.55, metalness: 0.02, side: THREE.DoubleSide, transparent: true, opacity: 0.92 }));
      g.add(surf);
      const mV = mStd(T.ink, { rough: 0.6 }); TER.valleys.forEach(([a, b]) => rod(g, P3(a).add(V3(0, 0, 0.01)), P3(b).add(V3(0, 0, 0.01)), 0.016, mV));
      atom(g, P3(TER.cE).add(V3(0, 0, 0.02)), 0.07, T.hi);
      ['A', 'B', 'C'].forEach((s, i) => labels.push(label(g, s, V3(V[i][0] * 1.13, V[i][1] * 1.13, -0.05), { size: 0.3 })));
      arrow(g, V3(V[0][0], V[0][1], Hh), V3(V[0][0], V[0][1], Hh + 0.45), 0.03, T.muted);
      label(g, 'T', V3(V[0][0] + 0.18, V[0][1], Hh + 0.42), { size: 0.24 });
      structure = g.children.slice();
      if (o.slice) { plane = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.7, side: THREE.DoubleSide, transparent: true, opacity: 0.5, depthWrite: false })); plane.renderOrder = 5; g.add(plane); cont = new THREE.Group(); g.add(cont); }
    }
    function setSlice(Ts, mode) {
      if (!plane) return;
      const pos = [], col = [], c = new THREE.Color(), cols = PRIM(), zz = TER.z(Ts);
      TER.verts.forEach(vt => { const [xx, yy] = TER.xy(vt), [t, i] = TER.top(vt); pos.push(xx, yy, zz); c.set(Ts < TER.TE ? T.muted : t > Ts ? cols[i] : COL.body); if (mode !== 'sec' && t > Ts) c.lerp(new THREE.Color(T.stage), 0.25); col.push(c.r, c.g, c.b); });
      plane.geometry.dispose(); const geo = new THREE.BufferGeometry(); geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3)); geo.setIndex(TER.tris.flat()); geo.computeVertexNormals(); plane.geometry = geo;
      plane.material.opacity = mode === 'sec' ? 0.95 : 0.5; plane.material.depthWrite = mode === 'sec';
      structure.forEach(item => { item.visible = mode !== 'sec' || labels.includes(item); });
      labels.forEach(item => { item.position.z = mode === 'sec' ? zz : -.05; });
      if (mode === 'sec') v.frame(V3(0, .43, zz), 2);
      clearGroup(cont);
      const { corners } = TER.liquidRegion(Ts), segs = [];
      corners.forEach((point, index) => {
        const next = corners[(index + 1) % corners.length];
        if (point.some((value, axis) => Math.abs(value) < 1e-9 && Math.abs(next[axis]) < 1e-9)) return;
        segs.push(...TER.xy(point), zz + 0.012, ...TER.xy(next), zz + 0.012);
      });
      const lg = new THREE.BufferGeometry(); lg.setAttribute('position', new THREE.Float32BufferAttribute(segs, 3));
      cont.add(new THREE.LineSegments(lg, new THREE.LineBasicMaterial({ color: T.hi })));
      v.dirty = true;
    }
    return { build, setSlice };
  }
  function heroScene() {
    const v = new Viewer($('#v-hero'), { view: [0.4, -1, 0.95], label: () => tx('A ternary eutectic phase diagram drawn as a prism with three liquidus surfaces', '畫成三角柱的三元共晶相圖，有三片液相面'), clear: 0 });
    const t = ternaryScene(v);
    v.rebuild = () => t.build();
    v.lazy(() => { v.rebuild(); v.frame(V3(0, 0, 0.7), 2.65); if (!REDUCED) v.setSpin(true); });
  }
  function terminalSection(temp) {
    const progress = (start, end) => clamp((temp - start) / (end - start), 0, 1);
    const along = progress(300, 620), bend = along * (1 - along);
    const edge = (base, fraction) => [base, (1 - base) * fraction];
    const alpha = edge(.24 - .08 * along, along);
    const beta = edge(.85 - .04 * along, along);
    const liquid = edge(.5 - .08 * along, along - .85 * bend);
    const side = progress(520, 940), left = progress(300, 520), right = progress(620, 940);
    const nearB = progress(300, 780), farB = progress(620, 780);
    const solidA = temp <= 520 ? [.24 * (1 - left), 0] : [0, side ** .75];
    const meltA = temp <= 520 ? [.5 * (1 - left ** 1.5), 0] : [0, side ** 1.35];
    const solidB = [.85 + .15 * nearB, 0], meltB = [.5 + .5 * nearB, 0];
    const solidC = temp <= 620 ? alpha : edge(.16 * (1 - right), 1);
    const meltC = temp <= 620 ? liquid : edge(.42 * (1 - right ** 1.5), 1);
    const solidBC = temp <= 620 ? beta : edge(.81 + .19 * farB, 1);
    const meltBC = temp <= 620 ? liquid : edge(.42 + .58 * farB, 1);
    const lowA = [.06 + .18 * progress(0, 300), 0], lowB = [.96 - .11 * progress(0, 300), 0];
    const highA = edge(.04 + .12 * progress(0, 620), 1), highB = edge(.96 - .15 * progress(0, 620), 1);
    const startA = temp < 300 ? lowA : alpha, startB = temp < 300 ? lowB : beta;
    const surfaces = [], fields = [];
    const origin = [0, 0], cornerB = [1, 0], cornerC = [0, 1];
    if (temp <= 620) {
      surfaces.push(['solvusA', startA, highA], ['solvusB', startB, highB]);
      fields.push(['α + β', [startA, startB, highB, highA]]);
    }
    if (temp >= 300 && temp <= 620) {
      surfaces.push(['base', alpha, beta], ['wingA', alpha, liquid], ['wingB', beta, liquid]);
      fields.push(['L + α + β', [alpha, liquid, beta]]);
    }
    if (temp <= 940) fields.push(['α', [cornerC, ...(temp < 520 ? [origin] : []),
      ...(temp >= 300 ? [solidA, solidC] : [lowA]), ...(temp < 620 ? [highA] : [])]]);
    if (temp <= 780) fields.push(['β', [cornerB, ...(temp >= 300 ? [solidB, solidBC] : [lowB]), ...(temp < 620 ? [highB] : [])]]);
    if (temp >= 300) {
      if (temp <= 940) {
        surfaces.push(['liquidA', meltA, meltC], ['solidA', solidA, solidC]);
        fields.push(['L + α', [solidA, meltA, meltC, solidC]]);
      }
      if (temp <= 780) {
        surfaces.push(['liquidB', meltB, meltBC], ['solidB', solidB, solidBC]);
        fields.push(['L + β', [solidB, meltB, meltBC, solidBC]]);
      }
      fields.push(['L', [meltA, ...(temp > 520 ? [origin] : []), meltB, meltBC, ...(temp > 620 ? [meltC] : [])]]);
    }
    return { surfaces, fields };
  }
  function terminalScene(viewer) {
    const frame = new THREE.Group(), slice = new THREE.Group();
    const point = ([base, third], temp) => V3(...TER.xy([1 - base - third, base, third]), TER.z(temp) * 1.5);
    const colors = { 'α': COL.corner, 'β': COL.face, 'L': COL.body, 'α + β': COL.plane, 'L + α + β': T.hi,
      'L + α': new THREE.Color(COL.corner).lerp(new THREE.Color(T.stage), .62),
      'L + β': new THREE.Color(COL.face).lerp(new THREE.Color(T.stage), .62) };
    function patch(group, vertices, color, opacity) {
      const geometry = new THREE.BufferGeometry().setFromPoints(vertices);
      group.add(new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide, transparent: true, opacity, depthWrite: false })));
    }
    function outline(group, vertices, color) {
      group.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(vertices), new THREE.LineBasicMaterial({ color })));
    }
    function build() {
      viewer.clear(); viewer.root.add(frame, slice);
      const corners = [[0, 0], [1, 0], [0, 1]];
      corners.forEach((corner, index) => {
        outline(frame, [point(corners[(index + 1) % 3], 0), point(corner, 0), point(corner, 1000)], T.muted);
        label(frame, 'ABC'[index], point(corner, 0).multiplyScalar(1.12), { size: .26 });
      });
      label(frame, 'T ↑', point(corners[2], 1050), { size: .23 });
      const strips = new Map();
      for (let temp = 0; temp <= 940; temp += 5) {
        terminalSection(temp).surfaces.forEach(([name, first, second]) => {
          if (!strips.has(name)) strips.set(name, [[], []]);
          const [near, far] = strips.get(name);
          near.push(point(first, temp)); far.push(point(second, temp));
        });
      }
      strips.forEach(([near, far], name) => {
        const color = name.startsWith('liquid') ? COL.body : name.startsWith('solvus') ? COL.plane :
          name === 'solidA' ? COL.corner : name === 'solidB' ? COL.face : T.hi;
        const vertices = [];
        for (let index = 1; index < near.length; index++) {
          vertices.push(near[index - 1], far[index - 1], near[index], near[index], far[index - 1], far[index]);
        }
        patch(frame, vertices, color, .36);
        outline(frame, near, color); outline(frame, far, color);
      });
      label(frame, 'α', point([.04, .5], 150), { size: .26 });
      label(frame, 'β', point([.94, .03], 160), { size: .26 });
      label(frame, 'L', point([.4, .22], 860), { size: .27 });
    }
    function setSlice(temp, mode) {
      clearGroup(slice);
      frame.visible = mode !== 'sec';
      terminalSection(temp).fields.forEach(([name, polygon]) => {
        const vertices = polygon.map(vertex => point(vertex, temp));
        const triangles = THREE.ShapeUtils.triangulateShape(vertices.map(vertex => new THREE.Vector2(vertex.x, vertex.y)), []);
        if (!triangles.length) return;
        patch(slice, triangles.flat().map(index => vertices[index]), colors[name], frame.visible ? .72 : 1);
        slice.children[slice.children.length - 1].renderOrder = 4;
        outline(slice, [...vertices, vertices[0]], T.ink);
        if (!frame.visible) {
          const center = vertices.reduce((sum, vertex) => sum.add(vertex), V3(0, 0, 0)).divideScalar(vertices.length);
          const clearance = Math.min(...vertices.map((vertex, index) => {
            const segment = new THREE.Line3(vertex, vertices[(index + 1) % vertices.length]);
            return segment.closestPointToPoint(center, true, V3(0, 0, 0)).distanceTo(center);
          }));
          if (clearance > .055) label(slice, name.replaceAll(' ', ''), center, { size: .16 });
        }
      });
      if (!frame.visible) {
        TER.V.forEach(([horizontal, vertical], index) => label(slice, 'ABC'[index], V3(horizontal * 1.1, vertical * 1.1, TER.z(temp) * 1.5), { size: .24 }));
        viewer.frame(V3(0, .43, TER.z(temp) * 1.5), 1.98);
      }
      viewer.dirty = true;
    }
    return { build, setSlice };
  }
  function secTern() {
    const S = $('#tn-T'), info = $('#tn-info'); let mode = 'surf', t = null, v = null;
    let terminal = true;
    const Tsl = () => +S.value;
    function text() {
      const Ts = Tsl();
      $('#tn-T-v').textContent = terminal ? `T* = ${(Ts / 1000).toFixed(3)}` : `${Ts} °C`;
      $('#tn-ab-key').style.display = terminal ? '' : 'none';
      $('#tn-eut-key').style.display = terminal ? 'none' : '';
      if (terminal) {
        const message = Ts < 300 ? tx('All solid. The solvus separates α and β from the α + β field.', '全部凝固。兩片固溶面把 α、β 單相區與 α + β 兩相區隔開。')
          : Ts === 300 || Ts === 620 ? tx('The three-phase triangle collapses onto a binary edge.', '三相三角形縮成二元邊上的一條線。')
          : Ts < 620 ? tx('The red triangle contains L + α + β. Its vertices give the three phase compositions at this temperature.', '紅色三角形內有 L + α + β 共存，三個頂點分別代表此溫度下三相的成分。')
          : Ts > 940 ? tx('The entire section is liquid.', '整個截面都是液相。')
          : tx('The three-phase field is absent. Follow the liquidus to find where freezing begins.', '這一層沒有三相區。沿液相面找出冷卻時開始凝固的成分。');
        info.innerHTML = `<p>${message}</p><p>${tx('Try T* = 0.460, then 0.200. Pale blue and pale green denote L + α and L + β.', '試著從 T* = 0.460 降到 0.200。切片上淺藍、淺綠分別代表 L + α、L + β。')}</p>`;
        return;
      }
      const { fraction } = TER.liquidRegion(Ts);
      const area = fraction < 0.001 ? '&lt; 0.1%' : fraction > 0.999 ? '&gt; 99.9%' : pct(fraction);
      const head = `<p>${tx(`A melts at ${TER.Tm[0]} °C, B at ${TER.Tm[1]} °C, C at ${TER.Tm[2]} °C; the ternary eutectic is at ${TER.TE.toFixed(1)} °C, ${Math.round(100 * TER.cE[0])}% A, ${Math.round(100 * TER.cE[1])}% B, ${Math.round(100 * TER.cE[2])}% C.`, `A 的熔點 ${TER.Tm[0]} °C、B ${TER.Tm[1]} °C、C ${TER.Tm[2]} °C；三元共晶在 ${TER.TE.toFixed(1)} °C，${Math.round(100 * TER.cE[0])}% A、${Math.round(100 * TER.cE[1])}% B、${Math.round(100 * TER.cE[2])}% C。`)}</p>`;
      let body;
      if (Ts > TER.Tm[0]) body = tx('Above every melting point: the whole slice is liquid.', '高於所有熔點：整個切片都是液體。');
      else if (Ts === TER.Tm[0]) body = tx('At the melting point of pure A, solid and liquid A can coexist at the A corner.', '剛好到達純 A 的熔點，在 A 頂點，固態 A 與液態 A 可以共存。');
      else if (Ts < TER.TE) body = tx('Below the ternary eutectic: every composition is solid, a mixture of A, B and C.', '低於三元共晶：所有成分都是固體，A、B、C 的混合。');
      else body = tx(`At ${Ts} °C the all-liquid region covers ${area} of the composition triangle. The red line traces the liquidus. Other colors identify the first solid to form on cooling.`, `在 ${Ts} °C，全液相區佔成分三角形的面積 ${area}。紅線是切片與液相面的交線，其他顏色標示冷卻時最先析出的固相。`);
      info.innerHTML = head + `<p>${body}</p>`;
    }
    if (GL) {
      v = new Viewer($('#v-tern'), { view: [0.4, -1, 0.95], label: () => tx('Ternary phase diagram prism with a movable isothermal slice', '可移動等溫切片的三元相圖三角柱') });
      v.rebuild = () => {
        t = terminal ? terminalScene(v) : ternaryScene(v, { slice: true });
        t.build(); t.setSlice(Tsl(), mode);
      };
      v.lazy(() => { orient(); v.rebuild(); });
    }
    function orient() {
      if (mode === 'sec') v.frame(V3(0, .43, TER.z(Tsl())), 2, [0, -.0001, 1]);
      else v.frame(V3(0, 0, terminal ? 1.1 : .7), 2.35, terminal ? [-.38, 1, .56] : [.4, -1, .95]);
    }
    seg($('#tn-model'), model => {
      terminal = model === 'ab';
      if (v && !v.init) { orient(); v.rebuild(); }
      text();
    });
    S.addEventListener('input', () => { if (t && !v.init) t.setSlice(Tsl(), mode); text(); });
    seg($('#tn-m'), m => { mode = m; if (t && !v.init) { orient(); t.setSlice(Tsl(), mode); } });
    text(); onLang(text);
  }

  /* =====================================================================
     05-1 Eutectic structures growing from a front
     ===================================================================== */
  function secEut() {
    const v = new Viewer($('#v-eut'), { view: [0.65, -1, 0.6], label: () => tx('A block of eutectic solid growing into the liquid, with α and β in lamellar, rod, globular or needle form', '共晶固體從液體中長出的方塊，α 與 β 呈層狀、棒狀、球狀或針狀') });
    let mode = 'lam', g, aBox, lBox, front, items = [];
    const cut = new THREE.Plane(V3(-1, 0, 0), 0);                       // keeps x < front: β appears only where the solid has grown
    const X0 = -2, X1 = 2, Wy = 1, Hz = 0.6;
    const box1 = new THREE.BoxGeometry(1, 1, 1); box1.userData.shared = true;
    function build() {
      v.clear(); g = new THREE.Group(); v.root.add(g); items = [];
      const r = rng(77);
      aBox = new THREE.Mesh(box1, mStd(COL.corner, { opacity: 0.55, rough: 0.5 })); aBox.renderOrder = 4; g.add(aBox);
      lBox = new THREE.Mesh(box1, mStd(COL.body, { opacity: 0.25 })); lBox.renderOrder = 5; g.add(lBox);
      front = new THREE.Mesh(box1, mStd(T.stage, { opacity: 0.35 })); front.renderOrder = 6; g.add(front);
      const mb = mStd(COL.face, { rough: 0.45, clip: [cut] });
      if (mode === 'lam') for (let y = -0.8; y <= 0.81; y += 0.4) { const m = new THREE.Mesh(box1, mb); m.userData = { kind: 'slab', y }; g.add(m); items.push(m); }
      if (mode === 'rod') for (let i = -3; i <= 3; i++) for (let j = -2; j <= 2; j++) { const y = i * 0.28 + (j % 2 ? 0.14 : 0), zq = j * 0.25; if (Math.abs(y) > 0.92 || Math.abs(zq) > 0.56) continue; const m = new THREE.Mesh(GEO.cyl, mb); m.userData = { kind: 'rod', y, z: zq }; g.add(m); items.push(m); }
      if (mode === 'glob') for (let i = 0; i < 70; i++) { const m = new THREE.Mesh(GEO.sphere, mb), s = 0.06 + 0.05 * r(); m.scale.setScalar(s); m.position.set(lerp(X0 + 0.1, X1 - 0.1, r()), lerp(-0.95, 0.95, r()), lerp(-0.56, 0.56, r())); m.userData = { kind: 'pt', s }; g.add(m); items.push(m); }
      if (mode === 'acic') for (let i = 0; i < 60; i++) { const m = new THREE.Mesh(GEO.cyl, mb), L = 0.35 + 0.3 * r(); m.scale.set(0.025, L, 0.025); m.position.set(lerp(X0 + 0.2, X1 - 0.2, r()), lerp(-0.9, 0.9, r()), lerp(-0.5, 0.5, r())); m.quaternion.setFromUnitVectors(UP, V3(r() - 0.5, r() - 0.5, r() - 0.5).normalize()); m.userData = { kind: 'pt', s: L / 2 }; g.add(m); items.push(m); }
      arrow(g, V3(X1 + 0.3, 0, Hz + 0.25), V3(X1 + 1.1, 0, Hz + 0.25), 0.035, T.hi);
      upd();
    }
    function upd() {
      if (!aBox) return;
      const xf = lerp(X0 + 0.25, X1, smooth(0, 0.92, st.u)), len = xf - X0;
      aBox.scale.set(len, 2 * Wy, 2 * Hz); aBox.position.set(X0 + len / 2, 0, 0);
      lBox.visible = X1 - xf > 0.01; lBox.scale.set(Math.max(0.001, X1 - xf), 2 * Wy, 2 * Hz); lBox.position.set((xf + X1) / 2, 0, 0);
      front.scale.set(0.01, 2 * Wy + 0.02, 2 * Hz + 0.02); front.position.set(xf, 0, 0); front.visible = X1 - xf > 0.01;
      front.material.opacity = 0.35 * clamp((X1 - xf) / 0.25, 0, 1); cut.constant = xf;
      items.forEach(m => {
        const d = m.userData;
        if (d.kind === 'slab') { m.scale.set(len, 0.16, 2 * Hz + 0.012); m.position.set(X0 + len / 2, d.y, 0); }
        else if (d.kind === 'rod') { m.scale.set(0.065, len, 0.065); m.rotation.set(0, 0, Math.PI / 2); m.position.set(X0 + len / 2, d.y, d.z); }
      });
      v.dirty = true;
    }
    const st = timeline(v, { play: '#eu-play', u: '#eu-u' }, () => 7, () => { upd(); });
    const TXT = {
      lam: ['Lamellar: alternating plates of α and β. On the top surface they show as stripes. Pb–Sn grows this way.', '層狀：α 和 β 的薄片交替排列，在上表面看起來是條紋。Pb–Sn 就是這樣長。'],
      rod: ['Rodlike: β grows as parallel rods in an α matrix. The end face shows dots, the side faces stripes. Favoured when one phase is a small fraction.', '棒狀：β 在 α 基地裡長成平行的棒子。端面看到一顆顆的點，側面是條紋。一相比例很小時容易出現。'],
      glob: ['Globular: β as small, roughly spherical particles. Interfacial energy wins: a sphere has the least area for its volume.', '球狀：β 是小小的、接近球形的顆粒。界面能勝出：同樣體積下，球的面積最小。'],
      acic: ['Acicular: β as needles in random directions. Strain energy from the lattice mismatch wins over interfacial energy.', '針狀：β 是方向雜亂的針。晶格不匹配的應變能勝過界面能。']
    };
    const leg = () => { $('#eu-legend').innerHTML = `<span><i class="sq" style="background:var(--c-corner)"></i>${tx('Solid α (matrix)', '固相 α（基地）')}</span><span><i class="sq" style="background:var(--c-face)"></i>${tx('Solid β', '固相 β')}</span><span><i class="sq" style="background:var(--c-body)"></i>${tx('Liquid', '液體')}</span><span><i style="background:var(--hi)"></i>${tx('Growth direction', '成長方向')}</span>`; };
    const text = () => { $('#eu-info').innerHTML = `<p>${tx(...TXT[mode])}</p>`; leg(); };
    v.rebuild = build;
    seg($('#eu-m'), m => { mode = m; if (!v.init) build(); text(); });
    onLang(() => { if (!v.init) build(); text(); });
    text();
    v.lazy(() => { build(); v.frame(V3(0.4, 0, 0.1), 3.05); });
  }

  /* =====================================================================
     05-2 Precipitate shape: E(c/a) and total energy
     ===================================================================== */
  const Ecurve = y => (y <= 1 ? 1 - (1 - y) ** 2.36 : 0.75 + 0.25 / (1 + ((y - 1) / 0.9) ** 2));
  function areaUnitV(y) { // spheroid of unit volume with axes a, a, c = y·a
    const a = Math.cbrt(3 / (4 * Math.PI * y)), c = y * a;
    if (Math.abs(y - 1) < 1e-6) return 4 * Math.PI * a * a;
    if (y < 1) { const e = Math.sqrt(1 - y * y); return 2 * Math.PI * a * a * (1 + (1 - e * e) / e * Math.atanh(e)); }
    const e = Math.sqrt(1 - 1 / (y * y)); return 2 * Math.PI * a * a * (1 + c / (a * e) * Math.asin(e));
  }
  function secPpt() {
    const yS = $('#pp-y'), sS = $('#pp-s'), eS = $('#pp-e'), info = $('#pp-info');
    const RC = areaUnitV(1);                                          // R at which strain = interface for a sphere: r = r_crit
    const mis = () => +eS.value / 1.5;                                // misfit relative to the 1.5% reference
    const rN = () => 0.4 * 10 ** (+sS.value / 50) / RC;               // size r, in units of r_crit at the reference misfit
    const Rk = () => rN() * RC * mis() ** 2;                          // strain / interface ratio: grows with r and with ε²
    const G = (y, R) => R * Ecurve(y) + areaUnitV(y);                 // per γV^(2/3), unit volume
    const shapes = Array.from({ length: 521 }, (_, index) => (index - 260) / 200);
    const best = ratio => shapes.reduce((lowest, value) => G(10 ** value, ratio) < G(10 ** lowest, ratio) ? value : lowest, 0);
    let mesh = null, ghost = null, v = null, ga = null;
    let logarithmic = false, factor = false;
    function legend(ctx, width, sizePlot) {
      const labels = sizePlot ? [tx('Interface ∝ r²', '界面能 ∝ r²'), tx('Strain ∝ ε²r³', '應變能 ∝ ε²r³'), tx('Total', '總和')]
        : [tx('Interface', '界面能'), tx('Strain', '應變能'), tx('Total', '總和')];
      ctx.font = FONT(600, 10); ctx.textAlign = 'center';
      labels.forEach((label, index) => {
        ctx.fillStyle = [COL.corner, COL.face, COL.body][index];
        ctx.fillText(label, width * [0.22, 0.56, 0.86][index], 14);
      });
    }
    function curve(ctx, frame, samples, energy, color, dashed = false) {
      ctx.save(); ctx.strokeStyle = color; ctx.lineWidth = 2;
      if (dashed) ctx.setLineDash([5, 3]);
      ctx.beginPath();
      samples.forEach((value, index) => {
        const px = frame.X(value), py = frame.Y(energy(value));
        if (index) ctx.lineTo(px, py); else ctx.moveTo(px, py);
      });
      ctx.stroke(); ctx.restore();
    }
    function marker(ctx, box, column, color, dashed = false) {
      ctx.save(); ctx.strokeStyle = color; ctx.lineWidth = 1.5;
      if (dashed) ctx.setLineDash([3, 3]);
      ctx.beginPath(); ctx.moveTo(column, box[1]); ctx.lineTo(column, box[3]); ctx.stroke(); ctx.restore();
    }
    const levels = maximum => [0, maximum / 2, maximum].map(value => [value, String(+value.toPrecision(3))]);
    const drawSize = canvas2d($('#pp-cv'), (ctx, width, height) => {
      blank(ctx, width, height); legend(ctx, width, true);
      const box = [52, 26, width - 18, height - 36], weight = mis() ** 2;
      const limit = Math.max(2, Math.ceil(rN() * 1.15));
      const maximum = limit ** 2 + weight * limit ** 3;
      const range = logarithmic ? [-1.3, 1] : [0, limit];
      const frame = frame2d(ctx, box, range, logarithmic ? [-4, 4] : [0, maximum], {
        xt: logarithmic ? [[-1, '0.1'], [0, '1'], [1, '10']] : levels(limit),
        yt: logarithmic ? [[-4, '10⁻⁴'], [-2, '10⁻²'], [0, '1'], [2, '10²'], [4, '10⁴']] : levels(maximum),
        xl: tx('Sphere radius r (relative)', '球半徑 r（相對值）'), yl: tx('Energy', '能量'), ylOff: 40
      });
      const samples = Array.from({ length: 181 }, (_, index) => lerp(range[0], range[1], index / 180));
      const scale = value => logarithmic ? Math.log10(value) : value;
      const radius = value => logarithmic ? 10 ** value : value;
      ctx.save(); ctx.beginPath(); ctx.rect(box[0], box[1], box[2] - box[0], box[3] - box[1]); ctx.clip();
      curve(ctx, frame, samples, value => scale(radius(value) ** 2), COL.corner);
      if (weight || !logarithmic) curve(ctx, frame, samples, value => scale(weight * radius(value) ** 3), COL.face);
      curve(ctx, frame, samples, value => scale(radius(value) ** 2 + weight * radius(value) ** 3), COL.body, true);
      marker(ctx, box, frame.X(scale(rN())), T.hi);
      ctx.restore();
      if (weight && scale(1 / weight) <= range[1]) {
        const position = frame.X(scale(1 / weight));
        marker(ctx, box, position, T.muted, true);
        ctx.font = FONT(600, 10); ctx.fillStyle = T.muted; ctx.textAlign = 'center';
        plotText(ctx, tx('Equal energies', '兩項相等'), clamp(position, box[0] + 39, box[2] - 39), box[1] + 12);
      }
    });
    const drawShape = canvas2d($('#pp-shape'), (ctx, width, height) => {
      blank(ctx, width, height);
      const ratio = Rk(), current = +yS.value, minimum = best(ratio);
      const box = [52, 34, width - 18, height - 36];
      const total = value => G(10 ** value, ratio) / RC;
      const maximum = factor ? 1 : Math.max(...shapes.map(total)) * 1.05;
      const frame = frame2d(ctx, box, [-1.3, 1.3], [0, maximum], {
        xt: [[-1, '0.1'], [Math.log10(0.3), '0.3'], [0, '1'], [Math.log10(3), '3'], [1, '10']], yt: levels(maximum),
        xl: tx('c/a (log scale)', 'c/a（對數刻度）'), yl: factor ? 'E(c/a)' : tx('Relative energy', '相對能量'), ylOff: 40
      });
      ctx.textAlign = 'center'; ctx.font = FONT(600, 10); ctx.fillStyle = T.muted;
      if (factor) {
        ctx.fillText(tx('Strain-energy shape factor', '應變能形狀因子'), width / 2, 13);
        curve(ctx, frame, shapes, value => Ecurve(10 ** value), COL.face);
      } else {
        legend(ctx, width, false);
        curve(ctx, frame, shapes, value => areaUnitV(10 ** value) / RC, COL.corner);
        curve(ctx, frame, shapes, value => ratio * Ecurve(10 ** value) / RC, COL.face);
        curve(ctx, frame, shapes, total, COL.body, true);
      }
      ctx.fillStyle = T.muted; ctx.font = FONT(500, 10);
      [tx('Disc', '圓盤'), tx('Sphere', '球'), tx('Needle', '針')].forEach((label, index) => ctx.fillText(label, frame.X(index - 1), 28));
      marker(ctx, box, frame.X(current), T.hi);
      ctx.fillStyle = T.hi; ctx.beginPath(); ctx.arc(frame.X(current), frame.Y(factor ? Ecurve(10 ** current) : total(current)), 3.5, 0, 7); ctx.fill();
      if (!factor) {
        ctx.strokeStyle = COL.body; ctx.lineWidth = 3; ctx.beginPath(); ctx.arc(frame.X(minimum), frame.Y(total(minimum)), 5.5, 0, 7); ctx.stroke();
      }
    });
    const draw = () => { drawSize(); drawShape(); };
    seg($('#pp-scale'), value => { logarithmic = value === 'log'; drawSize(); });
    seg($('#pp-mode'), value => { factor = value === 'factor'; drawShape(); });
    function upd3() {
      if (!mesh) return;
      const y = 10 ** +yS.value, a = Math.cbrt(1 / y), c = y * a;
      const k = (0.56 + 0.56 * +sS.value / 100) / Math.max(1, Math.max(a, c) / 1.32);
      mesh.scale.set(a * k, a * k, c * k); ghost.scale.setScalar(k);
      clearGroup(ga);
      arrow(ga, V3(0, 0, 0), V3(a * k + 0.05, 0, 0), 0.018, T.ink); arrow(ga, V3(0, 0, 0), V3(0, 0, c * k + 0.05), 0.018, T.ink);
      label(ga, 'a', V3(a * k + 0.2, 0, 0.08), { size: 0.18 }); label(ga, 'c', V3(0.08, 0, c * k + 0.22), { size: 0.18 });
      v.dirty = true;
    }
    function text() {
      const y = 10 ** +yS.value, R = Rk(), yb = 10 ** best(R), rr = R / RC;
      $('#pp-y-v').textContent = y.toFixed(2);
      $('#pp-s-v').textContent = `r = ${rN().toFixed(3)}`;
      $('#pp-e-v').textContent = (+eS.value).toFixed(1) + '%';
      const shape = q => (q < 0.7 ? tx('a flattened disc (plate)', '扁平的圓盤（片狀）') : q > 1.4 ? tx('an elongated needle', '細長的針') : tx('close to a sphere', '接近球形'));
      const Es = R * Ecurve(y), As = areaUnitV(y);
      const result = tx(`Lowest energy in range at c/a ≈ ${yb.toFixed(2)} (${shape(yb)}).`, `範圍內總能量最低時，c/a ≈ ${yb.toFixed(2)}，呈${shape(yb)}。`);
      const explanation = R === 0 ? tx('Zero misfit leaves only interfacial energy. The sphere has the least area.', '零錯配時只剩界面能，球形的表面積最小。')
        : tx('For a sphere the two energies are equal at r / r<sub>crit</sub> = 1.', '球形的兩項能量在 r / r<sub>crit</sub> = 1 時相等。');
      info.innerHTML = `<table><tbody><tr><th>E(c/a)</th><td class="num">${Ecurve(y).toFixed(2)}</td></tr><tr><th>${tx('Strain share of ΔG', '應變能佔 ΔG')}</th><td class="num">${pct(Es / (Es + As))}</td></tr><tr><th>r / r<sub>crit</sub></th><td class="num">${R > 0 ? rr.toFixed(2) : '—'}</td></tr></tbody></table><p><b>${result}</b> ${explanation}</p>`;
    }
    // Jump to the minimum: ease the shape there over 0.6 s; touching a slider stops the move.
    let tw = 0, followMinimum = false;
    const showEnergy = () => { factor = false; setSeg($('#pp-mode'), 'energy'); };
    seg($('#pp-demo'), value => {
      tw++;
      showEnergy();
      sS.value = value === 'small' ? 10 : 70;
      eS.value = value === 'zero' ? 0 : 1.5;
      yS.value = best(Rk());
      followMinimum = true;
      draw(); upd3(); text();
    });
    $('#pp-min').addEventListener('click', () => {
      followMinimum = true;
      showEnergy();
      const y0 = +yS.value, y1 = best(Rk()), id = ++tw;
      if (REDUCED || Math.abs(y1 - y0) < 0.005) { yS.value = y1; draw(); upd3(); text(); return; }
      const t0 = performance.now();
      const step = now => { if (id !== tw) return; const k = smooth(0, 1, (now - t0) / 600); yS.value = (y0 + (y1 - y0) * k).toFixed(3); draw(); upd3(); text(); if (k < 1) requestAnimationFrame(step); };
      requestAnimationFrame(step);
    });
    [yS, sS, eS].forEach(slider => slider.addEventListener('input', () => {
      tw++;
      setSeg($('#pp-demo'), '');
      if (slider === yS) followMinimum = false;
      else if (followMinimum) yS.value = best(Rk());
      draw(); upd3(); text();
    }));
    if (GL) {
      v = new Viewer($('#v-ppt'), { view: [0.8, -1, 0.5], label: () => tx('A precipitate drawn as a spheroid whose aspect ratio follows the slider; the faint sphere has the same volume', '依滑桿改變長寬比的旋轉橢球析出物；淡色的球體積相同') });
      v.rebuild = () => { v.clear(); mesh = new THREE.Mesh(GEO.sphere, mStd(COL.face, { rough: 0.4 })); v.root.add(mesh); ghost = new THREE.Mesh(GEO.sphere, mStd(T.muted, { opacity: 0.14 })); ghost.renderOrder = 3; v.root.add(ghost); ga = new THREE.Group(); v.root.add(ga); upd3(); };
      v.lazy(() => { v.rebuild(); v.frame(V3(0, 0, 0), 1.9); });
    }
    text(); onLang(() => { text(); if (v && !v.init) upd3(); });
    return () => draw();
  }

  /* =====================================================================
     06-1 Peritectic encasement (3D cutaway)
     ===================================================================== */
  function secEnc() {
    const v = new Viewer($('#v-enc'), { view: [0.35, -1, 0.45], label: () => tx('An α particle cut open in the liquid, with a β shell growing around it and atoms diffusing through the shell', '液體中剖開的 α 顆粒，外面長出 β 殼，原子穿過殼擴散') });
    let mode = 'fast', g, dyn, dB, dA;
    const RL = 1.75, r0 = 0.85;
    const radii = u => mode === 'eq' ? [r0 * (1 - smooth(0.08, 0.95, u)), r0 + 0.5 * smooth(0.04, 0.95, u)] : [r0 - 0.24 * smooth(0.08, 0.55, u), r0 + 0.24 * smooth(0.04, 0.55, u)];
    const R = rng(9), PB = Array.from({ length: 26 }, () => ({ ph: (R() - 0.5) * Math.PI * 0.45, th: 0.3 + 2.5 * R(), o: R() })), PA = Array.from({ length: 18 }, () => ({ ph: (R() - 0.5) * Math.PI * 0.45, th: 0.3 + 2.5 * R(), o: R() }));
    function build() {
      v.clear(); g = new THREE.Group(); g.rotation.x = Math.PI / 2; v.root.add(g);
      dyn = new THREE.Group(); g.add(dyn);
      dB = dots(g, PB.length, 0.045, T.hi); dA = dots(g, PA.length, 0.045, COL.plane);
      upd();
    }
    function upd() {
      if (!dyn) return; clearGroup(dyn);
      const u = st.u, [ra, rb] = radii(u);
      const liqM = mStd(COL.body, { opacity: 0.22 }); liqM.depthWrite = false;
      revolve(dyn, shellProf(rb + 0.002, RL), liqM); dyn.children.forEach(c => (c.renderOrder = 6));
      // Inner layers are pushed back in depth: when the shell is thin their spheres nearly coincide with the outer one and would z-fight.
      const back = (m, k) => Object.assign(m, { polygonOffset: true, polygonOffsetFactor: k, polygonOffsetUnits: 4 * k });
      if (mode === 'fast' && rb - ra > 0.06) { revolve(dyn, shellProf(ra, (ra + rb) / 2), back(mStd(tint(COL.face, T.ink, 0.25)), 1)); revolve(dyn, shellProf((ra + rb) / 2, rb), mStd(COL.face)); }
      else if (rb - ra > 0.005) revolve(dyn, shellProf(ra, rb), mStd(COL.face));
      if (ra > 0.01) {
        // Cored α as non-overlapping layers: nested full balls would share the wedge cut faces and z-fight.
        if (mode === 'fast') [[0.66, 1, 0.5], [0.33, 0.66, 0.25], [0, 0.33, 0]].forEach(([s0, s1, k]) => revolve(dyn, shellProf(ra * s0, ra * s1), back(mStd(tint(COL.corner, '#16307A', k)), 2 + s0)));
        else revolve(dyn, ball(ra), back(mStd(COL.corner), 2));
      }
      // atoms in the open wedge: B inward from the liquid, A outward from α
      // Distance travelled = ∫ speed du, so slowing down never runs the atoms backwards.
      const ph = 4.8 * (mode === 'fast' ? u - smoothInt(0.3, 0.55, u) : u);
      const sc = mode === 'eq' ? 1 - smooth(0.84, 0.93, u) : 1 - smooth(0.4, 0.55, u);
      const active = ra > 0.01 && sc > 0.02;
      const put = (m, list, from, to) => { let n = 0; list.forEach(p => { if (!active) return; const q = (ph + p.o) % 1, r = lerp(from, to, q); m.put(n++, r * Math.sin(p.th) * Math.sin(p.ph), r * Math.cos(p.th), r * Math.sin(p.th) * Math.cos(p.ph), sc); }); m.done(n); };
      put(dB, PB, RL * 0.95, ra + 0.03); put(dA, PA, Math.max(ra * 0.7, 0.05), rb + 0.12);
      v.dirty = true;
    }
    const st = timeline(v, { play: '#en-play', u: '#en-u' }, () => 10, () => { upd(); text(); });
    function text() {
      const u = st.u, [ra] = radii(u);
      const s = mode === 'eq'
        ? (u < 0.1 ? tx('Pt–55 wt% Ag, just above 1186 °C. An α grain sits in the liquid.', 'Pt–55 wt% Ag 在 1186 °C 正上方，液相中有 α 晶粒。') : ra > 0.02 ? tx('β forms where L touches α. Atoms diffuse through the shell as the α core shrinks.', 'β 在液相與 α 接觸處生成。原子穿過 β 殼擴散，α 核逐漸縮小。') : tx('At 55 wt% Ag the α core is consumed and liquid remains around β. At 25 wt% Ag, liquid runs out first and some α remains.', '55 wt% Ag 的 α 核耗盡後，β 周圍還有液相。換成 25 wt% Ag，液相先耗盡，仍有 α 核。'))
        : (u < 0.1 ? tx('One α particle in the liquid, just above the peritectic temperature.', '包晶溫度正上方，液相中的一顆 α 顆粒。') : u < 0.55 ? tx('β forms as a shell around the α particle. Every further atom must cross the shell, so the reaction slows as the shell thickens.', 'β 在 α 顆粒外面形成一層殼。之後每個原子都得穿過殼，殼越厚反應越慢。') : tx('Cooled too fast for diffusion through β: the reaction stalls. A cored α core is left inside cored β, the encasement seen in cast Ag–Pt.', '冷得太快，來不及穿過 β 擴散：反應停住。留下有偏析的 α 核包在有偏析的 β 裡，就是鑄造 Ag–Pt 看到的包覆組織。'));
      $('#en-info').innerHTML = `<p>${s}</p>`;
    }
    v.rebuild = build;
    seg($('#en-m'), m => { mode = m; st.unhold(); st.u = 0; upd(); text(); st.sync(); });
    text(); onLang(text);
    v.lazy(() => { build(); v.frame(V3(0, 0, 0), 1.95); });
  }

  /* =====================================================================
     09 Quiz
     ===================================================================== */
  let QUIZ; dataset(() => { QUIZ = [
    { q: tx('How many degrees of freedom does a binary alloy have at its eutectic point, at 1 atm?', '二元合金在 1 atm 下，共晶點有幾個自由度？'), o: [tx('0', '0'), tx('1', '1'), tx('2', '2'), tx('3', '3')], a: 0, e: tx('Three phases (L, α, β), two components, pressure fixed: F = C − P + 1 = 2 − 3 + 1 = 0. Temperature and every composition are fixed.', '三相（L、α、β）、兩個組元、壓力固定：F = C − P + 1 = 2 − 3 + 1 = 0。溫度和每一相的成分都固定。') },
    { q: tx('What does the cooling curve of a Cu–50 wt% Ni alloy look like?', 'Cu–50 wt% Ni 合金的冷卻曲線長什麼樣子？'), o: [tx('Two changes of slope and no flat part', '斜率改變兩次，沒有平台'), tx('One flat arrest at a single temperature', '在單一溫度有一段平的停滯'), tx('One change of slope and no flat part', '斜率改變一次，沒有平台'), tx('Two flat arrests at two temperatures', '在兩個溫度各有一段平台')], a: 0, e: tx('An isomorphous alloy freezes over a range: the curve flattens at the liquidus and steepens at the solidus. A flat arrest belongs to a pure metal, or to an invariant reaction.', '全率固溶合金在一段溫度範圍內凝固：曲線在液相線變平緩、在固相線變陡。平台屬於純金屬，或不變反應。') },
    { q: tx('70 wt% Ni–Cu at 1350 °C: the tie line ends at 62 (liquid) and 74 wt% Ni (solid). How much liquid?', '70 wt% Ni–Cu 在 1350 °C：連結線兩端是 62（液體）和 74 wt% Ni（固體）。液體有多少？'), o: [tx('33.3%', '33.3%'), tx('66.7%', '66.7%'), tx('62.0%', '62.0%'), tx('74.0%', '74.0%')], a: 0, e: tx('\\(X_L = \\dfrac{w_S - w_0}{w_S - w_L} = \\dfrac{74 - 70}{74 - 62} = 33.3\\%\\). 66.7% is the solid: the near arm was used. 62 and 74 are the compositions, not the amounts.', '\\(X_L = \\dfrac{w_S - w_0}{w_S - w_L} = \\dfrac{74 - 70}{74 - 62} = 33.3\\%\\)。66.7% 是固體：用錯了臂。62 和 74 是成分，不是量。') },
    { q: tx('In the L + α field, where do you read the composition of the liquid?', '在 L + α 區，液體的成分從哪裡讀？'), o: [tx('Where the tie line meets the liquidus', '連結線碰到液相線的地方'), tx('Where the tie line meets the solidus', '連結線碰到固相線的地方'), tx('At the alloy\'s own composition w₀', '合金本身的成分 w₀'), tx('Halfway along the tie line', '連結線的正中間')], a: 0, e: tx('Each end of the horizontal tie line is the composition of the phase on that side. The alloy composition w₀ sets only the fulcrum of the lever.', '水平連結線的兩端，就是兩側各相的成分。合金成分 w₀ 只決定槓桿的支點。') },
    { q: tx('Using Problem 8.49\'s data (structure and radius), which pair cannot be completely soluble?', '用習題 8.49 的數據（結構與半徑），哪一對不可能完全互溶？'), o: [tx('Ag–Pb, both FCC, radii 21% apart', 'Ag–Pb，都是 FCC，半徑差 21%'), tx('Cu–Ni, both FCC, radii 2% apart', 'Cu–Ni，都是 FCC，半徑差 2%'), tx('Mo–W, both BCC, radii 1% apart', 'Mo–W，都是 BCC，半徑差 1%'), tx('Ag–Au, both FCC, radii 0% apart', 'Ag–Au，都是 FCC，半徑差 0%')], a: 0, e: tx('Hume-Rothery\'s size rule allows at most about 15%: \\(\\dfrac{0.175 - 0.144}{0.144} = 21.5\\%\\). The other three pairs match in structure and size.', 'Hume-Rothery 的尺寸規則最多容許約 15%：\\(\\dfrac{0.175 - 0.144}{0.144} = 21.5\\%\\)。另外三對結構和尺寸都相符。') },
    { q: tx('Al is trivalent and Cu monovalent, both FCC. What does the relative valency effect predict?', 'Al 是三價、Cu 是一價，兩者都是 FCC。相對價數效應預測什麼？'), o: [tx('Cu dissolves far more Al than Al dissolves Cu', 'Cu 溶 Al 遠多於 Al 溶 Cu'), tx('Al dissolves far more Cu than Cu dissolves Al', 'Al 溶 Cu 遠多於 Cu 溶 Al'), tx('Each dissolves the other at every composition', '兩者在所有成分都互溶'), tx('Neither dissolves any of the other at all', '兩者完全不互溶')], a: 0, e: tx('A low-valency solvent takes a high-valency solute more easily: Al³⁺ brings extra electrons the Cu lattice can hold, so Cu dissolves about 19 at% Al, while Al dissolves only about 0.04 at% Cu (slide p. 10). Complete solubility would need equal valency.', '低價溶劑比較容易溶高價溶質：Al³⁺ 帶來多的電子，Cu 晶格容納得下，所以 Cu 能溶約 19 at% 的 Al；Al 卻只能溶約 0.04 at% 的 Cu（投影片第 10 頁）。要完全互溶，價數必須相同。') },
    { q: tx('A 70 Ni–30 Cu alloy is cast and cooled fast. What is the centre of each grain like?', '70 Ni–30 Cu 合金鑄造後快速冷卻。每顆晶粒的中心是什麼樣子？'), o: [tx('Richer in Ni than the grain edges', '比晶粒邊緣富含 Ni'), tx('Richer in Cu than the grain edges', '比晶粒邊緣富含 Cu'), tx('The same as the grain edges', '和晶粒邊緣一樣'), tx('Still liquid after the edges freeze', '邊緣凝固後仍是液體')], a: 0, e: tx('The first solid is close to the solidus at the liquidus temperature, Ni-rich; without diffusion it keeps that composition, and later layers hold more Cu. That is coring.', '最先凝固的固體成分接近液相線溫度時的固相線，富 Ni；不擴散，它就一直保持這個成分，後來的層 Cu 越來越多。這就是偏析。') },
    { q: tx('What limits the homogenization temperature of a cored casting?', '有偏析的鑄件，均質化溫度受什麼限制？'), o: [tx('The melting point of the Cu-rich grain edges', '富 Cu 晶粒邊緣的熔點'), tx('The equilibrium solidus of the alloy', '合金的平衡固相線'), tx('The liquidus temperature of the alloy', '合金的液相線溫度'), tx('The recrystallization temperature', '再結晶溫度')], a: 0, e: tx('The Cu-rich edges have a lower local solidus than the alloy as a whole. Exceed it and they melt first, giving liquation along the grain boundaries.', '富 Cu 的邊緣，局部固相線比整個合金低。超過它，邊緣先熔，在晶界造成局部熔化。') },
    { q: tx('Pb–40 wt% Sn just above 183 °C (α 19.2%, L 61.9% Sn). How much proeutectic α?', 'Pb–40 wt% Sn，剛好在 183 °C 之上（α 19.2%、L 61.9% Sn）。初晶 α 有多少？'), o: [tx('51%', '51%'), tx('49%', '49%'), tx('40%', '40%'), tx('19%', '19%')], a: 0, e: tx('\\(X_\\alpha = \\dfrac{61.9 - 40}{61.9 - 19.2} = 51.3\\%\\). The 49% of liquid left becomes the eutectic at 183 °C, so the proeutectic α stays 51%.', '\\(X_\\alpha = \\dfrac{61.9 - 40}{61.9 - 19.2} = 51.3\\%\\)。剩下 49% 的液體在 183 °C 變成共晶組織，所以初晶 α 維持 51%。') },
    { q: tx('A Pb–Sn alloy at 50 °C is 60 wt% α (2% Sn) and 40 wt% β (100% Sn). What is its overall Sn content?', '某 Pb–Sn 合金在 50 °C 是 60 wt% α（2% Sn）和 40 wt% β（100% Sn）。整體 Sn 含量是多少？'), o: [tx('41.2 wt% Sn', '41.2 wt% Sn'), tx('58.8 wt% Sn', '58.8 wt% Sn'), tx('60.8 wt% Sn', '60.8 wt% Sn'), tx('40.0 wt% Sn', '40.0 wt% Sn')], a: 0, e: tx('A mass balance: \\(w_0 = 0.6 \\times 2 + 0.4 \\times 100 = 41.2\\). 58.8% is the lead; 60.8% swaps the two phases; 40% reads the amount of β as a composition (Exercise Problem 26).', '質量守恆：\\(w_0 = 0.6 \\times 2 + 0.4 \\times 100 = 41.2\\)。58.8% 是鉛；60.8% 把兩相對調了；40% 把 β 的量當成成分（習題 26）。') },
    { q: tx('Pt–42.4 wt% Ag just below 1186 °C contains', 'Pt–42.4 wt% Ag 剛好在 1186 °C 之下，含有'), o: [tx('β only, 100%', '只有 β，100%'), tx('57% liquid and 43% α', '57% 液體和 43% α'), tx('74% liquid and 26% α', '74% 液體和 26% α'), tx('α and β in equal amounts', '等量的 α 和 β')], a: 0, e: tx('42.4% Ag is the peritectic composition: L + α → β uses up both reactants exactly. 57/43 is just above 1186 °C, 74/26 at 1400 °C.', '42.4% Ag 正是包晶成分：L + α → β 剛好把兩個反應物用完。57/43 是 1186 °C 正上方，74/26 是 1400 °C。') },
    { q: tx('Why does a rapidly cooled peritectic alloy keep α cores?', '快速冷卻的包晶合金為什麼會留下 α 核？'), o: [tx('β forms a shell that the atoms must diffuse through', 'β 形成殼，原子必須穿過它擴散'), tx('β nucleates only far away from the α particles', 'β 只在遠離 α 顆粒的地方成核'), tx('The liquid freezes before reaching the peritectic', '液體在到達包晶溫度前就凝固了'), tx('The α dissolves into the liquid too quickly', 'α 溶進液體的速度太快')], a: 0, e: tx('The reaction needs L and α in contact, so β grows exactly at their interface and then separates them. Further reaction needs diffusion through solid β, which is slow. This is encasement.', '反應需要 L 和 α 接觸，所以 β 正好長在它們的界面上，接著把兩者隔開。再反應就得靠穿過固體 β 的擴散，很慢，這就是包覆。') },
    { q: tx('Cu–70 wt% Pb at 955 °C − ΔT (α ≈ 0% Pb, L₂ 87% Pb). How much α?', 'Cu–70 wt% Pb 在 955 °C − ΔT（α ≈ 0% Pb、L₂ 87% Pb）。α 有多少？'), o: [tx('19.5%', '19.5%'), tx('80.5%', '80.5%'), tx('66.7%', '66.7%'), tx('30.0%', '30.0%')], a: 0, e: tx('\\(X_\\alpha = \\dfrac{87 - 70}{87 - 0} = 19.5\\%\\). 80.5% is the L₂; 66.7% is L₂ above the monotectic, inside the L₁ + L₂ dome; 30% is the α at 200 °C (Exercise Problem 32).', '\\(X_\\alpha = \\dfrac{87 - 70}{87 - 0} = 19.5\\%\\)。80.5% 是 L₂；66.7% 是偏晶線上方、L₁ + L₂ 圓頂裡的 L₂；30% 是 200 °C 的 α（習題 32）。') },
    { q: tx('Which reaction is α + L → β on cooling?', '冷卻時 α + L → β 是哪一種反應？'), o: [tx('Peritectic', '包晶'), tx('Eutectic', '共晶'), tx('Monotectic', '偏晶'), tx('Peritectoid', '包析')], a: 0, e: tx('Two phases, one of them liquid, combine into one solid: peritectic. Eutectic and monotectic split one phase into two; a peritectoid combines two solids.', '兩相（其中一相是液體）合成一個固相：包晶。共晶和偏晶是一相分成兩相；包析是兩個固相合成一相。') },
    { q: tx('MgNi₂ melts congruently. That means', 'MgNi₂ 一致熔融。這代表'), o: [tx('it melts to a liquid of the same composition', '它熔成同成分的液體'), tx('it decomposes into Mg₂Ni and a liquid', '它分解成 Mg₂Ni 和液體'), tx('it melts over a range of temperatures', '它在一段溫度範圍內熔化'), tx('it dissolves into Ni before it melts', '它在熔化前就溶進 Ni 裡')], a: 0, e: tx('Congruent: solid → liquid of the same composition, at a peak of the liquidus, like a pure metal (1147 °C). Mg₂Ni is the incongruent one: Mg₂Ni → MgNi₂ + L at 760 °C.', '一致熔融：固體 → 同成分的液體，在液相線的頂點，像純金屬一樣（1147 °C）。不一致熔融的是 Mg₂Ni：760 °C 時 Mg₂Ni → MgNi₂ + L。') },
    { q: tx('On a composition triangle, which grid lines give the % of A?', '在成分三角形上，哪一組格線讀出 A 的百分比？'), o: [tx('Lines parallel to the side opposite corner A', '平行於 A 角對邊的線'), tx('Lines parallel to a side that touches corner A', '平行於通過 A 角某一邊的線'), tx('Lines that radiate out from corner A', '從 A 角放射出去的線'), tx('Lines parallel to the base whatever the corner', '不管哪個角，都是平行於底邊的線')], a: 0, e: tx('The side opposite A is 0% A and corner A is 100%. Lines parallel to that side are lines of constant A; their position along the perpendicular from A gives the percentage.', 'A 的對邊是 0% A，A 角是 100%。平行於那條邊的線是 A 含量相同的線；它們在 A 的垂線上的位置就是百分比。') },
    { q: tx('As a coherent precipitate grows, why does it tend to change from a sphere to a plate?', '共格析出物長大時，為什麼傾向從球形變成片狀？'), o: [tx('Strain energy scales with volume; interface energy per volume falls', '應變能隨體積增加；每單位體積的界面能下降'), tx('Interface energy grows faster than strain energy', '界面能長得比應變能快'), tx('A plate has less interface area than a sphere', '片狀的界面面積比球小'), tx('A larger particle loses its lattice mismatch', '顆粒變大就失去晶格不匹配')], a: 0, e: tx('\\(\\Delta G_\\varepsilon = 6\\mu\\varepsilon^2E(c/a)\\) per volume does not shrink with size, but \\(\\gamma A/V\\) does. Once strain dominates, a low E(c/a), the flat disc, wins even though it has more area.', '每單位體積的 \\(\\Delta G_\\varepsilon = 6\\mu\\varepsilon^2E(c/a)\\) 不會隨大小變小，\\(\\gamma A/V\\) 卻會。一旦應變能主導，E(c/a) 低的扁圓盤就勝出，即使它的面積比較大。') },
    { q: tx('A precipitate has the same lattice parameter as its matrix (ε ≈ 0). What shape does it take once it is large?', '析出物和基地的晶格常數相同（ε ≈ 0）。長大以後是什麼形狀？'), o: [tx('A sphere, at any size', '球形，多大都一樣'), tx('A thin plate, once past r_crit', '薄片，超過 r_crit 之後'), tx('A needle, along a soft direction', '針狀，沿著較軟的方向'), tx('A cuboid, along the cube axes', '立方體，沿著立方軸')], a: 0, e: tx('With no misfit there is no strain field, so only the interface energy counts, and the sphere has the least area for its volume. Plates, needles and cuboids all pay off only when strain energy (∝ ε²r³) outgrows the interface term (∝ r²).', '沒有錯配就沒有應變場，只剩界面能，而同樣體積下球的面積最小。片、針、立方體都要在應變能（∝ ε²r³）超過界面項（∝ r²）時才划算。') },
  ]; });
  const QUIZ_N = 18;
  const QPERM = (() => { const r = rng(20261223); return Array.from({ length: QUIZ_N }, () => { const p = [0, 1, 2, 3]; for (let i = 3; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [p[i], p[j]] = [p[j], p[i]]; } return p; }); })();
  dataset(() => { QUIZ.forEach((q, i) => { const p = QPERM[i], o = q.o.slice(); q.o = p.map(k => o[k]); q.a = p.indexOf(q.a); }); });

  function boot() {
    if (GL) {
      [heroScene, secEut, secEnc].forEach(f => { try { f(); } catch (e) { console.error(e); } });
      requestAnimationFrame(loop);
    } else {
      const fallback = () => $$('.stage').forEach(s => { s.innerHTML = tx('<div class="stage-fallback">This browser cannot show 3D (WebGL). Please use a recent version of Chrome, Safari, Edge or Firefox.</div>', '<div class="stage-fallback">這個瀏覽器無法顯示 3D（WebGL）。請改用新版 Chrome、Safari、Edge 或 Firefox。</div>'); });
      fallback(); onLang(fallback);
    }
    try { secTern(); } catch (e) { console.error(e); }
    [secRule, secCool, secDSC, secCuNi, secHR, secCore, secLiq, secPbSn, secPpt, secPeri, secMono, secInv, secTri].forEach(f => { try { redraw2D.push(f()); } catch (e) { console.error(e); } });
    renderTeX(); secQuiz(); toc();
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
    document.title = tx("Phase Diagrams 3D Classroom", "相圖 3D 教室");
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
