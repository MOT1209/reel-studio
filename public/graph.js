// The project's node canvas (n8n-style, light): one card per pipeline stage that shows the stage's own content
// (script lines, voice, timed sentences, storyboard preview, the video, YouTube publishing), curved edges between
// colored ports, nodes the user can drag (positions are remembered per project), pan/zoom and a floating toolbar.
//
// What it writes: only the approvals ("Auto" switch per stage → onApproval), the auto-publish switch
// (onPublishAuto) and the node positions (this browser's localStorage). Everything else is a callback: a node
// click selects the stage, "فتح" opens its panel (onOpen), "اربط قناتك" opens the YouTube settings (onConnect).
//
// Lifecycle (why this is not just "re-render the HTML"): the canvas lives across SSE `state` events. `update()`
// patches the existing nodes in place, so pan/zoom, positions, focus, an open preview and the ResizeObserver
// survive; it returns false only when the graph's shape changed (the chapters node appeared, a chapter was added),
// and the caller then remounts. `destroy()` removes every listener and the observer.
import { esc, api } from './ui.js';

const W = 264;            // stage node width
const W_SB = 236;         // storyboard node (holds the 9:16 preview)
const W_ED = 188;         // the manual editor node
const W_CH = 236;         // chapters
const COL = 316;          // default column step (right → left)
const PORT_Y = 25;        // ports sit on the header line

export const STAGE_LABEL = { script: 'السكريبت', voice: 'الصوت', timing: 'التوقيت', storyboard: 'الستوري بورد', render: 'الرندر', editor: 'المحرر', publish: 'يوتيوب' };
const NODE_LABEL = { ...STAGE_LABEL, render: 'الفيديو', publish: 'النشر · يوتيوب', timing: 'توقيت الكلام', thumb: 'الصورة المصغّرة' };
const SUB = { script: 'LLM', voice: 'ElevenLabs', timing: 'Deepgram', storyboard: 'قوالب + مراجعة', render: 'Chrome + FFmpeg', editor: 'يدوي', publish: 'YouTube', thumb: '1280×720 · 3 تصميمات' };
/** the three thumbnail designs (server/thumbnail.mjs VARIANTS) */
export const VARIANT_LABEL = { frame: 'لقطة من الفيديو', bold: 'خلفية بلون السلسلة', split: 'نصين' };
const STATUS = { idle: 'مستني', running: 'شغال…', review: 'مراجعة', done: 'تمام', error: 'خطأ', ready: 'جاهز', off: 'مقفول' };
const STAGES = ['script', 'voice', 'timing', 'storyboard', 'render'];

const ICONS = {
  script: '<path d="M7 3h7l4 4v14H7z"/><path d="M14 3v4h4"/><path d="M10 12h5M10 16h5"/>',
  voice: '<path d="M4 13v-2M8 9v6M12 6v12M16 9v6M20 12v2"/>',
  timing: '<circle cx="12" cy="12" r="8"/><path d="M12 8v4l3 2"/>',
  storyboard: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M9 5v14M15 5v14"/>',
  chapters: '<path d="M4 7h16M4 12h16M4 17h10"/>',
  render: '<rect x="3" y="5" width="14" height="14" rx="2"/><path d="M17 9l4-2v10l-4-2z"/>',
  editor: '<path d="M4 8h16M4 16h16"/><circle cx="9" cy="8" r="2"/><circle cx="15" cy="16" r="2"/>',
  thumb: '<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="10" r="1.6"/><path d="M21 16l-5-5-8 8"/>',
  publish: '<rect x="2.5" y="5.5" width="19" height="13" rx="4"/><path d="M10 9.5v5l4.5-2.5z" fill="currentColor"/>',
  pointer: '<path d="M5 3l14 7-6 2-2 6z"/>',
  hand: '<path d="M8 12V5.5a1.5 1.5 0 0 1 3 0V11M11 10V4.5a1.5 1.5 0 0 1 3 0V11M14 10.5V6a1.5 1.5 0 0 1 3 0v8a6 6 0 0 1-6 6h-.5a6 6 0 0 1-4.7-2.3L3.6 14.6a1.5 1.5 0 0 1 2.3-1.9L8 15"/>',
  fit: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
  full: '<path d="M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5"/><rect x="8" y="8" width="8" height="8" rx="1"/>',
  reset: '<path d="M4 12a8 8 0 1 0 2.4-5.7"/><path d="M4 4v4h4"/>',
  open: '<path d="M14 4h6v6"/><path d="M20 4l-9 9"/><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>',
};
const svg = (k, s = 15) => `<svg viewBox="0 0 24 24" width="${s}" height="${s}" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[k] || ''}</svg>`;

const clamp = (n, a, b) => Math.max(a, Math.min(b, n));
const f1 = (t) => Number(t || 0).toFixed(1);

