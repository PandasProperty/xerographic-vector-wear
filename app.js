/* Xerographic vector wear: prototype engine and UI. Needs paper-core (Paper.js).
 *
 * How it avoids repetition: every effect is driven by noise fields laid over the
 * whole document, not over a glyph. The same letter in two places sits on
 * different parts of those fields, so it never wears the same way twice. A slow
 * "wear map" also makes whole regions cleaner or dirtier than others.
 * Everything is seeded, so one seed always reproduces the same result.
 */
(() => {
'use strict';

const $ = id => document.getElementById(id);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const lerp = (a, b, t) => a + (b - a) * t;

// ---------- seeded randomness ----------
function mulberry32(a) {
  return function () {
    a |= 0; a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
function hash2(a, b) {
  let h = Math.imul(a | 0, 374761393) + Math.imul(b | 0, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return (h ^ (h >>> 16)) >>> 0;
}
function gauss(rng) {
  let u = 0;
  while (u === 0) u = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rng());
}
function poisson(rng, lambda) {
  if (!(lambda > 0)) return 0;
  if (lambda > 30) return Math.max(0, Math.round(lambda + gauss(rng) * Math.sqrt(lambda)));
  const L = Math.exp(-lambda);
  let k = 0, p = 1;
  do { k++; p *= rng(); } while (p > L);
  return k - 1;
}

// 2D gradient noise, roughly in [-1, 1]. noise.fbm adds octaves.
function makeNoise(seed) {
  const rng = mulberry32(seed);
  const p = new Uint8Array(256), perm = new Uint8Array(512);
  for (let i = 0; i < 256; i++) p[i] = i;
  for (let i = 255; i > 0; i--) { const j = (rng() * (i + 1)) | 0; const t = p[i]; p[i] = p[j]; p[j] = t; }
  for (let i = 0; i < 512; i++) perm[i] = p[i & 255];
  const grad = (h, x, y) => {
    switch (h & 7) {
      case 0: return x + y; case 1: return x - y; case 2: return -x + y; case 3: return -x - y;
      case 4: return x * 1.4; case 5: return -x * 1.4; case 6: return y * 1.4; default: return -y * 1.4;
    }
  };
  const fade = t => t * t * t * (t * (t * 6 - 15) + 10);
  function noise(x, y) {
    const X = Math.floor(x), Y = Math.floor(y);
    x -= X; y -= Y;
    const xi = X & 255, yi = Y & 255, u = fade(x), v = fade(y);
    const a = perm[xi] + yi, b = perm[xi + 1] + yi;
    return lerp(
      lerp(grad(perm[a], x, y), grad(perm[b], x - 1, y), u),
      lerp(grad(perm[a + 1], x, y - 1), grad(perm[b + 1], x - 1, y - 1), u), v);
  }
  noise.fbm = (x, y, oct) => {
    let s = 0, a = 1, f = 1, t = 0;
    for (let i = 0; i < oct; i++) { s += a * noise(x * f + i * 17.3, y * f - i * 9.1); t += a; a *= 0.5; f *= 2.03; }
    return s / t;
  };
  return noise;
}

// ---------- Paper.js setup ----------
const canvas = $('view');
paper.setup(canvas);
const pageLayer = paper.project.activeLayer;
const resultLayer = new paper.Layer();
const origLayer = new paper.Layer();
const scratch = new paper.Layer({ visible: false }); // stays active; catches anything created by accident
const OFF = { insert: false };

// ---------- state ----------
const P = {};            // parameters, 0..1 (seed is an integer)
let src = null;          // { islands, em, page, widthAttr, heightAttr, nodes, name }
let out = { glyphs: [], specks: null, failed: 0 };
let runId = 0;
let viewMode = 'result';
let noiseWear, noiseEdge, noiseGain, noiseSpeck;

const SLIDERS = ['distort', 'grain', 'erosion', 'accum', 'frag', 'speck', 'uneven', 'simplify'];
const PRESETS = {
  light:  { distort: 25, grain: 25, erosion: 15, accum: 10, frag: 6,  speck: 15, uneven: 75, simplify: 45 },
  medium: { distort: 45, grain: 30, erosion: 40, accum: 30, frag: 25, speck: 35, uneven: 75, simplify: 40 },
  heavy:  { distort: 75, grain: 45, erosion: 75, accum: 55, frag: 55, speck: 65, uneven: 85, simplify: 35 },
};

function readParams() {
  for (const id of SLIDERS) P[id] = clamp(+$(id).value / 100, 0, 1);
  P.seed = clamp(Math.round(+$('seed').value) || 0, 0, 999999);
}
function showSliderValues() {
  for (const id of SLIDERS) document.querySelector(`output[for="${id}"]`).textContent = $(id).value;
}
function say(msg) { $('status').textContent = msg; }

// ---------- import ----------
function nodeCount(item) {
  if (!item) return 0;
  return item.children ? item.children.reduce((n, c) => n + c.segments.length, 0) : item.segments.length;
}

// One imported path item can hold many separate shapes (a whole line of text as
// one compound path). Split it into "islands": one outer contour plus its holes.
function splitIslands(item) {
  const cp = item instanceof paper.CompoundPath
    ? item.clone(OFF)
    : new paper.CompoundPath({ children: [item.clone(OFF)], insert: false });
  for (const c of cp.children.slice()) {
    if (!c.closed || c.segments.length < 2 || Math.abs(c.area) < 1e-9) c.remove();
  }
  if (!cp.children.length) return [];
  cp.reorient(false, true); // outer contours clockwise, holes counter-clockwise
  const kids = cp.removeChildren();
  const sets = kids.filter(k => k.clockwise).map(o => ({ o, holes: [], area: Math.abs(o.area) }));
  for (const h of kids.filter(k => !k.clockwise)) {
    const pt = h.firstSegment.point;
    let best = null;
    for (const s of sets) {
      if (s.o.bounds.contains(h.bounds) && s.o.contains(pt) && (!best || s.area < best.area)) best = s;
    }
    if (best) best.holes.push(h);
  }
  return sets.map(s => s.holes.length
    ? new paper.CompoundPath({ children: [s.o, ...s.holes], insert: false })
    : s.o);
}

function loadSVG(text, name) {
  const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
  const root = doc.documentElement;
  if (!root || root.localName !== 'svg' || doc.querySelector('parsererror')) {
    say('That file is not a readable SVG.');
    return false;
  }
  // Only geometry is needed. Drop anything that could run or load something.
  root.querySelectorAll('script, foreignObject, image, iframe, style').forEach(n => n.remove());
  for (const el of [root, ...root.querySelectorAll('*')]) {
    for (const a of [...el.attributes]) if (/^on/i.test(a.name)) el.removeAttribute(a.name);
  }
  // Keep the physical size for export, but import in viewBox units.
  const widthAttr = root.getAttribute('width'), heightAttr = root.getAttribute('height');
  const vb = (root.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
  const hasVB = vb.length === 4 && vb.every(Number.isFinite) && vb[2] > 0 && vb[3] > 0;
  if (hasVB) { root.removeAttribute('width'); root.removeAttribute('height'); }

  let imported;
  try {
    imported = paper.project.importSVG(new XMLSerializer().serializeToString(root), { expandShapes: true, insert: false });
  } catch (e) {
    say('That SVG could not be imported.');
    return false;
  }
  const leaves = [];
  (function walk(it) {
    if (!it || it.clipMask || it.visible === false) return;
    if (it instanceof paper.CompoundPath || it instanceof paper.Path) leaves.push(it);
    else if (it.children) it.children.slice().forEach(walk);
  })(imported);

  let islands = [];
  for (const leaf of leaves) islands = islands.concat(splitIslands(leaf));
  islands = islands.filter(i => Math.abs(i.area) > 1e-6);
  if (!islands.length) {
    say('No filled outlines found. Convert the text to outlines before saving the SVG.');
    return false;
  }

  let bounds = islands[0].bounds.clone();
  for (const i of islands) bounds = bounds.unite(i.bounds);
  const heights = islands.map(i => i.bounds.height).sort((a, b) => a - b);
  const em = Math.max(heights[Math.floor(heights.length * 0.8)] * 1.35, 1e-3);
  const page = hasVB
    ? new paper.Rectangle(0, 0, vb[2], vb[3])
    : new paper.Rectangle(0, 0, Math.ceil(bounds.right + bounds.left), Math.ceil(bounds.bottom + bounds.top));

  src = {
    islands, em, page, bounds, name: name || 'typography.svg',
    widthAttr: hasVB ? widthAttr : null, heightAttr: hasVB ? heightAttr : null,
    nodes: islands.reduce((n, i) => n + nodeCount(i), 0),
  };

  pageLayer.removeChildren();
  pageLayer.addChild(new paper.Path.Rectangle({ rectangle: page, insert: false }));
  origLayer.removeChildren();
  origLayer.addChildren(islands.map(i => i.clone(OFF)));
  resultLayer.removeChildren();
  out = { glyphs: [], specks: null, failed: 0 };
  applyView();
  fitView();
  return true;
}

// ---------- effect building blocks ----------
// How worn this spot of the document is. 1 = the slider value, 0 = untouched.
function wearAt(x, y) {
  const h = P.uneven;
  if (h <= 0) return 1;
  const em = src.em;
  const s = clamp(0.5 + noiseWear.fbm(x / (em * 6), y / (em * 3), 3) * 1.6, 0, 1);
  return (1 - h) + h * Math.pow(s, 1.7) * 2.5;
}

// An irregular closed blob, clockwise. Fits inside a circle of 1.35 * r.
function blobPath(cx, cy, r, rng, smooth) {
  const k = 6 + ((rng() * 5) | 0), rot = rng() * 6.2832, asp = 0.5 + rng() * 0.5, tilt = rng() * 6.2832;
  const ct = Math.cos(tilt), st = Math.sin(tilt), segs = [];
  for (let i = 0; i < k; i++) {
    const a = rot + (i + (rng() - 0.5) * 0.5) / k * 6.2832, rr = r * (0.6 + rng() * 0.75);
    const x = Math.cos(a) * rr, y = Math.sin(a) * rr * asp;
    segs.push([cx + x * ct - y * st, cy + x * st + y * ct]);
  }
  const p = new paper.Path({ segments: segs, closed: true, insert: false });
  if (smooth) p.smooth({ type: 'catmull-rom', factor: 0.5 });
  if (!p.clockwise) p.reverse();
  return p;
}

// A thin wandering sliver, used to crack a stroke apart.
function crackPath(x, y, ang, len, w, rng) {
  const n = 4 + ((rng() * 4) | 0), L = [], R = [];
  let a = ang;
  for (let i = 0; i <= n; i++) {
    const t = i / n, half = w * 0.5 * (0.3 + Math.sin(Math.PI * t) * 0.7) * (0.6 + rng() * 0.8);
    const nx = -Math.sin(a), ny = Math.cos(a);
    L.push([x + nx * half, y + ny * half]);
    R.push([x - nx * half, y - ny * half]);
    a += (rng() - 0.5) * 0.8;
    x += Math.cos(a) * len / n; y += Math.sin(a) * len / n;
  }
  const p = new paper.Path({ segments: L.concat(R.reverse()), closed: true, insert: false });
  if (!p.clockwise) p.reverse();
  return p;
}

// ---------- per-shape pipeline ----------
function processIsland(isl, index) {
  const em = src.em;
  const rng = mulberry32(hash2(P.seed, index + 1));
  const c = isl.bounds.center;
  const local = P.uneven > 0 ? Math.exp(gauss(rng) * 0.55 * P.uneven) : 1;
  const W = wearAt(c.x, c.y) * local;
  const perim = isl.length / em;
  const areaEm = Math.abs(isl.area) / (em * em);
  let g = isl.clone(OFF);

  const kids = () => (g.children ? g.children : [g]);
  // A random point on the outline with a normal that points away from the ink.
  function edgePoint() {
    const ks = kids();
    let t = rng() * g.length, k = ks[0];
    for (const q of ks) { if (t <= q.length) { k = q; break; } t -= q.length; }
    t = clamp(t, 0, k.length * 0.9999);
    const pt = k.getPointAt(t);
    let n = k.getNormalAt(t);
    if (!pt || !n) return null;
    if (g.contains(pt.add(n.multiply(em * 0.004)))) n = n.multiply(-1);
    return { pt, n };
  }
  // Keep the shapes of one boolean apart, so a single operation stays robust.
  const placed = [];
  const free = (x, y, r) => {
    for (const q of placed) { const dx = q.x - x, dy = q.y - y, d = q.r + r; if (dx * dx + dy * dy < d * d) return false; }
    placed.push({ x, y, r });
    return true;
  };
  // Run one boolean and keep it only if the area changed the way it should.
  function bool(op, shapes) {
    if (!shapes.length) return;
    const tool = shapes.length === 1 ? shapes[0] : new paper.CompoundPath({ children: shapes, insert: false });
    const a0 = Math.abs(g.area);
    let r;
    try { r = g[op](tool, OFF); } catch (e) { out.failed++; return; }
    const a1 = r ? Math.abs(r.area) : 0;
    const ok = op === 'subtract'
      ? a1 <= a0 * 1.001 && a1 >= a0 * 0.12
      : a1 >= a0 * 0.999 && a1 <= a0 * 3;
    if (ok) g = r; else out.failed++;
  }

  // 1. Accumulation: toner piles up on the edge and clogs small counters.
  if (P.accum > 0) {
    const n = poisson(rng, P.accum * W * perim * 2.4), shapes = [];
    placed.length = 0;
    for (let j = 0; j < n; j++) {
      const e = edgePoint(); if (!e) continue;
      const r = em * clamp(0.02 * Math.exp(gauss(rng) * 0.6), 0.006, 0.075);
      const x = e.pt.x + e.n.x * r * 0.2, y = e.pt.y + e.n.y * r * 0.2;
      if (free(x, y, r * 1.4)) shapes.push(blobPath(x, y, r, rng, true));
    }
    bool('unite', shapes);
  }

  // 2. Erosion: bites out of the edge and voids inside the solid.
  if (P.erosion > 0) {
    const n = poisson(rng, P.erosion * W * (perim * 2.2 + areaEm * 40)), shapes = [];
    placed.length = 0;
    const b = isl.bounds;
    for (let j = 0; j < n; j++) {
      let r = em * clamp(0.022 * Math.exp(gauss(rng) * 0.75), 0.005, 0.1), x, y;
      if (rng() < 0.6) {
        const e = edgePoint(); if (!e) continue;
        x = e.pt.x - e.n.x * r * 0.15; y = e.pt.y - e.n.y * r * 0.15;
      } else {
        x = b.x + rng() * b.width; y = b.y + rng() * b.height; r *= 0.6;
        if (!g.contains(new paper.Point(x, y))) continue;
      }
      if (free(x, y, r * 1.4)) shapes.push(blobPath(x, y, r, rng, true));
    }
    bool('subtract', shapes);
  }

  // 3. Fragmentation: hairline cracks split strokes; some chips fall away.
  if (P.frag > 0) {
    const n = poisson(rng, P.frag * W * perim * 0.75);
    for (let j = 0; j < n; j++) {
      const e = edgePoint(); if (!e) continue;
      const ang = Math.atan2(-e.n.y, -e.n.x) + (rng() - 0.5) * 1.3;
      const len = em * (0.12 + rng() * 0.45);
      const w = em * clamp(0.014 * Math.exp(gauss(rng) * 0.5), 0.006, 0.04);
      bool('subtract', [crackPath(e.pt.x + e.n.x * em * 0.02, e.pt.y + e.n.y * em * 0.02, ang, len, w, rng)]);
    }
    if (g.children && g.children.length > 1) {
      const chip = em * em * 0.004;
      for (const k of g.children.slice()) {
        if (!k.clockwise || Math.abs(k.area) > chip || rng() > 0.35 + 0.5 * P.frag) continue;
        const holds = g.children.some(h => h !== k && !h.clockwise && k.bounds.contains(h.bounds));
        if (!holds && g.children.length > 1) k.remove();
      }
    }
  }

  // 4. Contour distortion: resample every outline, push each point along its
  //    normal by document-space noise, then refit smooth curves through it.
  const amp = em * 0.02 * P.distort * (0.45 + 0.55 * Math.min(W, 2));
  const gain = em * 0.016 * P.distort * Math.min(W, 2);
  const wave = em * lerp(0.035, 0.3, P.grain);
  const step = Math.min(em * 0.022, wave / 3.5);
  const tol = em * lerp(0.0012, 0.011, P.simplify);
  const minArea = Math.pow(em * 0.006, 2);
  const result = [];
  for (const k of kids()) {
    if (Math.abs(k.area) < minArea) continue;
    let path;
    if (amp > 0 || gain > 0) {
      const pts = [];
      for (const cv of k.curves) {
        const m = Math.max(1, Math.ceil(cv.length / step));
        for (let i = 0; i < m; i++) {
          const t = i / m, pt = cv.getPointAtTime(t), nr = cv.getNormalAtTime(t);
          if (!pt) continue;
          if (!nr || nr.isNaN()) { pts.push(pt); continue; }
          const d = amp * 1.7 * noiseEdge.fbm(pt.x / wave, pt.y / wave, 2)
                  + gain * noiseGain(pt.x / (em * 0.9), pt.y / (em * 0.9));
          pts.push(pt.add(nr.multiply(d)));
        }
      }
      if (pts.length < 3) continue;
      path = new paper.Path({ segments: pts, closed: true, insert: false });
      path.simplify(tol);
      if (path.segments.length < 3) continue;
      if (path.clockwise !== k.clockwise) path.reverse();
    } else {
      path = k.clone(OFF);
    }
    result.push(path);
  }
  if (!result.length) return null;
  return result.length === 1 ? result[0] : new paper.CompoundPath({ children: result, insert: false });
}

// ---------- granular specks (document level) ----------
function makeSpecks() {
  if (P.speck <= 0) return null;
  const em = src.em, rng = mulberry32(hash2(P.seed, 999983));
  const shapes = [], isl = src.islands;
  const boxes = isl.map(i => i.bounds);
  const inInk = (x, y) => {
    for (let i = 0; i < isl.length; i++) {
      const b = boxes[i];
      if (x >= b.x && x <= b.right && y >= b.y && y <= b.bottom && isl[i].contains(new paper.Point(x, y))) return true;
    }
    return false;
  };
  const speck = (x, y, big) => {
    const r = em * clamp((big ? 0.011 : 0.0075) * Math.exp(gauss(rng) * 0.7), 0.003, 0.04);
    shapes.push(blobPath(x, y, r, rng, r > em * 0.012));
  };

  // Scatter that clings to the letters, thinning out with distance.
  for (let i = 0; i < isl.length; i++) {
    const it = isl[i], c = boxes[i].center;
    const n = poisson(rng, P.speck * wearAt(c.x, c.y) * (it.length / em) * 2.2);
    const ks = it.children ? it.children : [it];
    for (let j = 0; j < n; j++) {
      const k = ks[(rng() * ks.length) | 0], t = rng() * k.length * 0.9999;
      const pt = k.getPointAt(t), nr = k.getNormalAt(t);
      if (!pt || !nr) continue;
      const side = it.contains(pt.add(nr.multiply(em * 0.004))) ? -1 : 1;
      const d = em * (0.012 - Math.log(1 - rng()) * 0.06) * side;
      const x = pt.x + nr.x * d, y = pt.y + nr.y * d;
      if (!inInk(x, y)) speck(x, y, false);
    }
  }

  // Loose clouds of background dust, clumped by a noise field.
  const B = src.bounds.expand(em * 1.5).intersect(src.page.expand(em * 0.01));
  const tries = Math.round(P.speck * (B.width * B.height) / (em * em) * 16);
  for (let j = 0; j < tries; j++) {
    const x = B.x + rng() * B.width, y = B.y + rng() * B.height;
    const f = noiseSpeck.fbm(x / (em * 2.4), y / (em * 2.4), 3);
    const p = Math.pow(clamp((f + 0.08) * 2.6, 0, 1), 2) * Math.min(wearAt(x, y), 1.6) / 1.6;
    if (rng() < p && !inInk(x, y)) speck(x, y, true);
  }
  if (!shapes.length) return null;
  return new paper.CompoundPath({ children: shapes, insert: false });
}

// ---------- run ----------
const tick = () => new Promise(r => setTimeout(r, 0));
function progress(f) {
  const bar = $('progress');
  if (f == null) { bar.classList.remove('on'); bar.style.width = '0'; return; }
  bar.classList.add('on'); bar.style.width = (f * 100).toFixed(1) + '%';
}

async function run() {
  if (!src) return;
  const my = ++runId;
  readParams();
  const t0 = performance.now();
  noiseWear = makeNoise(hash2(P.seed, 11));
  noiseEdge = makeNoise(hash2(P.seed, 23));
  noiseGain = makeNoise(hash2(P.seed, 37));
  noiseSpeck = makeNoise(hash2(P.seed, 53));
  const next = { glyphs: [], specks: null, failed: 0 };
  out.failed = 0;
  let last = performance.now(), work = 0;
  progress(0.02);
  for (let i = 0; i < src.islands.length; i++) {
    const r = processIsland(src.islands[i], i);
    if (r) next.glyphs.push(r);
    const now = performance.now();
    if (now - last > 30) {
      work += now - last;
      progress(i / src.islands.length);
      await tick();
      if (my !== runId) return;
      last = performance.now();
    }
  }
  next.specks = makeSpecks();
  next.failed = out.failed;
  work += performance.now() - last;
  if (my !== runId) return;
  scratch.removeChildren();
  resultLayer.removeChildren();
  resultLayer.addChildren(next.glyphs);
  if (next.specks) resultLayer.addChild(next.specks);
  out = next;
  applyView();
  progress(null);
  showStats(work, performance.now() - t0);
}

let timer = 0;
function schedule() { clearTimeout(timer); timer = setTimeout(run, 140); }

// ---------- export ----------
function buildSVG() {
  const em = src.em, prec = em > 400 ? 1 : em > 40 ? 2 : 3;
  const num = v => +v.toFixed(3);
  const size = (src.widthAttr ? ` width="${src.widthAttr.replace(/[^\w.%]/g, '')}"` : '')
             + (src.heightAttr ? ` height="${src.heightAttr.replace(/[^\w.%]/g, '')}"` : '');
  const glyphs = out.glyphs.map(g => `<path d="${g.getPathData(null, prec)}"/>`).join('\n');
  const specks = out.specks ? `\n<g id="specks" fill="#000">\n<path d="${out.specks.getPathData(null, prec)}"/>\n</g>` : '';
  return `<?xml version="1.0" encoding="UTF-8"?>\n`
    + `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${num(src.page.width)} ${num(src.page.height)}"${size}>\n`
    + `<g id="type" fill="#000">\n${glyphs}\n</g>${specks}\n</svg>\n`;
}
function exportName() {
  return src.name.replace(/\.svg$/i, '').replace(/[^\w.-]+/g, '-') + `-worn-${P.seed}.svg`;
}

function showStats(work, total) {
  const fmt = n => n.toLocaleString('en-US');
  const glyphNodes = out.glyphs.reduce((n, g) => n + nodeCount(g), 0);
  const speckNodes = nodeCount(out.specks);
  const bytes = new Blob([buildSVG()]).size;
  $('s-shapes').textContent = fmt(src.islands.length);
  $('s-in').textContent = fmt(src.nodes);
  $('s-out').textContent = fmt(glyphNodes) + (speckNodes ? ` + ${fmt(speckNodes)} specks` : '');
  $('s-specks').textContent = fmt(out.specks ? out.specks.children.length : 0);
  $('s-size').textContent = bytes > 1048576 ? (bytes / 1048576).toFixed(2) + ' MB' : Math.round(bytes / 1024) + ' KB';
  $('s-time').textContent = (work / 1000).toFixed(2) + ' s';
  say(out.failed ? `Done. ${out.failed} small operations were skipped to keep paths valid.` : '');
  window.__lastRun = { work, total, glyphNodes, speckNodes, bytes, failed: out.failed, shapes: out.glyphs.length };
}

async function copySVG() {
  try {
    await navigator.clipboard.writeText(buildSVG());
    say('SVG copied. Paste it into a text file named .svg, or straight into Illustrator.');
  } catch (e) {
    say('Copying was blocked by the browser. Use Download SVG instead.');
  }
}
function downloadSVG() {
  if (!src || !out.glyphs.length) return;
  const data = buildSVG(), filename = exportName();
  const url = URL.createObjectURL(new Blob([data], { type: 'image/svg+xml' }));
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  say('Saved ' + filename + '.');
}

// ---------- preview ----------
function cssVar(name) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim(); }
function applyView() {
  const ink = '#111111';
  pageLayer.children.forEach(p => { p.fillColor = cssVar('--paper') || '#fff'; });
  const style = (layer, fill, stroke, width) => layer.children.forEach(it => {
    it.fillColor = fill; it.strokeColor = stroke; it.strokeWidth = width; it.strokeScaling = false;
  });
  resultLayer.visible = viewMode !== 'original';
  origLayer.visible = viewMode === 'original' || viewMode === 'overlay';
  if (viewMode === 'outlines') style(resultLayer, null, ink, 0.8);
  else style(resultLayer, ink, null, 0);
  if (viewMode === 'overlay') style(origLayer, null, cssVar('--accent') || '#b8126a', 1);
  else style(origLayer, ink, null, 0);
  document.querySelectorAll('[data-view]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.view === viewMode)));
}
function sizeView() {
  const r = $('stage').getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return false;
  paper.view.viewSize = new paper.Size(r.width, r.height);
  return true;
}
function fitView() {
  if (!src || !sizeView()) return;
  const v = paper.view, s = v.viewSize;
  v.zoom = Math.min(s.width / src.page.width, (s.height - 56) / src.page.height) * 0.94;
  v.center = src.page.center.subtract(new paper.Point(0, 22 / v.zoom));
}
function zoomAt(factor, viewPoint) {
  const v = paper.view, m = v.viewToProject(viewPoint);
  const z = clamp(v.zoom * factor, 0.05, 400), k = v.zoom / z;
  v.center = m.add(v.center.subtract(m).multiply(k));
  v.zoom = z;
}
const viewCenter = () => { const s = paper.view.viewSize; return new paper.Point(s.width / 2, s.height / 2); };

// ---------- wiring ----------
canvas.addEventListener('wheel', e => {
  e.preventDefault();
  zoomAt(Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0018)), new paper.Point(e.offsetX, e.offsetY));
}, { passive: false });
let drag = null;
canvas.addEventListener('pointerdown', e => {
  drag = { x: e.clientX, y: e.clientY };
  canvas.setPointerCapture(e.pointerId); canvas.classList.add('dragging');
});
canvas.addEventListener('pointermove', e => {
  if (!drag) return;
  const v = paper.view;
  v.center = v.center.subtract(new paper.Point(e.clientX - drag.x, e.clientY - drag.y).divide(v.zoom));
  drag = { x: e.clientX, y: e.clientY };
});
const endDrag = () => { drag = null; canvas.classList.remove('dragging'); };
canvas.addEventListener('pointerup', endDrag);
canvas.addEventListener('pointercancel', endDrag);

$('zoom-in').addEventListener('click', () => zoomAt(1.5, viewCenter()));
$('zoom-out').addEventListener('click', () => zoomAt(1 / 1.5, viewCenter()));
$('zoom-fit').addEventListener('click', fitView);
document.querySelectorAll('[data-view]').forEach(b => b.addEventListener('click', () => { viewMode = b.dataset.view; applyView(); }));

for (const id of SLIDERS) $(id).addEventListener('input', () => { showSliderValues(); schedule(); });
$('seed').addEventListener('input', schedule);
$('reseed').addEventListener('click', () => { $('seed').value = Math.floor(Math.random() * 1000000); schedule(); });
document.querySelectorAll('[data-preset]').forEach(b => b.addEventListener('click', () => {
  const p = PRESETS[b.dataset.preset];
  for (const id of SLIDERS) $(id).value = p[id];
  showSliderValues(); schedule();
}));
$('download').addEventListener('click', downloadSVG);
$('copy').addEventListener('click', () => { if (src && out.glyphs.length) copySVG(); });

async function openFile(file) {
  if (!file) return;
  say('Reading ' + file.name + '…');
  const text = await file.text();
  if (loadSVG(text, file.name)) { say(''); run(); }
}
$('file').addEventListener('change', e => { openFile(e.target.files[0]); e.target.value = ''; });
$('load-sample').addEventListener('click', () => { if (loadSVG(window.SAMPLE_SVG, 'sample-titles.svg')) run(); });
const stage = $('stage');
stage.addEventListener('dragover', e => { e.preventDefault(); stage.classList.add('drop'); });
stage.addEventListener('dragleave', () => stage.classList.remove('drop'));
stage.addEventListener('drop', e => { e.preventDefault(); stage.classList.remove('drop'); openFile(e.dataTransfer.files[0]); });

new ResizeObserver(() => { sizeView(); }).observe(stage);
const themeWatch = window.matchMedia('(prefers-color-scheme: dark)');
if (themeWatch.addEventListener) themeWatch.addEventListener('change', applyView);
new MutationObserver(applyView).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

// Start in a working state with the sample.
showSliderValues();
if (window.SAMPLE_SVG && loadSVG(window.SAMPLE_SVG, 'sample-titles.svg')) run();
else say('Load an SVG with outlined text to begin.');
})();