/** pan/zoom per project id, so a re-mount after a shape change keeps what the user set. */
const VIEWS = new Map();
const POS_KEY = (pid) => `rs.graph.pos.${pid}`;
function loadPos(pid) { try { return JSON.parse(localStorage.getItem(POS_KEY(pid)) || '{}') || {}; } catch { return {}; } }
function savePos(pid, pos) { try { localStorage.setItem(POS_KEY(pid), JSON.stringify(pos)); } catch {} }
/** drop a deleted project's saved pan/zoom and node positions */
export function forgetView(pid) {
  if (!pid) return;
  VIEWS.delete(pid);
  try { localStorage.removeItem(POS_KEY(pid)); } catch {}
}

/** which outside services are configured (the dots in the canvas' top bar) — fetched once per page */
let SERVICES = null;
function loadServices() {
  if (!SERVICES) {
    SERVICES = Promise.all([api('/api/settings').catch(() => null), api('/api/youtube').catch(() => null)]).then(([s, yt]) => {
      const src = s?._source || {};
      const set = (k) => !!src[k] && src[k] !== 'none';
      const llmLocal = /localhost|127\.0\.0\.1/.test(s?.llm?.baseUrl || '');
      return {
        yt: yt || { linked: false },
        list: [['LLM', set('llm.apiKey') || llmLocal], ['ElevenLabs', set('elevenlabs.apiKey')], ['Deepgram', set('deepgram.apiKey')], ['Pexels', set('pexels.apiKey')], ['YouTube', !!yt?.linked]],
      };
    });
    SERVICES.catch(() => { SERVICES = null; });
  }
  return SERVICES;
}
/** the settings dialog may have just linked YouTube or saved a key: re-read on the next mount */
export function refreshServices() { SERVICES = null; }

export function mountGraph(host, p, { selected = null, onSelect = () => {}, onOpen = onSelect, onApproval = () => {}, onPublishAuto = () => {}, onConnect = () => {}, onThumb = () => {} } = {}) {
  let model = build(p);
  let proj = p, sel = selected;
  const pid = p.id || 'project';
  let pos = loadPos(pid);
  let svc = null;
  let previewOn = false; // the storyboard node's live preview iframe (loaded on demand: it is a full render page)

  host.classList.add('gcanvas');
  host.innerHTML = `
    <div class="gview" data-gview tabindex="-1" role="group" aria-label="مخطط مراحل المشروع">
      <div class="glayer" data-glayer>
        <svg class="gedges" width="10" height="10" aria-hidden="true" data-gedges></svg>
        ${model.nodes.map((n) => nodeHtml(n, p, selected)).join('')}
      </div>
    </div>
    <div class="gtop"><span class="grun" data-grun></span><div class="gsvc" data-gsvc aria-label="الخدمات المتصلة"><span class="gsvc-t">الخدمات</span></div></div>
    <div class="gtools" role="toolbar" aria-label="أدوات المخطط">
      <button type="button" class="gtool on" data-gmode="select" aria-pressed="true" aria-label="تحديد وسحب النودز" title="تحديد وسحب النودز">${svg('pointer')}</button>
      <button type="button" class="gtool" data-gmode="hand" aria-pressed="false" aria-label="تنقل باليد" title="تنقل باليد">${svg('hand')}</button>
      <span class="gsep"></span>
      <button type="button" class="gtool" data-gz="out" aria-label="تصغير" title="تصغير">−</button>
      <span class="gpct" data-gpct>100%</span>
      <button type="button" class="gtool" data-gz="in" aria-label="تكبير" title="تكبير">+</button>
      <span class="gsep"></span>
      <button type="button" class="gtool" data-gfit aria-label="اعرض كل النودز" title="اعرض كل النودز">${svg('fit')}</button>
      <button type="button" class="gtool" data-greset aria-label="رجّع ترتيب النودز" title="رجّع ترتيب النودز">${svg('reset')}</button>
      <button type="button" class="gtool" data-gfull aria-label="ملء الشاشة" title="ملء الشاشة">${svg('full')}</button>
    </div>`;

  const vw = host.querySelector('[data-gview]');
  const ly = host.querySelector('[data-glayer]');
  const edgesEl = host.querySelector('[data-gedges]');
  const nodeEl = (key) => host.querySelector(`.gnode[data-key="${key}"]`);

  let v = VIEWS.get(pid);
  if (!v) { v = { s: 1, tx: 0, ty: 0, touched: false, fitW: 0 }; VIEWS.set(pid, v); }
  let mode = 'select';

  // ---- positions + edges ----
  const placeAll = () => {
    for (const n of model.nodes) {
      const el = nodeEl(n.key); if (!el) continue;
      let at = pos[n.key] || n.def;
      // a node hung under another (the editor) follows that node's real height until the user moves it
      if (!pos[n.key] && n.under) { const up = nodeEl(n.under); if (up) at = { x: at.x, y: up.offsetTop + up.offsetHeight + 64 }; }
      el.style.left = at.x + 'px'; el.style.top = at.y + 'px';
    }
  };
  const box = (key) => { const el = nodeEl(key); return el && { x: el.offsetLeft, y: el.offsetTop, w: el.offsetWidth, h: el.offsetHeight }; };
  const drawEdges = () => {
    let maxX = 10, maxY = 10;
    const paths = [];
    for (const e of model.edges) {
      const a = box(e.a), b = box(e.b);
      if (!a || !b) continue;
      let d;
      if (e.kind === 'down') {
        const x1 = a.x + a.w / 2, y1 = a.y + a.h, x2 = b.x + b.w / 2, y2 = b.y;
        const dy = Math.max(30, Math.abs(y2 - y1) * 0.5);
        d = `M${x1} ${y1} C ${x1} ${y1 + dy}, ${x2} ${y2 - dy}, ${x2} ${y2}`;
      } else {
        // RTL flow: out of the source's left side, into the target's right side
        const x1 = a.x, y1 = a.y + PORT_Y, x2 = b.x + b.w, y2 = b.y + PORT_Y;
        const dx = Math.max(50, Math.abs(x1 - x2) * 0.5);
        d = `M${x1} ${y1} C ${x1 - dx} ${y1}, ${x2 + dx} ${y2}, ${x2} ${y2}`;
      }
      paths.push(`<path class="gedge c-${e.a} ${edgeClass(e, model)}" d="${d}" data-edge="${e.a}>${e.b}"/>`);
    }
    for (const n of model.nodes) { const b = box(n.key); if (b) { maxX = Math.max(maxX, b.x + b.w); maxY = Math.max(maxY, b.y + b.h); } }
    edgesEl.setAttribute('width', maxX + 40); edgesEl.setAttribute('height', maxY + 40);
    edgesEl.innerHTML = paths.join('');
  };
  const bounds = () => {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const n of model.nodes) { const b = box(n.key); if (!b) continue; x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y); x1 = Math.max(x1, b.x + b.w); y1 = Math.max(y1, b.y + b.h); }
    return Number.isFinite(x0) ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : { x: 0, y: 0, w: 1, h: 1 };
  };

  // ---- pan / zoom ----
  const apply = () => {
    ly.style.transform = `translate(${v.tx}px, ${v.ty}px) scale(${v.s})`;
    const pct = host.querySelector('[data-gpct]');
    if (pct) pct.textContent = Math.round(v.s * 100) + '%';
  };
  const fit = () => {
    const w = vw.clientWidth || 1, h = vw.clientHeight || 1, b = bounds();
    const top = 56, bottom = 64, side = 24; // keep clear of the service bar and the toolbar
    // fit shows every node, however small that makes them (a phone canvas needs ~0.2); never zooms in past 100%
    const s = clamp(Math.min((w - side * 2) / b.w, (h - top - bottom) / b.h, 1), 0.05, 1);
    v.fitS = s;
    v.s = s; v.tx = (w - b.w * s) / 2 - b.x * s; v.ty = top + (h - top - bottom - b.h * s) / 2 - b.y * s;
    v.touched = false; v.fitW = w;
    apply();
  };
  const zoomAt = (px, py, k) => {
    const s2 = clamp(v.s * k, Math.min(0.25, v.fitS || 0.25), 1.8); // zooming out can always reach the fit-all view
    const wx = (px - v.tx) / v.s, wy = (py - v.ty) / v.s;
    v.s = s2; v.tx = px - wx * s2; v.ty = py - wy * s2; v.touched = true; apply();
  };

  placeAll();
  drawEdges();
  if (!v.touched || Math.abs((v.fitW || 0) - (vw.clientWidth || 0)) > 80) fit(); else apply();
  const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(() => { drawEdges(); if (!v.touched) fit(); }) : null;
  ro?.observe(vw);
  // node contents (video metadata, fonts) can change a node's height after the first layout
  const onLoaded = () => { placeAll(); drawEdges(); };
  ly.addEventListener('load', onLoaded, true);
  ly.addEventListener('loadedmetadata', onLoaded, true);

  // ---- services bar + publish connection state ----
  let alive = true;
  loadServices().then((s) => {
    if (!alive) return;
    svc = s;
    const bar = host.querySelector('[data-gsvc]');
    if (bar) bar.innerHTML = '<span class="gsvc-t">الخدمات</span>' + s.list.map(([name, ok]) => `<span class="gsvc-i" title="${esc(name)}: ${ok ? 'متصل' : 'مش متضبط'}"><i class="${ok ? 'ok' : ''}"></i>${esc(name)}</span>`).join('');
    paintNode(model.nodes.find((n) => n.key === 'publish'));
    placeAll(); drawEdges();
  }).catch(() => {});

  // ---- pointer: pan the background, drag a node, or click it ----
  const CONTROLS = 'input, label, button, a, select, textarea, video, iframe, .gtl';
  let drag = null, suppressClick = false;
  const onDown = (e) => {
    if (e.button !== 0) return;
    const node = e.target.closest('.gnode');
    if (node && mode === 'select') {
      if (e.target.closest(CONTROLS)) return;
      // start from where the node is drawn (a node hung under another one is not at its default position)
      drag = { kind: 'node', key: node.dataset.key, el: node, x: e.clientX, y: e.clientY, ox: node.offsetLeft, oy: node.offsetTop, moved: false };
    } else {
      if (node && e.target.closest(CONTROLS)) return;
      drag = { kind: 'pan', x: e.clientX, y: e.clientY, tx: v.tx, ty: v.ty, moved: false };
    }
    drag.pid = e.pointerId;
  };
  const onMove = (e) => {
    if (!drag) return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    if (!drag.moved) {
      // capture only once it is a real drag: a capture taken on pointerdown would retarget the click to the canvas
      drag.moved = true;
      try { vw.setPointerCapture(drag.pid); } catch {}
      if (drag.kind === 'pan') vw.classList.add('grabbing');
    }
    if (drag.kind === 'pan') { v.tx = drag.tx + dx; v.ty = drag.ty + dy; v.touched = true; apply(); return; }
    const nx = Math.round(drag.ox + dx / v.s), ny = Math.round(drag.oy + dy / v.s);
    pos[drag.key] = { x: nx, y: ny };
    drag.el.style.left = nx + 'px'; drag.el.style.top = ny + 'px';
    drag.el.classList.add('dragging');
    drawEdges();
  };
  const onUp = () => {
    if (!drag) return;
    if (drag.moved) {
      suppressClick = true; setTimeout(() => { suppressClick = false; }, 0);
      if (drag.kind === 'node') { drag.el.classList.remove('dragging'); savePos(pid, pos); }
    }
    drag = null; vw.classList.remove('grabbing');
  };
  const onWheel = (e) => {
    if (!(e.ctrlKey || e.metaKey)) return; // a plain wheel still scrolls the page (and the lists inside nodes)
    e.preventDefault();
    const r = vw.getBoundingClientRect();
    zoomAt(e.clientX - r.left, e.clientY - r.top, e.deltaY < 0 ? 1.12 : 1 / 1.12);
  };
  vw.addEventListener('pointerdown', onDown);
  vw.addEventListener('pointermove', onMove);
  vw.addEventListener('pointerup', onUp);
  vw.addEventListener('pointercancel', onUp);
  vw.addEventListener('wheel', onWheel, { passive: false });

  // ---- clicks inside the canvas ----
  const pick = (stage) => { if (stage) onSelect(stage); };
  const onClick = (e) => {
    if (suppressClick) return;
    const open = e.target.closest('[data-open]');
    if (open) { onOpen(open.dataset.open); return; }
    if (e.target.closest('[data-gconnect]')) { onConnect(); return; }
    const th = e.target.closest('[data-gthumb]');
    if (th) { onThumb(Number(th.dataset.gthumb)); return; }
    const pv = e.target.closest('[data-gpreview]');
    if (pv) { previewOn = true; paintNode(model.nodes.find((n) => n.key === 'storyboard')); placeAll(); drawEdges(); host.querySelector('.gpv iframe')?.focus(); return; }
    if (e.target.closest(CONTROLS)) return;
    const n = e.target.closest('.gnode[data-stage]');
    if (n) pick(n.dataset.stage);
  };
  const onKey = (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    if (e.target.closest(CONTROLS)) return;
    const n = e.target.closest?.('.gnode[data-stage]');
    if (!n) return;
    e.preventDefault();
    pick(n.dataset.stage);
  };
  const onChange = (e) => {
    const sw = e.target.closest('[data-auto]');
    if (!sw) return;
    if (sw.dataset.auto === 'publish') onPublishAuto(sw.checked);
    else onApproval(sw.dataset.auto, !sw.checked); // Auto off = the stage waits for your approval
  };
  vw.addEventListener('click', onClick);
  vw.addEventListener('keydown', onKey);
  vw.addEventListener('change', onChange);

  // ---- toolbar ----
  const setMode = (m) => {
    mode = m;
    host.querySelectorAll('[data-gmode]').forEach((b) => { const on = b.dataset.gmode === m; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); });
    vw.classList.toggle('hand', m === 'hand');
  };
  const onTool = (e) => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.gmode) setMode(b.dataset.gmode);
    else if (b.dataset.gz === 'in') zoomAt(vw.clientWidth / 2, vw.clientHeight / 2, 1.15);
    else if (b.dataset.gz === 'out') zoomAt(vw.clientWidth / 2, vw.clientHeight / 2, 1 / 1.15);
    else if (b.hasAttribute('data-gfit')) fit();
    else if (b.hasAttribute('data-greset')) { pos = {}; savePos(pid, pos); placeAll(); drawEdges(); fit(); }
    else if (b.hasAttribute('data-gfull')) {
      if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
      else host.requestFullscreen?.().catch(() => {});
    }
  };
  const tools = host.querySelector('.gtools');
  tools.addEventListener('click', onTool);
  const onFs = () => setTimeout(() => { drawEdges(); fit(); }, 60);
  document.addEventListener('fullscreenchange', onFs);

  // ---- patching ----
  function paintNode(n) {
    if (!n) return;
    const el = nodeEl(n.key); if (!el) return;
    el.className = nodeClass(n, sel);
    if (el.dataset.stage) el.setAttribute('aria-current', String(sel === n.stage));
    const set = (q, t) => { const x = el.querySelector(q); if (x && x.textContent !== t) x.textContent = t; };
    set('.gname', n.label); set('.gmeta', n.meta);
    const badge = el.querySelector('.badge');
    if (badge) { badge.className = 'badge ' + n.status; badge.textContent = STATUS[n.status] || ''; }
    const sw = el.querySelector('[data-auto]');
    if (sw) sw.checked = autoOn(n, proj);
    const body = el.querySelector('[data-gbody]');
    if (body) {
      const html = bodyHtml(n, proj, { svc, previewOn });
      if (body.dataset.h !== hashStr(html)) { body.innerHTML = html; body.dataset.h = hashStr(html); }
    }
  }

  return {
    host,
    projectId: p.id,
    /** patch statuses/contents in place; false = the graph shape changed and the caller must remount */
    update(np, nsel) {
      const m2 = build(np);
      if (signature(m2) !== signature(model)) return false;
      model = m2; proj = np; sel = nsel;
      for (const n of model.nodes) paintNode(n);
      placeAll();
      drawEdges();
      return true;
    },
    /** the render node's bar (or the publish node's, for `publish`), from SSE `progress` */
    setProgress(pct, which = 'render') {
      const bar = host.querySelector(which === 'publish' ? '[data-gpubprog]' : '[data-gprog]');
      if (bar) bar.style.width = clamp(pct, 0, 100).toFixed(1) + '%';
    },
    /** put the switches and contents back to the project as it is (after a write the server refused) */
    resync() { for (const n of model.nodes) paintNode(n); },
    destroy() {
      alive = false;
      ro?.disconnect();
      vw.removeEventListener('pointerdown', onDown);
      vw.removeEventListener('pointermove', onMove);
      vw.removeEventListener('pointerup', onUp);
      vw.removeEventListener('pointercancel', onUp);
      vw.removeEventListener('wheel', onWheel);
      vw.removeEventListener('click', onClick);
      vw.removeEventListener('keydown', onKey);
      vw.removeEventListener('change', onChange);
      ly.removeEventListener('load', onLoaded, true);
      ly.removeEventListener('loadedmetadata', onLoaded, true);
      tools.removeEventListener('click', onTool);
      document.removeEventListener('fullscreenchange', onFs);
    },
  };
}

// ---------- model ----------
function build(p) {
  const st = (s) => p.stages?.[s]?.status || 'idle';
  const meta = {
    script: p.script?.words ? `${p.script.words} كلمة` : 'لسه',
    voice: p.voice?.duration ? `${f1(p.voice.duration)} ث` : 'لسه',
    timing: p.words?.length ? `${lines(p).length} جملة · ${p.words.length} كلمة` : 'لسه',
    storyboard: p.storyboard?.scenes ? `${p.storyboard.scenes.length} مشهد` : 'لسه',
    render: p.render?.frames ? `${f1(p.render.duration)} ث · ${p.render.frames} فريم` : (p.edit?.export?.aspect ? `${p.edit.export.aspect} · ${p.edit.export.fps || 30}fps` : 'لسه'),
  };
  const nodes = [];
  const chain = [];
  const add = (n) => { nodes.push(n); return n; };
  for (const s of ['script', 'voice', 'timing', 'storyboard']) {
    chain.push(add({ key: s, stage: s, w: s === 'storyboard' ? W_SB : W, status: st(s), label: NODE_LABEL[s], meta: meta[s], auto: true }));
  }
  const chapters = chapterNode(p);
  if (chapters) chain.push(add(chapters));
  const render = add({ key: 'render', stage: 'render', w: W, status: st('render'), label: NODE_LABEL.render, meta: meta.render, auto: true });
  chain.push(render);
  // the thumbnails are made from the finished video, between it and publishing
  const ts = p.thumbnails?.status;
  const thumbOpt = ts === 'done' ? p.thumbnails.options?.[p.thumbnails.chosen ?? 0] : null;
  chain.push(add({ key: 'thumb', stage: null, w: W, status: ts === 'done' ? 'done' : ts === 'running' ? 'running' : ts === 'error' ? 'error' : 'idle', label: NODE_LABEL.thumb,
    meta: thumbOpt ? `مختار: ${VARIANT_LABEL[thumbOpt.variant] || thumbOpt.variant}` : ts === 'running' ? 'بيتعمل…' : ts === 'error' ? 'فشل' : 'بعد الرندر' }));
  const pub = p.publish?.status || 'idle', job = p.publish?.jobStatus || null;
  const waiting = job === 'awaiting_review' || job === 'awaiting_account' || job === 'scheduled';
  const pubStatus = pub === 'done' && !waiting ? 'done' : pub === 'running' ? 'running' : pub === 'error' ? 'error' : waiting ? 'review' : 'idle';
  const pubMeta = job === 'awaiting_review' ? 'مستني موافقتك' : job === 'awaiting_account' ? 'مستني ربط الحساب' : job === 'scheduled' ? 'متجدول'
    : job === 'recovering' ? 'بيكمّل الرفع…' : pub === 'done' ? 'اتنشر' : pub === 'running' ? 'بيرفع…' : pub === 'error' ? 'فشل الرفع' : (p.render ? 'جاهز للنشر' : 'بعد الرندر');
  // publishing is the tail of the flow; it has no stage of its own (its controls live in the render panel)
  chain.push(add({ key: 'publish', stage: null, w: W, status: pubStatus, label: NODE_LABEL.publish, meta: pubMeta, auto: true }));
  // the editor is not part of the automatic flow: it hangs under the render node as a manual node
  const editorReady = !!(p.storyboard && p.words);
  const editor = add({ key: 'editor', stage: 'editor', w: W_ED, status: editorReady ? 'ready' : 'off', label: STAGE_LABEL.editor, meta: editorReady ? 'جاهز للتعديل' : 'بعد الستوري بورد' });

  // default layout (RTL: the first stage is the rightmost card), staggered like a hand-placed canvas
  const STAGGER = { script: 40, voice: 190, timing: 40, storyboard: 120, chapters: 40, render: 300, thumb: 60, publish: 300 };
  chain.forEach((n, i) => { n.def = { x: (chain.length - 1 - i) * COL, y: STAGGER[n.key] ?? 40 }; });
  editor.def = { x: render.def.x + (W - W_ED) / 2, y: render.def.y + 250 };
  editor.under = 'render';

  const edges = [];
  for (let i = 0; i < chain.length - 1; i++) edges.push({ a: chain[i].key, b: chain[i + 1].key, kind: 'chain' });
  edges.push({ a: 'render', b: 'editor', kind: 'down' });
  return { nodes, edges };
}

/** the model's shape: same signature = the existing DOM can be patched, no re-mount needed */
function signature(m) {
  const keys = m.nodes.map((n) => n.key).join('|');
  const chapters = m.nodes.find((n) => n.key === 'chapters')?.rows.map((r) => r.id).join(',') || '';
  return `${keys}#${chapters}`;
}

function chapterNode(p) {
  const chs = p.chapters || [];
  if (!chs.length) return null;
  const pr = p.chapterProgress || { total: chs.length, done: 0, stages: {} };
  const anyRunning = chs.some((ch) => STAGES.some((s) => ch.stages?.[s] === 'running'));
  const status = anyRunning ? 'running' : (pr.done === chs.length ? 'done' : 'idle');
  const rows = chs.map((ch) => ({ id: ch.id, title: ch.title || '—', stages: STAGES.map((s) => ch.stages?.[s] || 'idle') }));
  return { key: 'chapters', stage: null, w: W_CH, status, label: `الفصول · ${pr.done || 0}/${chs.length}`, meta: `${Math.round(pr.seconds || 0)} ث مترندرة`, rows };
}

/** the timed sentences: words grouped by their script line */
function lines(p) {
  const out = [];
  for (const w of p.words || []) {
    const last = out[out.length - 1];
    if (last && last.line === w.line) { last.text += ' ' + w.text; last.end = w.end; } else out.push({ line: w.line, text: w.text, start: w.start, end: w.end });
  }
  return out;
}

const autoOn = (n, p) => (n.key === 'publish' ? (p.publishing?.mode || (p.options?.publish ? 'auto' : 'manual')) === 'auto' : p.approvals?.[n.stage] !== 'wait');

// ---------- markup ----------
function nodeClass(n, selected) {
  // `stage` is the class the browser suites click (.stage[data-stage="editor"]); `.off` marks the locked editor.
  return ['stage', 'gnode', `gn-${n.key}`,
    n.status === 'running' ? 'running' : '',
    n.status === 'error' ? 'error' : '',
    n.status === 'off' ? 'off' : '',
    n.key === 'editor' ? 'manual' : '',
    selected && selected === n.stage ? 'sel' : '',
  ].filter(Boolean).join(' ');
}

function nodeHtml(n, p, selected) {
  const at = n.def;
  const style = `left:${at.x}px;top:${at.y}px;width:${n.w}px`;
  const icon = n.key === 'chapters' ? 'chapters' : n.key;
  const sw = n.auto ? `<label class="gauto" title="${n.key === 'publish' ? 'انشر لوحده لما الرندر يخلص' : 'Auto: المرحلة تكمّل لوحدها — اقفله عشان تستنى موافقتك'}">
      <input type="checkbox" role="switch" data-auto="${n.key === 'publish' ? 'publish' : n.stage}" ${autoOn(n, p) ? 'checked' : ''} aria-label="تشغيل تلقائي — ${esc(n.label)}"><span class="gsw" aria-hidden="true"></span>Auto</label>` : '';
  const openTo = n.key === 'publish' || n.key === 'thumb' ? 'render' : n.stage;
  const open = openTo ? `<button type="button" class="gopen" data-open="${openTo}" aria-label="افتح ${esc(n.label)}">${svg('open', 13)} فتح</button>` : '';
  // nodes with a stage are focusable groups (not buttons: they contain the Auto switch and the open button)
  const body = bodyHtml(n, p, {});
  const attrs = n.stage ? `data-stage="${n.stage}" role="group" tabindex="0" aria-current="${selected === n.stage}"` : 'role="group"';
  return `<div class="${nodeClass(n, selected)}" data-key="${n.key}" ${attrs} aria-label="${esc(n.label)}" style="${style}">
    ${n.key === 'script' || n.key === 'editor' ? '' : '<span class="gport in" aria-hidden="true"></span>'}
    ${n.key === 'publish' || n.key === 'editor' ? '' : '<span class="gport out" aria-hidden="true"></span>'}
    <div class="ghead">
      <span class="gic">${svg(icon)}</span>
      <span class="gtt"><span class="gname">${esc(n.label)}</span>${SUB[n.key] ? `<span class="gsub">${esc(SUB[n.key])}</span>` : ''}</span>
      <span class="gsp"></span>
      <span class="badge ${n.status}">${STATUS[n.status] || ''}</span>
      ${sw}
    </div>
    <div class="gbody" data-gbody data-h="${hashStr(body)}">${body}</div>
    <div class="gfoot"><span class="gmeta">${esc(n.meta)}</span>${open}</div>
  </div>`;
}

const fileUrl = (p, name) => `/api/projects/${encodeURIComponent(p.id)}/files/${name}?v=${encodeURIComponent(p.render?.at || p.updatedAt || '')}`;

function bodyHtml(n, p, { svc = null, previewOn = false } = {}) {
  const empty = (t) => `<p class="gempty">${esc(t)}</p>`;
  switch (n.key) {
    case 'script': {
      if (!p.script) return empty(n.status === 'running' ? 'بيكتب السكريبت…' : 'السكريبت هيتكتب هنا.');
      const ls = String(p.script.text || '').split('\n').map((x) => x.trim()).filter(Boolean);
      return `<div class="gtitle2" dir="auto">${esc(p.script.title || '')}</div>
        <div class="glines">${ls.slice(0, 4).map((l) => `<div dir="auto">${esc(l)}</div>`).join('')}${ls.length > 4 ? `<div class="gmore">+ ${ls.length - 4} سطر</div>` : ''}</div>`;
    }
    case 'voice': {
      if (!p.voice) return empty(n.status === 'running' ? 'بيسجّل الصوت…' : p.voiceMode === 'upload' ? 'مستني الملف المرفوع.' : 'الصوت هيتولّد هنا.');
      const words = p.words || [];
      const bars = Array.from({ length: 34 }, (_, i) => {
        const w = words[Math.floor((i / 34) * words.length)];
        const h = w ? 30 + ((w.text.length * 37 + i * 13) % 70) : 20 + ((i * 29) % 60);
        return `<i style="height:${h}%"></i>`;
      }).join('');
      return `<div class="gwave" aria-hidden="true">${bars}</div><div class="gsmall">${p.voiceMode === 'upload' ? 'ملف مرفوع' : esc(p.voice.source || 'ElevenLabs')}</div>`;
    }
    case 'timing': {
      if (!p.words?.length) return empty(n.status === 'running' ? 'بيظبط توقيت الكلام…' : 'توقيت كل جملة هيظهر هنا.');
      return `<div class="gtl" tabindex="0" aria-label="الجمل بتوقيتها">${lines(p).map((l) => `<div class="gtl-r"><span class="gtl-t" dir="ltr">${f1(l.start)} – ${f1(l.end)}</span><span dir="auto">${esc(l.text)}</span></div>`).join('')}</div>`;
    }
    case 'storyboard': {
      if (!p.storyboard?.scenes?.length) return empty(n.status === 'running' ? 'بيبني المشاهد…' : 'المشاهد هتظهر هنا.');
      const tags = [...new Set(p.storyboard.scenes.map((s) => s.type).filter(Boolean))].slice(0, 5);
      const first = p.storyboard.scenes[0];
      const pv = previewOn
        ? `<iframe title="معاينة حيّة للستوري بورد" src="/render.html?project=${encodeURIComponent(p.id)}&play=1&v=${hashStr(JSON.stringify([p.storyboard, p.edit || null]))}"></iframe>`
        : `<button type="button" class="gpv-btn" data-gpreview aria-label="شغّل المعاينة الحيّة"><span class="gpv-title" dir="auto">${esc(first?.title || '')}</span><span class="gpv-play">▶</span><span class="gpv-hint">معاينة حيّة</span></button>`;
      return `<div class="gchips">${tags.map((t) => `<span class="gchip">${esc(t)}</span>`).join('')}</div><div class="gpv">${pv}</div>`;
    }
    case 'chapters':
      return `<div class="gchlist">${n.rows.map((r) => `
        <div class="gchrow" data-ch="${esc(r.id)}">
          <span class="pips">${r.stages.map((s, i) => `<span class="pip ${esc(s)}" title="${STAGE_LABEL[STAGES[i]]}"></span>`).join('')}</span>
          <span class="gcht" dir="auto">${esc(r.title)}</span>
          <span class="mono">${esc(r.id)}</span>
        </div>`).join('')}</div>`;
    case 'render': {
      const engine = p.render?.engine ? (p.render.engine === 'remotion' ? 'Remotion' : 'كلاسيكي') : '';
      const prog = '<div class="gprog"><i data-gprog style="width:0%"></i></div>';
      if (p.render?.file || p.render?.frames) {
        return `<div class="gvid"><video controls preload="metadata" src="${fileUrl(p, 'video.mp4')}" aria-label="الفيديو النهائي"></video></div>
          <div class="gsmall" dir="ltr">${p.render.width || 1080}×${p.render.height || 1920} · ${p.render.fps || 30} fps${engine ? ` · ${engine}` : ''}</div>`;
      }
      return n.status === 'running' ? `${prog}<p class="gempty">بيرندر…</p>` : empty('الفيديو النهائي هيظهر هنا.');
    }
    case 'thumb': {
      const t = p.thumbnails;
      if (t?.status === 'running') return '<p class="gempty">بيعمل 3 تصميمات من الفيديو…</p>';
      if (t?.status === 'error') return `<p class="gerr">${esc(t.error || 'فشل')}</p>`;
      if (t?.status !== 'done' || !t.options?.length) return empty(p.render ? 'التصميمات بتتعمل لوحدها بعد الرندر.' : 'بتتعمل لوحدها بعد الرندر.');
      const k = t.chosen ?? 0, url = (o) => `/api/projects/${encodeURIComponent(p.id)}/files/${o.file}?v=${encodeURIComponent(t.at || '')}`;
      return `<img class="gthumb-big" src="${url(t.options[k])}" alt="الصورة المصغّرة المختارة: ${esc(VARIANT_LABEL[t.options[k].variant] || '')}">
        <div class="gthumbs" role="group" aria-label="اختار تصميم">${t.options.map((o, i) => `<button type="button" class="gthumb${i === k ? ' on' : ''}" data-gthumb="${i}" aria-pressed="${i === k}" aria-label="${esc(VARIANT_LABEL[o.variant] || o.variant)}" title="${esc(VARIANT_LABEL[o.variant] || o.variant)}"><img src="${url(o)}" alt=""></button>`).join('')}</div>`;
    }
    case 'publish': {
      const pb = p.publish || {};
      if (pb.status === 'done') return `<p class="gsmall">اتنشر (${esc(pb.privacy || '')}) على «${esc(pb.channel?.title || '')}»</p>${pb.url ? `<a class="glink" href="${esc(pb.url)}" target="_blank" rel="noopener" dir="ltr">${esc(pb.url)}</a>` : ''}`;
      if (pb.status === 'running') return `<div class="gprog"><i data-gpubprog style="width:${Math.round((pb.progress || 0) * 100)}%"></i></div><p class="gempty">بيرفع على يوتيوب…</p>`;
      if (pb.status === 'error') return `<p class="gerr">${esc(pb.error || 'فشل الرفع')}</p>`;
      if (pb.jobStatus === 'awaiting_review') return `<p class="gsmall">النشر جاهز ومستني موافقتك — افتح عشان تراجع العنوان والوصف.</p>`;
      if (pb.jobStatus === 'awaiting_account') return `<p class="gsmall">النشر مستني ربط القناة — هيبدأ لوحده أول ما تربطها.</p><button type="button" class="gconnect" data-gconnect>اربط قناتك</button>`;
      if (pb.jobStatus === 'scheduled') return `<p class="gsmall">متجدول للنشر.</p>`;
      if (svc && !svc.yt?.linked) return `<p class="gsmall">اربط قناتك على يوتيوب مرة واحدة، وبعدها أي فيديو خلصان يتنشر بضغطة (أو لوحده لو Auto شغال).</p><button type="button" class="gconnect" data-gconnect>اربط قناتك</button>`;
      if (svc?.yt?.linked) return `<p class="gsmall">مربوط بـ «${esc(svc.yt.channel?.title || 'قناتك')}»${p.render ? ' — افتح عشان تنشر.' : '.'}</p>`;
      return empty('النشر بعد الرندر.');
    }
    case 'editor':
      return `<p class="gsmall">قص، نصوص فوق الفيديو، وترتيب المشاهد.</p>`;
    default: return '';
  }
}

function hashStr(s) { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return String(h); }

/** manual (the editor hangs off the flow) · done · flow (the target is running) · error · quiet */
function edgeClass(e, m) {
  if (e.kind === 'down') return 'manual';
  const a = m.nodes.find((n) => n.key === e.a)?.status, b = m.nodes.find((n) => n.key === e.b)?.status;
  if (b === 'running') return 'flow';
  if (b === 'error') return 'error';
  if (a === 'done' && (b === 'done' || b === 'review')) return 'done';
  return '';
}
