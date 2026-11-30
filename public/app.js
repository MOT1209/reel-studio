// Reel Studio — UI shell (vanilla JS modules, RTL Arabic). All LLM/user text is inserted escaped.
import { $, esc, api, toast, diffHtml, act as actToast } from './ui.js';
import { mountEditor } from './editor.js';
import { mountGraph, STAGE_LABEL, VARIANT_LABEL, forgetView, refreshServices } from './graph.js';
import { mountLibrary } from './views/library.js';
import { mountFonts } from './views/fonts.js';
import { mountVoice } from './views/voice.js';
import { mountSkills } from './views/skills.js';
import { mountDashboard } from './views/dashboard.js';
import { mountStyles, fillStyleSelect, openProjectStyle } from './views/styles.js';

const STAGES = ['script', 'voice', 'timing', 'storyboard', 'render'];
const STAGE_AR = STAGE_LABEL;
let FONTS = [];
let editor = null; // { pid, inst }

// ---------- views (hash routing) ----------
const VIEWS = { dashboard: (el) => mountDashboard(el, { openProject: (id) => { location.hash = '#/projects'; openProject(id); } }), library: (el) => mountLibrary(el), styles: mountStyles, fonts: mountFonts, voice: mountVoice, skills: mountSkills };
async function route() {
  const v = (location.hash.match(/^#\/(\w+)/) || [])[1] || 'projects';
  const name = v in VIEWS || v === 'projects' ? v : 'projects';
  if (name !== 'projects' && editor) closeEditor();
  document.querySelectorAll('[data-view]').forEach((s) => { s.hidden = s.dataset.view !== name; });
  document.querySelectorAll('[data-nav]').forEach((a) => a.classList.toggle('on', a.dataset.nav === name));
  if (name === 'projects') refreshNewStyle(); // styles may have been created / renamed meanwhile
  if (VIEWS[name]) { const el = document.querySelector(`[data-view="${name}"]`); el.innerHTML = '<p class="hint">بيحمّل…</p>'; try { await VIEWS[name](el); } catch (e) { el.innerHTML = `<p class="err">${esc(e.message)}</p>`; } }
}
window.addEventListener('hashchange', route);
function closeEditor() { editor?.inst.destroy(); editor = null; document.querySelector('.layout')?.classList.remove('wide-editor'); }

// ---------- state ----------
let current = null; // project (public)
let es = null; // EventSource
let selStage = 'script';
const live = { llm: { script: '', storyboard: '' }, progress: null, preview: null };

// ---------- health ----------
async function health() {
  try {
    const h = await api('/api/health');
    $('#health').innerHTML = `ffmpeg <span class="${h.ffmpeg ? 'ok' : 'bad'}">${h.ffmpeg ? '✔' : '✖ مش موجود'}</span> · الخط: ${esc(h.fonts.regular)}`;
  } catch (e) { $('#health').textContent = 'السيرفر مش بيرد'; }
}

// ---------- new project ----------
function renderNewApprovals() {
  $('#newApprovals').innerHTML = STAGES.map((s) => `<label class="row"><input type="checkbox" data-appr="${s}" ${s === 'script' ? 'checked' : ''}> ${STAGE_AR[s]}</label>`).join('');
}
// channel style: "no style" / a saved style / create one; intensity only with a style
async function refreshNewStyle() { await fillStyleSelect($('#newStyle'), $('#newStyle').value); syncNewIntensity(); }function syncNewIntensity() { const on = !!$('#newStyle').value && $('#newStyle').value !== '__new'; document.querySelectorAll('input[name=newIntensity]').forEach((r) => { r.disabled = !on; }); }
$('#newStyle').addEventListener('change', () => { if ($('#newStyle').value === '__new') { $('#newStyle').value = ''; location.hash = '#/styles'; } syncNewIntensity(); });
const newStyleOption = () => ($('#newStyle').value && $('#newStyle').value !== '__new' ? { profileId: $('#newStyle').value, intensity: $('input[name=newIntensity]:checked')?.value || 'balanced' } : null);
document.querySelectorAll('input[name=voiceMode]').forEach((r) => r.addEventListener('change', () => {
  $('#voiceFile').hidden = $('input[name=voiceMode]:checked').value !== 'upload';
}));
$('#newForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#newErr').textContent = '';
  const voiceMode = $('input[name=voiceMode]:checked').value;
  const file = $('#voiceFile').files[0];
  if (voiceMode === 'upload' && !file) { $('#newErr').textContent = 'اختار ملف الصوت الأول.'; return; }
  const approvals = Object.fromEntries([...document.querySelectorAll('[data-appr]')].map((c) => [c.dataset.appr, c.checked ? 'wait' : 'auto']));
  if (newMode() === 'series') {
    try {
      const sr = await api('/api/series', { method: 'POST', body: JSON.stringify({ name: $('#seriesName').value, topics: $('#topic').value, seconds: $('#seconds').value === 'auto' ? 'auto' : Number($('#seconds').value), approvals, options: { publish: !!$('#newPublish')?.checked, dialect: $('#dialect').value, research: $('#research').checked, platform: $('#newPlatform').value } }) });
      $('#topic').value = ''; updateTopicCount();
      toast(`اتعملت سلسلة «${sr.name}» من ${sr.projects.length} مواضيع — هتتعمل واحد ورا التاني`);
      await loadProjects();
      if (sr.projects[0]) openProject(sr.projects[0].id);
    } catch (err) { $('#newErr').textContent = err.message; }
    return;
  }
  try {
    const p = await api('/api/projects', { method: 'POST', body: JSON.stringify({ topic: $('#topic').value, seconds: $('#seconds').value === 'auto' ? 'auto' : Number($('#seconds').value), approvals, voiceMode, autostart: voiceMode !== 'upload', options: { publish: !!$('#newPublish')?.checked, dialect: $('#dialect').value, research: $('#research').checked, platform: $('#newPlatform').value, style: newStyleOption() } }) });
    if (voiceMode === 'upload') {
      await api(`/api/projects/${p.id}/upload`, { method: 'POST', body: file, headers: { 'Content-Type': file.type || 'audio/mpeg', 'X-Filename': encodeURIComponent(file.name) } });
      await api(`/api/projects/${p.id}/run`, { method: 'POST' });
    }
    $('#topic').value = '';
    await loadProjects();
    openProject(p.id);
  } catch (err) { $('#newErr').textContent = err.message; }
});

// ---------- project list ----------
async function loadProjects() {
  const { projects } = await api('/api/projects');
  $('#projects').innerHTML = projects.length ? projects.map((p) => `
    <li data-id="${esc(p.id)}" class="${current?.id === p.id ? 'active' : ''}">
      <div class="t">${esc(p.title || p.topic)}</div>
      <div class="m">${STAGES.map((s) => `<span class="pip ${esc(p.statuses[s])}" title="${STAGE_AR[s]}"></span>`).join('')} · ${p.seconds === 'auto' ? 'أوتو' : p.seconds >= 90 ? Math.round(p.seconds / 60) + ' دقيقة' : p.seconds + ' ث'}${p.chapters ? ` · ${p.chapters} فصل` : ''}${p.series ? ` · <span class="sbadge" title="${esc(p.series.name)}">سلسلة ${p.series.index}/${p.series.total}</span>` : ''} · ${esc(p.createdAt.slice(0, 10))}</div>
    </li>`).join('') : '<li class="hint">لسه مفيش مشاريع.</li>';
  document.querySelectorAll('#projects li[data-id]').forEach((li) => li.addEventListener('click', () => openProject(li.dataset.id)));
  loadSeries().catch(() => {});
}

// ---------- series (many topics, one queue) ----------
const newMode = () => document.querySelector('input[name=newMode]:checked')?.value || 'one';
const SERIES_STATE = { done: 'خلص', running: 'شغال…', queued: 'في الطابور', review: 'مستني موافقتك', error: 'خطأ', idle: 'متوقف' };
function updateTopicCount() {
  const el = $('#topicCount');
  if (newMode() !== 'series') { el.hidden = true; return; }
  const n = new Set($('#topic').value.split('\n').map((x) => x.replace(/^\s*(?:[-*•·]|\d+[.)-])\s*/, '').trim()).filter(Boolean)).size;
  el.hidden = false;
  el.textContent = n ? `${n} موضوع — هيتعملوا واحد ورا التاني` : 'اكتب موضوع في كل سطر (من 2 لـ 30)';
  $('#newSubmit').textContent = n ? `ابدأ السلسلة (${n}) ▶` : 'ابدأ السلسلة ▶';
}
function applyNewMode() {
  const series = newMode() === 'series';
  $('#seriesNameRow').hidden = !series;
  $('#topicLabel').textContent = series ? 'المواضيع — موضوع في كل سطر' : 'الموضوع';
  $('#topic').rows = series ? 7 : 2;
  $('#topic').placeholder = series ? 'ليه بنتاوب؟\nليه البحر مالح؟\nليه السما زرقا؟' : 'مثلاً: ليه بنتاوب لما حد يتاوب؟';
  // a series is voiced with TTS: an uploaded recording belongs to one topic
  $('#voiceFieldset').hidden = series;
  if (series) { const tts = document.querySelector('input[name=voiceMode][value=tts]'); if (tts) { tts.checked = true; $('#voiceFile').hidden = true; } }
  if (!series) $('#newSubmit').textContent = 'ابدأ ▶';
  updateTopicCount();
}
document.querySelectorAll('input[name=newMode]').forEach((r) => r.addEventListener('change', applyNewMode));
$('#topic').addEventListener('input', updateTopicCount);

let seriesPoll = null;
const seriesOpen = new Map(); // series id → opened/closed by the user (kept across refreshes)
async function loadSeries() {
  const { series } = await api('/api/series');
  // the refresh rebuilds the panel: remember which control had keyboard focus, to put it back
  const ae = document.activeElement, list = $('#seriesList');
  const focusSel = ae && list.contains(ae) ? (ae.dataset.seriesOpen ? `[data-series-open="${CSS.escape(ae.dataset.seriesOpen)}"]`
    : ae.dataset.seriesRun ? `[data-series-run="${CSS.escape(ae.dataset.seriesRun)}"]` : ae.dataset.seriesStop ? `[data-series-stop="${CSS.escape(ae.dataset.seriesStop)}"]`
      : ae.tagName === 'SUMMARY' ? `details[data-series="${CSS.escape(ae.parentElement.dataset.series)}"] > summary` : null) : null;
  $('#seriesPanel').hidden = !series.length;
  $('#seriesList').innerHTML = series.map((sr) => {
    const c = sr.counts, pct = c.total ? Math.round((100 * c.done) / c.total) : 0;
    const chips = [['running', c.running], ['queued', c.queued], ['review', c.review], ['error', c.error]].filter(([, k]) => k).map(([s, k]) => `<span class="schip ${s}">${SERIES_STATE[s]} ${k}</span>`).join('');
    const btn = sr.active ? `<button type="button" class="small" data-series-stop="${esc(sr.id)}">■ إيقاف</button>`
      : c.idle + c.error > 0 ? `<button type="button" class="small" data-series-run="${esc(sr.id)}" title="يكمّل المواضيع اللي ما خلصتش (اللي مستنية موافقتك بتفضل مستنياك)">▶ كمّل</button>` : '';
    // open while it works or needs the user (approval, error), unless the user opened/closed it by hand
    const open = seriesOpen.has(sr.id) ? seriesOpen.get(sr.id) : sr.active || c.review > 0 || c.error > 0;
    return `<details class="series" data-series="${esc(sr.id)}" ${open ? 'open' : ''}><summary><b>${esc(sr.name)}</b> <span class="hint">${c.done}/${c.total} خلصوا${c.review ? ` · ${c.review} مستني موافقتك` : ''}</span></summary>
      <div class="bar" aria-label="تقدّم السلسلة ${pct}%"><i style="width:${pct}%"></i></div>
      <div class="schips">${chips}${btn}</div>
      <ol class="slist">${sr.projects.map((x) => `<li><button type="button" class="slink${current?.id === x.id ? ' on' : ''}" data-series-open="${esc(x.id)}"><span dir="auto">${esc(x.title || x.topic)}</span><span class="sstate ${x.state}">${SERIES_STATE[x.state] || ''}</span></button></li>`).join('')}</ol>
    </details>`;
  }).join('');
  // a click on the header is the user's choice ("toggle" also fires when a series is rendered open)
  document.querySelectorAll('details[data-series] > summary').forEach((sm) => sm.addEventListener('click', () => seriesOpen.set(sm.parentElement.dataset.series, !sm.parentElement.open)));
  document.querySelectorAll('[data-series-open]').forEach((b) => b.addEventListener('click', () => openProject(b.dataset.seriesOpen)));
  document.querySelectorAll('[data-series-run]').forEach((b) => b.addEventListener('click', () => act(() => api(`/api/series/${b.dataset.seriesRun}/run`, { method: 'POST' })).then(loadProjects)));
  document.querySelectorAll('[data-series-stop]').forEach((b) => b.addEventListener('click', () => act(() => api(`/api/series/${b.dataset.seriesStop}/stop`, { method: 'POST' })).then(loadProjects)));
  // stop and resume swap places in the same series: a focused one passes the focus to the other
  const sid = ae?.dataset?.seriesRun || ae?.dataset?.seriesStop;
  if (focusSel) (list.querySelector(focusSel) || (sid ? list.querySelector(`details[data-series="${CSS.escape(sid)}"] :is([data-series-run], [data-series-stop])`) : null))?.focus();
  // the open project's events refresh the list; a series working on other projects needs its own refresh
  clearTimeout(seriesPoll);
  if (series.some((sr) => sr.active)) seriesPoll = setTimeout(() => loadProjects().catch(() => {}), 4000);
}

// ---------- project view ----------
function openProject(id) {
  if (es) es.close();
  if (editor && editor.pid !== id) closeEditor();
  live.llm = { script: '', storyboard: '' }; live.progress = null; live.preview = null;
  es = new EventSource(`/api/projects/${encodeURIComponent(id)}/events`);
  es.addEventListener('state', (ev) => {
    const p = JSON.parse(ev.data);
    const first = !current || current.id !== p.id;
    current = p;
    if (first) selStage = STAGES.find((s) => ['running', 'review', 'error'].includes(p.stages[s].status)) || (p.stages.render.status === 'done' ? 'render' : 'script');
    if (p.running && selStage !== p.running && !userPicked && selStage !== 'editor') selStage = p.running;
    // don't wipe a field the user is typing in; re-render when they leave it
    const ae = document.activeElement;
    if (!first && ae && $('#stagePanel')?.contains(ae) && /^(TEXTAREA|INPUT)$/.test(ae.tagName) && !['file', 'checkbox', 'radio'].includes(ae.type)) { // only text being typed
      ae.addEventListener('blur', (ev) => {
        // leaving the field for a button in the panel: rebuild after that button's click (or when it is left), or
        // the click would land on a button the rebuild already removed
        const next = ev.relatedTarget;
        if (next?.tagName === 'BUTTON' && $('#stagePanel')?.contains(next)) {
          const later = () => setTimeout(() => render(), 0);
          next.addEventListener('click', later, { once: true });
          next.addEventListener('blur', later, { once: true });
        } else render();
      }, { once: true });
      loadProjects();
      return;
    }
    render();
    loadProjects();
  });
  es.addEventListener('log', (ev) => {
    const { stage, line } = JSON.parse(ev.data);
    if (!current) return;
    (stage === 'publish' ? (current.publish = current.publish || { log: [] }).log : current.stages[stage].log).push(line);
    if (stage === selStage) { const el = $('#log'); if (el) { el.textContent += line + '\n'; el.scrollTop = el.scrollHeight; } }
  });
  es.addEventListener('llm', (ev) => {
    const { stage, delta, reset } = JSON.parse(ev.data);
    if (reset) live.llm[stage] = '';
    if (delta) live.llm[stage] += delta;
    const el = $(`#stream-${stage}`);
    if (el) { el.textContent = live.llm[stage]; el.scrollTop = el.scrollHeight; }
  });
  es.addEventListener('progress', (ev) => {
    const pg = JSON.parse(ev.data);
    if (pg.stage === 'publish') { const b = pg.job && document.querySelector(`.pubjob[data-job="${pg.job}"] [data-pubbar]`); if (b) b.style.width = pg.frame + '%'; graph?.setProgress(pg.frame, 'publish'); return; }
    live.progress = pg;
    const pct = (100 * live.progress.frame) / live.progress.total;
    graph?.setProgress(pct);
    const b = $('#renderBar'); if (b) b.style.width = pct.toFixed(1) + '%';
    const t = $('#renderPct'); if (t) t.textContent = `${live.progress.frame} / ${live.progress.total} فريم`;
  });
  es.addEventListener('preview', (ev) => {
    live.preview = 'data:image/jpeg;base64,' + JSON.parse(ev.data).jpeg;
    const img = $('#livePreview'); if (img) img.src = live.preview;
  });
}
let userPicked = false;

/** A click on a canvas node selects the stage whose panel is shown below (the canvas itself writes nothing). */
function selectStage(s) {
  if (s === 'editor' && !(current && current.storyboard && current.words)) { toast('المحرر بيتفتح بعد ما الستوري بورد يخلص', 'bad'); return; }
  if (selStage === 'editor' && s !== 'editor') closeEditor();
  selStage = s; userPicked = true; render();
}
/** a node's "فتح": select its stage and bring its panel (or the editor) into view under the canvas */
function openStage(s) {
  selectStage(s);
  if (s === 'editor' && !(current && current.storyboard && current.words)) return;
  $('#projectBody')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}
let graph = null; // the node canvas instance (kept so progress/state events patch it instead of rebuilding it)
let shellPid = null; // which project the shell (header + canvas host + body slot) was built for

/** The control that had keyboard focus inside the canvas, as a selector the new markup can match. */
function focusedIn(host) {
  const a = document.activeElement;
  if (!a || !host.contains(a)) return null;
  if (a.id) return '#' + CSS.escape(a.id);
  if (a.dataset?.stage) return `.gnode[data-stage="${a.dataset.stage}"]`;
  if (a.dataset?.auto) return `[data-auto="${a.dataset.auto}"]`;
  if (a.dataset?.open) return `[data-open="${a.dataset.open}"]`;
  if (a.dataset?.gz) return `[data-gz="${a.dataset.gz}"]`;
  if (a.dataset?.gmode) return `[data-gmode="${a.dataset.gmode}"]`;
  for (const k of ['data-gfit', 'data-greset', 'data-gfull', 'data-gconnect', 'data-gpreview']) if (a.hasAttribute?.(k)) return `[${k}]`;
  return null;
}

/** Patch the canvas in place; rebuild it only when its shape changed (a stage or the publish node appeared). */
function refreshGraph(p) {
  const host = $('#graphHost');
  if (!host) return;
  if (graph && graph.host === host && graph.projectId === p.id && graph.update(p, selStage)) return;
  // a re-mount throws the old nodes away, so put keyboard focus back on the same control afterwards
  const focus = focusedIn(host);
  graph?.destroy();
  graph = mountGraph(host, p, { selected: selStage, onSelect: selectStage, onOpen: openStage, onApproval: setApproval, onPublishAuto: setPublishAuto,
    onConnect: () => openSettings('youtube').catch((e) => toast(e.message, 'bad')), onThumb: chooseThumb });
  patchRun(p); // the run button lives in the new canvas: create it before focus goes back to it
  if (focus) host.querySelector(focus)?.focus();
}

/** The project shell is built once per project: SSE state events patch it, they never wipe the canvas. */
function buildShell(p) {
  $('#main').innerHTML = `
    <div class="phead" id="phead">
      <div>
        <h2 id="ptitle"></h2>
        <div class="sub" id="psub"></div>
      </div>
      <div class="btns">
        <button class="ghost small" id="btnStyle" title="أسلوب القناة وتقرير التطابق">🎨 الأسلوب</button>
        <button class="ghost small" data-pall="auto" title="كل المراحل تكمّل لوحدها">كله تلقائي</button>
        <button class="ghost small" data-pall="wait" title="كل مرحلة تستنى موافقتك">كله بموافقتي</button>
        <button id="btnDelete" class="ghost danger">حذف</button>
      </div>
    </div>
    <div class="graph-card" id="graphHost"></div>
    <div id="projectBody"></div>`;
  shellPid = p.id;
  graph?.destroy(); graph = null; // the old host is gone with the old markup
  document.querySelectorAll('[data-pall]').forEach((b) => b.addEventListener('click', () =>
    act(() => api(`/api/projects/${current.id}/approvals`, { method: 'PUT', body: JSON.stringify(Object.fromEntries(STAGES.map((s) => [s, b.dataset.pall]))) }))));
  $('#btnStyle').addEventListener('click', () => openProjectStyle(current, { onChange: (np) => { if (current?.id === np.id) { current = np; render(); } } }));
  $('#btnDelete').addEventListener('click', async () => {
    if (!confirm('تحذف المشروع ده وكل ملفاته؟')) return;
    const pid = current.id;
    // a refused delete keeps the project, its canvas layout and the open view
    if ((await act(() => api(`/api/projects/${pid}`, { method: 'DELETE' }))) === undefined) return;
    forgetView(pid);
    closeEditor(); if (es) es.close(); current = null; shellPid = null; graph?.destroy(); graph = null;
    $('#main').innerHTML = '<div class="empty">اتحذف.</div>'; loadProjects();
  });
}

function patchShell(p) {
  const title = $('#ptitle');
  if (title) title.textContent = p.script?.title || p.topic;
  const sub = $('#psub');
  if (sub) sub.innerHTML = `${esc(p.topic)} · ${p.seconds === 'auto' ? 'مدة أوتو' : p.seconds >= 90 ? Math.round(p.seconds / 60) + ' دقيقة' : p.seconds + ' ثانية'}${p.chapters?.length ? ` · ${p.chapters.length} فصول (${p.chapterProgress?.done || 0} خلصوا)` : ''} · ${p.voiceMode === 'upload' ? 'صوت مرفوع' : 'ElevenLabs'} · <span class="mono">${esc(p.id)}</span>`;
}
/** ▶ run / ■ cancel live in the canvas' top bar (the slot is re-created when the canvas remounts) */
function patchRun(p) {
  const slot = document.querySelector('#graphHost [data-grun]');
  if (!slot) return;
  const html = runBtns(p);
  if (slot.dataset.h === html) return; // unchanged: keep the button (and its keyboard focus)
  slot.dataset.h = html; slot.innerHTML = html; bindRunBtns(p);
}
// a canvas switch shows the new value at once; if the server refuses it, put the switch back to the saved value
async function canvasWrite(req) {
  const r = await act(req);
  if (r === undefined) graph?.resync();
  return r;
}
const thumbDraft = new Map(); // project id → thumbnail text typed but not sent yet
/** pick a thumbnail design (canvas or render panel); on a published video it also replaces the one on YouTube */
function chooseThumb(k) {
  const pid = current.id;
  return canvasWrite(() => api(`/api/projects/${pid}/thumbnail`, { method: 'PUT', body: JSON.stringify({ choice: k }) }));
}
function setPublishAuto(on) {
  const pid = current.id;
  return canvasWrite(() => api(`/api/projects/${pid}/options`, { method: 'PUT', body: JSON.stringify({ publish: on }) }));
}
function setApproval(stage, wait) {
  const pid = current.id;
  return canvasWrite(() => api(`/api/projects/${pid}/approvals`, { method: 'PUT', body: JSON.stringify({ [stage]: wait ? 'wait' : 'auto' }) }));
}

function render() {
  const p = current;
  if (!p) return;
  // the editor keeps its own state (and its preview iframe): only refresh the chrome around it
  if (selStage === 'editor' && editor?.pid === p.id && $('#editorHost')) {
    patchShell(p); refreshGraph(p); patchRun(p);
    return;
  }
  if (shellPid !== p.id || !$('#phead')) buildShell(p);
  patchShell(p);
  refreshGraph(p);
  patchRun(p);
  const layout = document.querySelector('.layout');
  if (selStage === 'editor') {
    layout?.classList.add('wide-editor'); // the editor needs the full width
    $('#projectBody').innerHTML = '<div id="editorHost"></div>';
    if (!FONTS.length) api('/api/fonts').then((r) => { FONTS = r.fonts; }).catch(() => {});
    editor = { pid: p.id, inst: mountEditor($('#editorHost'), p, { fonts: FONTS }) };
  } else {
    layout?.classList.remove('wide-editor');
    $('#projectBody').innerHTML = `<div class="work">
      <div class="panel" id="stagePanel"></div>
      <div class="panel">
        <h3>السجل — ${STAGE_AR[selStage]}</h3>
        <div class="log" id="log"></div>
      </div>
    </div>`;
    const log = $('#log'); log.textContent = p.stages[selStage].log.join('\n') + '\n'; log.scrollTop = log.scrollHeight;
    renderStagePanel();
  }
}
const runBtns = (p) => (p.running ? `<button type="button" id="btnCancel" class="danger">■ إلغاء (${STAGE_AR[p.running]})</button>`
  : `<button type="button" id="btnRun" class="primary">▶ ${STAGES.every((s) => (p.stages[s]?.status || 'idle') === 'idle') ? 'تشغيل' : 'كمّل'}</button>`);
function bindRunBtns(p) {
  $('#btnRun')?.addEventListener('click', () => act(() => api(`/api/projects/${p.id}/run`, { method: 'POST' })));
  $('#btnCancel')?.addEventListener('click', () => act(() => api(`/api/projects/${p.id}/cancel`, { method: 'POST' })));
}

const act = (fn) => actToast(fn);

function stageButtons(s) {
  const p = current, st = p.stages[s];
  const busy = p.running === s;
  return `<div class="tools">
    ${st.status === 'review' ? `<button class="primary" data-approve="${s}">✔ موافق — كمّل</button>` : ''}
    <button data-rerun="${s}" ${busy ? 'disabled' : ''}>↻ إعادة ${STAGE_AR[s]}</button>
    ${busy ? `<button class="danger" data-cancel>■ إلغاء</button>` : ''}
  </div>${st.error ? `<p class="err">${esc(st.error)}</p>` : ''}`;
}

function bindStageButtons() {
  const p = current;
  document.querySelectorAll('[data-approve]').forEach((b) => b.addEventListener('click', () => act(() => api(`/api/projects/${p.id}/stages/${b.dataset.approve}/approve`, { method: 'POST' }))));
  document.querySelectorAll('[data-rerun]').forEach((b) => b.addEventListener('click', () => act(() => api(`/api/projects/${p.id}/stages/${b.dataset.rerun}/rerun`, { method: 'POST' }))));
  document.querySelectorAll('[data-cancel]').forEach((b) => b.addEventListener('click', () => act(() => api(`/api/projects/${p.id}/cancel`, { method: 'POST' }))));
}

const fmt = (t) => Number(t).toFixed(2);
async function loadEstimate(pid) {
  const el = document.getElementById('estCard');
  if (!el) return;
  try {
    const { estimate: e } = await api(`/api/projects/${pid}/estimate`);
    // the render rate is measured, not promised: show the range (fast / slow end)
    const mins = (x) => (x < 1 ? '<1' : String(Math.round(x)));
    const lo = mins(e.renderMinutesMin ?? e.renderMinutes), hi = mins(e.renderMinutesMax ?? e.renderMinutes);
    const tokens = e.llmTokens >= 1000 ? `${Math.round(e.llmTokens / 1000)}k` : e.llmTokens;
    el.innerHTML = `تقدير قبل الرندر: <b>${lo === hi ? `~${hi}` : `${lo}–${hi}`} دقيقة</b> · ${e.words} كلمة · ${e.ttsCharacters} حرف TTS · ${tokens} توكن · ~${e.diskMB} MB`
      + (e.cost ? ` · <b>~$${e.cost.total}</b>` : '')
      + ` <span class="hint">(${esc(e.basis)})</span>`;
  } catch (err) { el.textContent = 'التقدير مش متاح: ' + err.message; }
}

function renderStagePanel() {
  const p = current, s = selStage, st = p.stages[s], el = $('#stagePanel');
  const file = (n) => `/api/projects/${encodeURIComponent(p.id)}/files/${n}?v=${encodeURIComponent(p.updatedAt || '')}`;
  let html = `<h3>${STAGE_AR[s]}</h3>${stageButtons(s)}`;
  if (s === 'script') {
    if (st.status === 'running' || (!p.script && live.llm.script)) html += `<div class="stream" id="stream-script">${esc(live.llm.script)}</div>`;
    if (p.script) {
      html += `<label>العنوان <input id="edTitle" value="${esc(p.script.title)}"></label>
        <label>السكريبت (كل سطر = جملة كابشن) — ${p.script.words} كلمة ≈ ${(p.script.words / 2.6).toFixed(0)} ث
          <textarea id="edText" rows="10">${esc(p.script.text)}</textarea></label>
        <label>المصادر (سطر لكل مصدر) <textarea id="edSources" rows="3" dir="auto">${esc((p.script.sources || []).join('\n'))}</textarea></label>
        <div class="tools"><button id="saveScript" ${p.running ? 'disabled' : ''}>💾 حفظ التعديل</button><span class="hint">الحفظ بيعيد المراحل اللي بعده.</span></div>
        <div class="artools"><span class="hint">أدوات العربي على السكريبت:</span>
          <button class="small" data-arop="analyze">تحليل</button>
          <button class="small ai" data-arop="correct">✦ تصحيح</button><button class="small ai" data-arop="tashkeel">✦ تشكيل</button>
          <button class="small ai" data-arop="msa">✦ للفصحى</button><button class="small ai" data-arop="egyptian">✦ للمصري</button><button class="small ai" data-arop="levantine">✦ للشامي</button><button class="small ai" data-arop="gulf">✦ للخليجي</button><button class="small ai" data-arop="simplify">✦ تبسيط</button>
          <button class="small" data-arop="strip-tashkeel">شيل التشكيل</button></div>
        <div id="arProposal"></div>`;
    }
    if (p.research) {
      const C = { high: 'عالية', medium: 'متوسطة', low: 'ضعيفة' };
      html += `<details class="research" ${p.research.facts.length ? '' : 'hidden'}><summary>ملاحظات البحث — <b>غير متحقق منها</b> (${p.research.facts.length})</summary>
        <p class="warn">دي ملاحظات من الـ LLM للكاتب. اتأكد من أي معلومة من مصدر موثوق قبل النشر.</p>
        <ul>${p.research.facts.map((f) => `<li><span class="conf ${esc(f.confidence)}">${C[f.confidence] || ''}</span> <span dir="ltr">${esc(f.claim)}</span>${f.source ? ` <span class="hint">— مصدر للمراجعة: ${esc(f.source)}</span>` : ''}</li>`).join('')}</ul>
        ${p.research.misconceptions?.length ? `<p class="hint">مفاهيم غلط شائعة: ${p.research.misconceptions.map(esc).join(' · ')}</p>` : ''}</details>`;
    }
  } else if (s === 'voice') {
    html += `<fieldset><legend>مصدر الصوت</legend>
      <label class="row"><input type="radio" name="vm" value="tts" ${p.voiceMode === 'tts' ? 'checked' : ''}> ElevenLabs</label>
      <label class="row"><input type="radio" name="vm" value="upload" ${p.voiceMode === 'upload' ? 'checked' : ''}> ملف مرفوع ${p.upload ? `— ${esc(p.upload.name || p.upload.file)}` : ''}</label>
      <input type="file" id="upVoice" accept="audio/*,video/mp4"> </fieldset>`;
    if (p.voice) html += `<audio controls src="${file('voice.mp3')}" style="width:100%"></audio><p class="hint">${fmt(p.voice.duration)} ث · ${p.voice.source}</p>`;
  } else if (s === 'timing') {
    if (p.words) {
      html += `<p class="hint">${p.words.length} كلمة · متوسط التطابق ${Math.round((p.timing?.matchAvg || 0) * 100)}% · <span style="color:var(--warning)">${p.timing?.weak || 0} ضعيفة</span> (عليها إطار برتقالي). تقدر تعدّل بداية أي كلمة بالثواني.</p>
        <div class="words">${p.words.map((w) => `<span class="word ${w.weak ? 'weak' : ''}">${esc(w.text)}<input data-w="${w.i}" value="${fmt(w.start)}"></span>`).join('')}</div>
        <div class="tools"><button id="saveTiming" ${p.running ? 'disabled' : ''}>💾 حفظ التوقيت</button>
          <a class="btnlink" href="/api/projects/${esc(p.id)}/subtitles.srt" download>⬇ ترجمة SRT</a><a class="btnlink" href="/api/projects/${esc(p.id)}/subtitles.vtt" download>⬇ ترجمة VTT</a></div>`;
    }
  } else if (s === 'storyboard') {
    if (st.status === 'running' || (!p.storyboard && live.llm.storyboard)) html += `<div class="stream mono" id="stream-storyboard">${esc(live.llm.storyboard)}</div>`;
    if (p.storyboard) {
      const words = p.words || [];
      html += `<div class="scenes">${p.storyboard.scenes.map((sc, i) => `<div class="scene"><b>${i + 1}. ${esc(sc.type)} / ${esc(sc.template)}</b> @ ${esc(words[sc.at]?.text || sc.at)} (${fmt(words[sc.at]?.start || 0)} ث) — ${esc(sc.title)}
        <span class="hint">${sc.items.map((it) => `${esc(it.label)}${it.icon ? ` [${esc(it.icon)}→${esc(p.iconKeys?.[it.icon] || '?')}]` : ''}`).join(' · ')}${sc.organ ? ` · organ: ${esc(sc.organ)}` : ''}${sc.value != null ? ` · ${sc.value}/${sc.max} ${esc(sc.unit)}` : ''}</span></div>`).join('')}</div>
        ${p.storyboardFixes?.length ? `<details><summary class="hint">تصليحات تلقائية (${p.storyboardFixes.length})</summary><ul class="fixes">${p.storyboardFixes.map((f) => `<li>${esc(f)}</li>`).join('')}</ul></details>` : ''}
        <label>JSON (تقدر تعدّله) <textarea id="edSb" rows="12" class="mono">${esc(JSON.stringify(p.storyboard, null, 1))}</textarea></label>
        <div class="tools"><button id="saveSb" ${p.running ? 'disabled' : ''}>💾 حفظ وتحقق</button><button class="primary" data-goto="editor">✎ افتح في المحرر</button></div>
        <h4>معاينة حيّة (من غير رندر)</h4>
        <div class="preview"><iframe src="/render.html?project=${encodeURIComponent(p.id)}&play=1&v=${encodeURIComponent(p.updatedAt || '')}"></iframe></div>`;
    }
  } else if (s === 'render') {
    // before the render starts: what it will take (see /api/projects/:id/estimate)
    if (!p.render && st.status !== 'running') html += '<p class="hint" id="estCard">تقدير قبل الرندر: بنحسب…</p>';
    if (st.status === 'running') {
      html += `<div class="bar"><i id="renderBar" style="width:${live.progress ? (100 * live.progress.frame / live.progress.total).toFixed(1) : 0}%"></i></div><p class="hint" id="renderPct"></p>
        <div class="preview"><img id="livePreview" src="${live.preview || ''}" alt=""></div>`;
    } else if (p.render) {
      html += `<div class="preview"><video controls src="${file('video.mp4')}"></video></div>
        <div class="tools"><a href="${file('video.mp4')}" download="${esc(p.id)}.mp4"><button>⬇ تحميل MP4</button></a></div>
        <p class="hint">${fmt(p.render.duration)} ث · ${p.render.frames} فريم · ${p.render.width || 1080}×${p.render.height || 1920} (${esc(p.render.aspect || '9:16')}) · ${p.render.fps} fps · ${p.render.codec === 'h265' ? 'H.265' : 'H.264'}${p.render.bitrate ? ` ${p.render.bitrate / 1000} Mbps` : ''} · −14 LUFS${p.render.engine ? ` · محرك ${p.render.engine === 'remotion' ? 'Remotion' : 'كلاسيكي'}${p.render.fallbackFrom ? ` (بديل عن ${esc(p.render.fallbackFrom)})` : ''}${p.render.renderSeconds ? ` · ${p.render.renderSeconds} ث رندر` : ''}` : ''}${p.render.exported ? `<br>اتنسخ في: <span dir="ltr">${esc(p.render.exported)}</span>` : ''}</p>
        <div class="tools"><button data-goto="editor">✎ عدّل في المحرر</button><a class="btnlink" href="/api/projects/${esc(p.id)}/subtitles.srt" download>SRT</a><a class="btnlink" href="/api/projects/${esc(p.id)}/subtitles.vtt" download>VTT</a></div>
        ${p.render.credits?.length ? `<div class="sources"><h4>حقوق الصور والموسيقى (أضفها للوصف)</h4>${p.render.credits.map((c) => `<div dir="auto">${esc(c)}</div>`).join('')}</div>` : ''}
        <h4>Contact sheet</h4><div class="preview"><img src="${file('contact.jpg')}" alt="contact sheet"></div>`;
    }
  }
  if (s === 'render' && p.render) {
    // thumbnails: made from the video after every render; the chosen one is uploaded with the video
    const t = p.thumbnails || {}, tv = encodeURIComponent(t.at || '');
    html += `<div class="thumbs" id="thumbSection"><h4>الصورة المصغّرة (يوتيوب)</h4>
      <div class="row2"><input id="thumbText" maxlength="70" dir="auto" value="${esc((thumbDraft.get(p.id) ?? t.text ?? p.script?.title ?? '').slice(0, 70))}" aria-label="النص اللي على الصورة المصغّرة">
        <button id="btnThumbs" ${t.status === 'running' ? 'disabled' : ''}>${t.status === 'running' ? 'بيتعمل…' : '↻ اعمل التصميمات'}</button></div>
      <p class="hint">حط كلمة بين نجمتين (مثلاً: ليه *السما* زرقا؟) عشان تتلوّن؛ من غير نجوم آخر كلمة هي اللي بتتلوّن. المختارة بتترفع مع الفيديو، ولو الفيديو اتنشر بالفعل بتتغيّر على يوتيوب كمان.</p>
      ${t.status === 'error' ? `<p class="err">${esc(t.error)}</p>` : ''}
      ${t.status === 'done' ? `<div class="thumbgrid" role="group" aria-label="التصميمات">${t.options.map((o, i) => `<button type="button" class="thumbopt${i === (t.chosen ?? 0) ? ' on' : ''}" data-thumb="${i}" aria-pressed="${i === (t.chosen ?? 0)}">
          <img src="${file(o.file).replace(/\?v=.*$/, '')}?v=${tv}" alt="${esc(VARIANT_LABEL[o.variant] || o.variant)}"><span>${esc(VARIANT_LABEL[o.variant] || o.variant)}${i === (t.chosen ?? 0) ? ' ✔' : ''}</span></button>`).join('')}</div>
        <div class="tools"><a class="btnlink" href="${file(t.options[t.chosen ?? 0].file).replace(/\?v=.*$/, '')}?v=${tv}" download="${esc(p.id)}-thumbnail.jpg">⬇ تحميل المختارة</a></div>` : ''}
      ${p.publish?.thumbnail?.error ? `<p class="err">${esc(p.publish.thumbnail.error)}</p>` : ''}</div>`;
    html += publishPanel(p);
  }
  if (p.script?.sources?.length && s === 'render') html += `<div class="sources"><h4>المصادر</h4>${p.script.sources.map((x) => `<div>${esc(x)}</div>`).join('')}</div>`;
  el.innerHTML = html;
  if (s === 'render' && !p.render && st.status !== 'running') loadEstimate(p.id);
  bindStageButtons();
  // what the user typed survives a re-render (a state event while they type re-renders on blur) until it is sent
  $('#thumbText')?.addEventListener('input', (e) => thumbDraft.set(p.id, e.target.value));
  $('#btnThumbs')?.addEventListener('click', async () => {
    const sent = $('#thumbText').value;
    const r = await act(() => api(`/api/projects/${p.id}/thumbnails`, { method: 'POST', body: JSON.stringify({ text: sent }) }));
    if (r !== undefined && thumbDraft.get(p.id) === sent) thumbDraft.delete(p.id); // keep what was typed after sending
  });
  document.querySelectorAll('[data-thumb]').forEach((b) => b.addEventListener('click', () => chooseThumb(Number(b.dataset.thumb))));
  if (s === 'render' && p.render) bindPublishPanel(p);
  document.querySelectorAll('[data-goto]').forEach((b) => b.addEventListener('click', () => { selStage = b.dataset.goto; userPicked = true; render(); }));
  document.querySelectorAll('[data-arop]').forEach((b) => b.addEventListener('click', async () => {
    const op = b.dataset.arop, text = $('#edText').value, first = $('#arProposal');
    // the panel may be rebuilt while the request runs (a state event deferred until this click): write the result to
    // the box on screen — but only in the same project and stage; a late result never shows up somewhere else
    const box = () => (first.isConnected ? first : current?.id === p.id && selStage === 'script' ? $('#arProposal') : null);
    if (op === 'analyze') {
      const r = await act(() => api('/api/arabic/analyze', { method: 'POST', body: JSON.stringify({ text }) }));
      const el = box();
      if (r && el) el.innerHTML = `<p class="hint">اللهجة: <b>${esc(r.label)}</b> · ${r.words} كلمة · ${r.sentences.length} جملة · ${r.latinTerms} مصطلح إنجليزي</p>`;
      return;
    }
    b.disabled = true; first.innerHTML = '<p class="hint">بيشتغل…</p>';
    const r = await act(() => api('/api/arabic/' + op, { method: 'POST', body: JSON.stringify({ text }) }));
    b.disabled = false;
    const el = box();
    if (!el) return;
    if (!r) { el.innerHTML = ''; return; }
    el.innerHTML = `<div class="proposal"><div class="diff" dir="auto">${diffHtml(r.diff)}</div>${r.warnings?.length ? `<p class="warn">${r.warnings.map(esc).join('<br>')}</p>` : ''}
      <div class="tools"><button class="primary" id="arApply">طبّق على السكريبت</button><button id="arDiscard">تجاهل</button><span class="hint">بعد التطبيق دوس «حفظ التعديل».</span></div></div>`;
    el.querySelector('#arApply').addEventListener('click', () => { $('#edText').value = r.text; el.innerHTML = ''; toast('اتطبق — راجع ودوس حفظ'); });
    el.querySelector('#arDiscard').addEventListener('click', () => { el.innerHTML = ''; });
  }));
  $('#saveScript')?.addEventListener('click', () => act(() => api(`/api/projects/${p.id}/stages/script`, { method: 'PUT', body: JSON.stringify({ title: $('#edTitle').value, text: $('#edText').value, sources: $('#edSources').value.split('\n').map((x) => x.trim()).filter(Boolean) }) })));
  $('#saveTiming')?.addEventListener('click', () => act(() => api(`/api/projects/${p.id}/stages/timing`, { method: 'PUT', body: JSON.stringify({ words: p.words.map((w) => ({ start: Number($(`[data-w="${w.i}"]`).value) })) }) })));
  $('#saveSb')?.addEventListener('click', () => act(() => api(`/api/projects/${p.id}/stages/storyboard`, { method: 'PUT', body: JSON.stringify({ storyboard: $('#edSb').value }) })));
  document.querySelectorAll('input[name=vm]').forEach((r) => r.addEventListener('change', () => act(() => api(`/api/projects/${p.id}/voice-mode`, { method: 'PUT', body: JSON.stringify({ mode: r.value }) }))));
  $('#upVoice')?.addEventListener('change', (e) => {
    const f = e.target.files[0]; if (!f) return;
    act(() => api(`/api/projects/${p.id}/upload`, { method: 'POST', body: f, headers: { 'Content-Type': f.type || 'audio/mpeg', 'X-Filename': encodeURIComponent(f.name) } }));
  });
}

// ---------- settings ----------
const dlg = $('#settings');
const COLOR_AR = { bg: 'الخلفية', card: 'الكارت', elev: 'العناصر', text: 'النص', sec: 'نص ثانوي', accent: 'لون أساسي', blue: 'لون تاني', success: 'نجاح', warning: 'تحذير' };
let S = null; // last loaded public settings
const field = (name) => $(`[name="${name}"]`, dlg);
function setField(name, v) {
  const el = field(name); if (!el) return;
  if (el.type === 'checkbox') el.checked = !!v;
  else if (el.tagName === 'SELECT') { const sv = String(v ?? ''); if (sv && ![...el.options].some((o) => o.value === sv)) el.add(new Option(sv, sv)); el.value = sv; }
  else el.value = v ?? '';
}
function showTab(name) {
  dlg.querySelectorAll('#setTabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === name));
  dlg.querySelectorAll('.tab').forEach((t) => { t.hidden = t.dataset.tab !== name; });
}
dlg.querySelectorAll('#setTabs button').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));

function renderColors(palette) {
  $('#colorGrid').innerHTML = Object.entries(palette).map(([k, v]) =>
    `<label><input type="color" data-color="${k}" value="${esc(v)}"> ${COLOR_AR[k] || k} <code>${esc(v)}</code></label>`).join('');
  $('#colorGrid').querySelectorAll('input').forEach((i) => i.addEventListener('input', () => { i.parentElement.querySelector('code').textContent = i.value.toUpperCase(); }));
}
$('#themeSelect').addEventListener('change', () => renderColors(S._themes[$('#themeSelect').value]));
$('#btnResetColors').addEventListener('click', () => renderColors(S._themes[$('#themeSelect').value]));
function renderDefApprovals(ap) {
  $('#defApprovals').innerHTML = STAGES.map((s) => `<label class="row"><input type="checkbox" data-defappr="${s}" ${ap[s] === 'wait' ? 'checked' : ''}> ${STAGE_AR[s]}</label>`).join('');
}
dlg.querySelectorAll('[data-defall]').forEach((b) => b.addEventListener('click', () => dlg.querySelectorAll('[data-defappr]').forEach((c) => { c.checked = b.dataset.defall === 'wait'; })));

let styleLoaded = false;
async function loadStyle() {
  const st = await api('/api/style');
  $('#styleText').value = st.style;
  styleLoaded = true;
  $('#examplesList').innerHTML = st.examples.length
    ? st.examples.map((e) => `<li><b dir="ltr">${esc(e.file)}</b><span>${esc(e.text.split('\n').slice(0, 3).join(' · '))}</span><button type="button" class="small danger" data-delex="${esc(e.file)}">حذف</button></li>`).join('')
    : '<li class="hint">لسه مفيش سكريبتات مرجعية.</li>';
  $('#examplesList').querySelectorAll('[data-delex]').forEach((b) => b.addEventListener('click', async () => {
    if (!confirm('تحذف السكريبت المرجعي ده؟')) return;
    await act(() => api('/api/style/examples/' + encodeURIComponent(b.dataset.delex), { method: 'DELETE' }));
    loadStyle();
  }));
}
$('#btnAddExample').addEventListener('click', async () => {
  const text = $('#exText').value.trim();
  if (!text) return;
  await act(() => api('/api/style/examples', { method: 'POST', body: JSON.stringify({ name: $('#exName').value, text }) }));
  $('#exText').value = ''; $('#exName').value = '';
  loadStyle();
});

async function openSettings(tab = 'keys') {
  $('#settingsErr').textContent = '';
  dlg.querySelectorAll('.testres').forEach((x) => { x.textContent = ''; x.className = 'testres'; });
  S = await api('/api/settings');
  for (const sec of ['llm', 'elevenlabs', 'deepgram', 'youtube', 'pexels', 'pixabay', 'unsplash']) for (const [k, v] of Object.entries(S[sec])) {
    if (k === 'apiKey' || k === 'clientSecret' || k === 'accessKey') { const el = field(sec + '.' + k); el.value = ''; el.placeholder = v ? `${v}  (${S._source[`${sec}.${k}`]})` : 'مش متسجل';
      // explicit delete (only a key saved here can be deleted; one that comes from .env must be removed in .env)
      const key = `${sec}.${k}`; let del = el.parentElement.querySelector('[data-del-secret]');
      if (!del) { del = document.createElement('button'); del.type = 'button'; del.className = 'small danger'; del.dataset.delSecret = key; del.textContent = 'حذف المفتاح المحفوظ'; el.after(del);
        del.addEventListener('click', async () => {
          if (!confirm('تحذف المفتاح ده من الجهاز؟')) return;
          const r = await actToast(() => api(`/api/settings/secrets/${encodeURIComponent(key)}`, { method: 'DELETE' }), 'اتحذف المفتاح');
          if (r?.stillSetBy) toast('لسه موجود في ملف .env — شيله من هناك كمان', 'bad');
          openSettings(tab);
        }); }
      del.hidden = S._source[key] !== 'settings';
    }
    else setField(`${sec}.${k}`, v);
  }
  for (const [k, src] of Object.entries(S._source)) if (src === 'env (locked)') { const el = field(k); if (el) { el.disabled = true; el.title = 'محدد من متغير بيئة'; } }
  setField('fontFolder', S.fontFolder); setField('seriesTag', S.seriesTag);
  setField('look.theme', S.look.theme); setField('look.grid', S.look.grid !== false);
  renderColors(S._palette);
  setField('audio.sfxVolume', S.audio.sfxVolume); setField('audio.whoosh', S.audio.whoosh); setField('audio.tick', S.audio.tick);
  $('#sfxVal').textContent = Math.round(S.audio.sfxVolume * 100) + '%';
  setField('render.fps', S.render.fps); setField('render.aspect', S.render.aspect); setField('render.resolution', S.render.resolution); setField('render.quality', S.render.quality);
  setField('render.engine', S.render.engine || 'auto'); setField('render.maxJobs', String(S.render.maxJobs || 1)); setField('render.fallback', S.render.fallback !== false);
  setField('render.codec', S.render.codec || 'h264'); setField('render.bitrate', S.render.bitrate ? String(S.render.bitrate) : ''); setField('render.outputDir', S.render.outputDir || '');
  api('/api/engines?fresh=1').then((r) => {
    $('#engineStatus').textContent = r.engines.map((e) => `${e.available ? '✓' : '✖'} ${e.name}${e.available ? '' : ` — ${e.reason}`}`).join(' · ') + ` · H.265: ${r.codecs.h265 ? 'متاح' : 'مش في ffmpeg ده'}`;
  }).catch((e) => { $('#engineStatus').textContent = e.message; });
  setField('audio.musicVolume', S.audio.musicVolume ?? 0.25); setField('audio.duck', S.audio.duck !== false);
  renderDefApprovals(S.approvals);
  styleLoaded = false;
  showTab(tab);
  dlg.showModal();
  loadYt();
  loadStyle().catch((e) => { $('#settingsErr').textContent = e.message; });
}
// a key saved or YouTube linked in the dialog changes the canvas' service dots and publish node
dlg.addEventListener('close', () => { refreshServices(); if (current && graph) { graph.destroy(); graph = null; refreshGraph(current); patchRun(current); } });
// the rail's "جديد": open the projects view and put the cursor in the new-reel topic
$('#railNew')?.addEventListener('click', () => {
  if (!location.hash.startsWith('#/projects')) location.hash = '#/projects';
  setTimeout(() => { const t = $('#topic'); t?.scrollIntoView({ block: 'center' }); t?.focus(); }, 0);
});
field('audio.sfxVolume').addEventListener('input', (e) => { $('#sfxVal').textContent = Math.round(e.target.value * 100) + '%'; });
$('#btnSettings').addEventListener('click', () => openSettings().catch((e) => alert(e.message)));

function collectSettings() {
  const body = { llm: {}, elevenlabs: {}, deepgram: {}, youtube: {}, pexels: {}, pixabay: {}, unsplash: {}, look: {}, audio: {}, render: {} };
  dlg.querySelectorAll('[name]').forEach((el) => {
    if (el.disabled) return;
    const [a, b] = el.name.split('.');
    const v = el.type === 'checkbox' ? el.checked : el.type === 'range' ? Number(el.value) : el.value;
    if (b) { if ((b === 'apiKey' || b === 'clientSecret' || b === 'accessKey') && !v) return; body[a][b] = v; } else body[a] = v;
  });
  // only colours that differ from the chosen preset are saved, so switching themes later stays clean
  const preset = S._themes[body.look.theme] || {};
  body.look.colors = {};
  dlg.querySelectorAll('[data-color]').forEach((i) => {
    if (i.value.toUpperCase() !== String(preset[i.dataset.color]).toUpperCase()) body.look.colors[i.dataset.color] = i.value;
  });
  body.approvals = Object.fromEntries([...dlg.querySelectorAll('[data-defappr]')].map((c) => [c.dataset.defappr, c.checked ? 'wait' : 'auto']));
  return body;
}
$('#btnSaveSettings').addEventListener('click', async (e) => {
  e.preventDefault();
  try {
    await api('/api/settings', { method: 'PUT', body: JSON.stringify(collectSettings()) });
    if (styleLoaded && $('#styleText').value.trim()) await api('/api/style', { method: 'PUT', body: JSON.stringify({ style: $('#styleText').value }) });
    dlg.close(); health(); applyDefaultApprovals();
  } catch (err) { $('#settingsErr').textContent = err.message; }
});
dlg.querySelectorAll('[data-test]').forEach((b) => b.addEventListener('click', async () => {
  const svc = b.dataset.test, out = $('#test-' + svc);
  out.className = 'testres wait'; out.textContent = 'بيختبر…';
  const body = {};
  dlg.querySelectorAll(`[name^="${svc}."]`).forEach((el) => { if (!el.disabled && el.value) body[el.name.split('.')[1]] = el.value; });
  try {
    const r = await api('/api/test/' + svc, { method: 'POST', body: JSON.stringify(body) });
    out.className = 'testres ' + (r.ok ? 'ok' : 'bad');
    out.textContent = (r.ok ? '✔ ' : '✖ ') + r.message;
    if (r.detail?.length) out.title = r.detail.join(', ');
  } catch (err) { out.className = 'testres bad'; out.textContent = '✖ ' + err.message; }
}));
$('#btnVoices').addEventListener('click', async () => {
  const out = $('#test-elevenlabs');
  out.className = 'testres wait'; out.textContent = 'بيحمّل…';
  try {
    const k = field('elevenlabs.apiKey').value; // save a newly typed key first so the server can use it
    if (k) await api('/api/settings', { method: 'PUT', body: JSON.stringify({ elevenlabs: { apiKey: k } }) });
    const { voices } = await api('/api/voices');
    const sel = $('#voiceSelect'), cur = sel.value;
    sel.innerHTML = voices.map((v) => `<option value="${esc(v.id)}">${esc(v.name)}${v.labels?.accent ? ' · ' + esc(v.labels.accent) : ''}</option>`).join('');
    if (cur && voices.some((v) => v.id === cur)) sel.value = cur;
    out.className = 'testres ok'; out.textContent = `✔ ${voices.length} صوت`;
  } catch (err) { out.className = 'testres bad'; out.textContent = '✖ ' + err.message; }
});

// ---------- publishing (render panel) ----------
const JOB_LABEL = {
  awaiting_account: 'مستني ربط الحساب', awaiting_review: 'مستني موافقتك', ready: 'في الطابور', scheduled: 'متجدول',
  uploading: 'بيرفع', recovering: 'بيكمّل الرفع', published: 'اتنشر', failed: 'فشل', cancelled: 'اتلغى',
};
const PLATFORM_NAME = { youtube: 'يوتيوب', tiktok: 'TikTok', facebook: 'فيسبوك', instagram: 'إنستجرام' };
const ACTIVE_JOB = new Set(['awaiting_account', 'awaiting_review', 'ready', 'scheduled', 'uploading', 'recovering']);
const fmtWhen = (iso) => { try { return new Date(iso).toLocaleString('ar-EG', { dateStyle: 'medium', timeStyle: 'short' }); } catch { return iso; } };
const kidsVal = (v) => (v === true ? 'yes' : v === false ? 'no' : '');
const kidsSelect = (id, v) => `<select id="${id}" aria-label="جمهور الفيديو"><option value="" ${v === '' ? 'selected' : ''}>جمهور الفيديو؟ (لازم تختار)</option><option value="no" ${v === 'no' ? 'selected' : ''}>مش موجّه للأطفال</option><option value="yes" ${v === 'yes' ? 'selected' : ''}>موجّه للأطفال</option></select>`;
const privSelect = (id, v) => `<select id="${id}" aria-label="الخصوصية">${['private', 'unlisted', 'public'].map((x) => `<option value="${x}" ${v === x ? 'selected' : ''}>${x === 'private' ? 'Private' : x === 'unlisted' ? 'Unlisted' : 'Public'}</option>`).join('')}</select>`;

function jobCard(j) {
  const m = j.metadata || {};
  const name = PLATFORM_NAME[j.platform] || j.platform;
  let h = `<div class="pubjob" data-job="${esc(j.id)}" data-status="${esc(j.status)}"><p><b>${esc(name)}</b>${j.accountName ? ` · «${esc(j.accountName)}»` : ''} · <span class="pill">${esc(JOB_LABEL[j.status] || j.status)}</span></p>`;
  const cancel = (label = 'إلغاء') => `<button class="small danger" data-act="cancel">${label}</button>`;
  if (j.status === 'uploading' || j.status === 'recovering') {
    h += `<div class="bar"><i data-pubbar style="width:${Math.round((j.progress || 0) * 100)}%"></i></div><p class="hint">${j.status === 'recovering' ? `بيستنى ويحاول تاني${j.nextAttemptAt ? ` (${esc(fmtWhen(j.nextAttemptAt))})` : ''} — هيكمّل من آخر جزء وصل` : 'بيرفع…'} ${cancel()}</p>`;
    if (j.error?.message) h += `<p class="hint">${esc(j.error.message)}</p>`;
  } else if (j.status === 'awaiting_review') {
    h += `<p class="hint">راجع البيانات قبل ما يتنشر — مفيش حاجة هتترفع لحد ما توافق.</p>
      <label>العنوان <input data-f="title" maxlength="100" value="${esc(m.title || '')}"></label>
      <label>الوصف <textarea data-f="description" rows="5" maxlength="5000">${esc(m.description || '')}</textarea></label>
      <div class="row2">${privSelect('', m.privacy).replace('<select id=""', '<select data-f="privacy"')}${kidsSelect('', kidsVal(m.madeForKids)).replace('<select id=""', '<select data-f="madeForKids"')}<input type="datetime-local" data-f="when" aria-label="ميعاد النشر (اختياري)"></div>
      ${j.error?.message ? `<p class="err">${esc(j.error.message)}</p>` : ''}
      <div class="tools"><button class="primary" data-act="approve">✔ وافق وانشر</button><button class="danger" data-act="reject">✖ ارفض</button></div>`;
  } else if (j.status === 'awaiting_account') {
    h += `<p class="hint">${esc(j.error?.message || 'الحساب مش مربوط. المهمة هتبدأ لوحدها أول ما تربطه.')}</p><div class="tools"><button data-act="connect">اربط ${esc(name)}</button>${cancel('إلغاء المهمة')}</div>`;
  } else if (j.status === 'scheduled' || j.status === 'ready') {
    h += `<p class="hint">${j.status === 'scheduled' ? `هيتنشر ${esc(fmtWhen(j.scheduledAt))}` : 'هيبدأ الرفع حالًا'} — «${esc(m.title || '')}»</p>${cancel()}`;
  } else if (j.status === 'failed') {
    h += `<p class="err">${esc(j.error?.message || 'فشل النشر')}</p><button data-act="retry">↻ حاول تاني</button>`;
  } else if (j.status === 'published' && j.remote?.url) {
    h += `<p>✔ اتنشر${j.remote.privacy ? ` (${esc(j.remote.privacy)})` : ''}: <a href="${esc(j.remote.url)}" target="_blank" rel="noopener" dir="ltr">${esc(j.remote.url)}</a></p>`;
  }
  for (const w of j.warnings || []) h += `<p class="hint">⚠ ${esc(w)}</p>`;
  return h + '</div>';
}

function publishPanel(p) {
  const pb = p.publish || { status: 'idle', log: [] };
  const jobs = pb.jobs || [];
  const mode = p.publishing?.mode || (p.options?.publish ? 'auto' : 'manual');
  const active = jobs.filter((j) => ACTIVE_JOB.has(j.status));
  const lastCreated = jobs.length ? jobs[jobs.length - 1].createdAt : null;
  // the cards: every job still in progress, else the jobs of the last publish (one per channel); plus every failed job
  // that nothing newer replaced on the same account, so its retry button is always reachable
  const lane = (j) => `${j.platform}|${j.accountId || ''}`;
  const replaced = (j) => jobs.some((k) => k !== j && lane(k) === lane(j) && k.createdAt > j.createdAt && (k.status === 'published' || ACTIVE_JOB.has(k.status)));
  const base = active.length ? active : jobs.filter((j) => j.createdAt.slice(0, 16) === (lastCreated || '').slice(0, 16));
  const cards = [...base, ...jobs.filter((j) => j.status === 'failed' && !base.includes(j) && !replaced(j))];
  let h = '<div class="publish" id="publishPanel"><h4>النشر</h4>';
  h += `<label class="row2">طريقة النشر <select id="pubMode" aria-label="طريقة النشر">
    <option value="manual" ${mode === 'manual' ? 'selected' : ''}>يدوي — بتنشر بنفسك</option>
    <option value="review" ${mode === 'review' ? 'selected' : ''}>مراجعة — يجهّز النشر ويستنى موافقتك</option>
    <option value="auto" ${mode === 'auto' ? 'selected' : ''}>تلقائي — ينشر أول ما الرندر يخلص</option></select></label>`;
  h += '<fieldset class="pubchannels"><legend>قنوات يوتيوب (للنشر اليدوي والتلقائي والمراجعة)</legend><div id="pubChannels" class="hint">بنحمّل القنوات…</div></fieldset>';
  h += '<details class="compat" id="pubCompatBox" open><summary>توافق الفيديو مع المنصات</summary><div id="pubCompat" class="hint">بنفحص الفيديو…</div></details>';
  h += cards.map(jobCard).join('');
  if (!jobs.length && pb.status === 'done' && pb.url) h += `<p>✔ اتنشر (${esc(pb.privacy || '')}) على «${esc(pb.channel?.title || '')}»: <a href="${esc(pb.url)}" target="_blank" rel="noopener">${esc(pb.url)}</a></p>`;
  else if (!jobs.length && pb.status === 'error' && pb.error) h += `<p class="err">${esc(pb.error)}</p>`;
  if (!active.length) {
    const published = jobs.some((j) => j.status === 'published') || pb.status === 'done';
    h += `<div class="row2" id="pubNew">${privSelect('pubPrivacy', '')}${kidsSelect('pubKids', '')}<input type="datetime-local" id="pubWhen" aria-label="ميعاد النشر (اختياري)">
      <button id="btnPublish" class="primary" data-again="${published ? 1 : 0}">${published ? 'انشر نسخة تانية' : '⬆ انشر على يوتيوب'}</button><span class="hint" id="pubHint"></span></div>`;
  }
  if (jobs.length > cards.length) h += `<details class="pubhist"><summary>كل محاولات النشر (${jobs.length})</summary>${jobs.slice().reverse().map((j) => `<div class="hint">${esc(PLATFORM_NAME[j.platform] || j.platform)}${j.accountName ? ` «${esc(j.accountName)}»` : ''} · ${esc(JOB_LABEL[j.status] || j.status)} · ${esc(fmtWhen(j.createdAt))}${j.remote?.url ? ` · <a href="${esc(j.remote.url)}" target="_blank" rel="noopener" dir="ltr">${esc(j.remote.url)}</a>` : ''}${j.error?.message && j.status === 'failed' ? ` · ${esc(j.error.message)}` : ''}</div>`).join('')}</details>`;
  const log = cards.length === 1 && cards[0].log?.length ? cards[0].log : !jobs.length ? pb.log || [] : [];
  if (log.length) h += '<div class="log">' + esc(log.join('\n')) + '</div>';
  return h + '</div>';
}

const VARIANT_OK = new Set(['aspect_mismatch', 'low_res']); // a render with the platform's preset fixes these
const LEVEL_ICON = { ok: '✓', warning: '⚠', error: '✖' };
/** The compatibility table: what ffprobe found in the file, checked against every platform's limits. */
async function loadCompat(p) {
  const box = $('#pubCompat');
  if (!box) return;
  const owns = () => box.isConnected && current?.id === p.id; // the answer belongs to this panel only
  if (p.stages?.render?.status !== 'done') { box.textContent = 'الفحص بيظهر بعد ما الرندر يخلص.'; return; } // a new render is on its way
  let r;
  try { r = await api('/api/publish/compat?project=' + encodeURIComponent(p.id)); }
  catch (e) { box.textContent = e.message; return; }
  if (!owns()) return; // the panel was rebuilt or another project was opened meanwhile
  const m = r.media;
  const head = `<p class="hint" dir="auto">${m.width || '?'}×${m.height || '?'} · ${m.duration ? m.duration.toFixed(1) + ' ث' : '?'} · ${esc((m.container || '').toUpperCase())} ${esc(m.videoCodec || '')}${m.hasAudio ? ` + ${esc(m.audioCodec || 'صوت')}` : ' · بدون صوت'} · ${(m.size / 1048576).toFixed(1)} MB${m.fps ? ` · ${Math.round(m.fps)} fps` : ''}</p>`;
  const rows = r.platforms.map((x) => {
    const fixable = x.issues.some((i) => VARIANT_OK.has(i.code));
    const issues = x.issues.filter((i) => i.level !== 'info' || x.level === 'ok');
    return `<tr data-level="${x.level}"><th scope="row"><span class="lvl lvl-${x.level}" aria-label="${x.level === 'ok' ? 'متوافق' : x.level === 'warning' ? 'تحذير' : 'مش متوافق'}">${LEVEL_ICON[x.level]}</span> ${esc(PLATFORM_NAME[x.platform] || x.name)}${x.implemented ? '' : ' <span class="hint">(النشر قريبًا)</span>'}</th>
      <td>${issues.length ? issues.map((i) => `<div class="${i.level === 'error' ? 'err' : 'hint'}">${esc(i.message.replace(/^[^:]+:\s*/, ''))}</div>`).join('') : '<span class="hint">متوافق</span>'}
      ${fixable ? `<button type="button" class="small" data-variant="${esc(x.platform)}">جهّز نسخة لـ ${esc(PLATFORM_NAME[x.platform] || x.name)}</button>` : ''}</td></tr>`;
  }).join('');
  box.className = '';
  box.innerHTML = head + `<table class="compattable"><tbody>${rows}</tbody></table>`;
  box.querySelectorAll('[data-variant]').forEach((b) => b.addEventListener('click', () => {
    const name = b.textContent.replace('جهّز نسخة لـ ', '');
    if (!confirm(`هيتعمل رندر جديد بمقاس ${name} (المشاهد بتترسم من الأول على المقاس الجديد، والصور والفيديوهات المستخدمة ممكن تتقص عشان تملا الكادر)، والفيديو الجديد هيحل محل الحالي. متأكد؟`)) return;
    act(() => api('/api/projects/' + p.id + '/variant', { method: 'POST', body: JSON.stringify({ platform: b.dataset.variant }) }));
  }));
  // YouTube is the platform that publishes today: a blocking problem disables the button and says why
  const yt = r.platforms.find((x) => x.platform === 'youtube');
  const btn = box.closest('#publishPanel')?.querySelector('#btnPublish');
  if (btn && yt?.level === 'error') { btn.disabled = true; const h = $('#pubHint'); if (h) h.textContent = 'الفيديو مش متوافق مع YouTube — شوف جدول التوافق'; }
}

/** The channels this project publishes to: "youtube:<id>" targets, or the default channel for a plain "youtube". */
function projectChannels(p, channels) {
  const t = (p.publishing?.targets || [{ platform: 'youtube' }]).filter((x) => x.platform === 'youtube');
  const ids = t.map((x) => x.accountId || channels.find((c) => c.default)?.id).filter(Boolean);
  return new Set(ids.filter((id) => channels.some((c) => c.id === id)));
}

const pubDraft = {}; // project id → { pubPrivacy, pubKids, pubWhen } not yet sent
const reviewDraft = {}; // job id → review form values not yet sent
function bindPublishPanel(p) {
  const panel = $('#publishPanel');
  if (!panel) return;
  const jobApi = (id, action, body) => act(() => api(`/api/publish/jobs/${id}/${action}`, { method: 'POST', body: JSON.stringify(body || {}) }));
  const when = (el) => (el?.value ? new Date(el.value).toISOString() : null);
  $('#pubMode')?.addEventListener('change', (e) => act(() => api('/api/projects/' + p.id + '/options', { method: 'PUT', body: JSON.stringify({ publishMode: e.target.value }) })));
  // review edits survive a panel rebuild (a project update arrives while you type): kept per job until approved/rejected
  panel.querySelectorAll('.pubjob[data-status="awaiting_review"]').forEach((card) => {
    const d = reviewDraft[card.dataset.job] || (reviewDraft[card.dataset.job] = {});
    card.querySelectorAll('[data-f]').forEach((el) => {
      if (d[el.dataset.f] != null) el.value = d[el.dataset.f];
      el.addEventListener('input', () => { d[el.dataset.f] = el.value; });
      el.addEventListener('change', () => { d[el.dataset.f] = el.value; });
    });
  });
  const settle = (id, pr) => pr.then((r) => { if (r !== undefined) delete reviewDraft[id]; return r; });
  panel.querySelectorAll('.pubjob [data-act]').forEach((btn) => btn.addEventListener('click', () => {
    const card = btn.closest('.pubjob'), id = card.dataset.job, f = (k) => card.querySelector(`[data-f="${k}"]`);
    const a = btn.dataset.act;
    if (a === 'cancel' || a === 'retry') return jobApi(id, a);
    if (a === 'connect') return openSettings('youtube').catch((e) => toast(e.message, 'bad'));
    if (a === 'reject') { if (confirm('ترفض النشر ده؟')) settle(id, jobApi(id, 'reject')); return; }
    if (a === 'approve') {
      const priv = f('privacy').value, kidsV = f('madeForKids').value;
      if (!kidsV) { toast('اختار جمهور الفيديو الأول', 'bad'); f('madeForKids').focus(); return; }
      if (priv === 'public' && !confirm('هيتنشر Public على القناة. متأكد؟')) return;
      settle(id, jobApi(id, 'approve', { metadata: { title: f('title').value, description: f('description').value, privacy: priv, madeForKids: kidsV }, ...(when(f('when')) ? { scheduledAt: when(f('when')) } : {}) }));
    }
  }));
  loadCompat(p);
  // channel choice (saved on the project: used by the publish button and by review/auto after a render)
  // async results belong to this panel only: another project may be open by the time they arrive
  const owns = (el) => el?.isConnected && current?.id === p.id;
  const chBox = $('#pubChannels'), btnNow = $('#btnPublish');
  loadYt().then((y) => {
    const box = chBox;
    if (!owns(box)) return;
    const chans = y.channels || [];
    if (!chans.length) { box.innerHTML = 'مفيش قناة مربوطة — <button type="button" class="small" id="pubLinkCh">اربط قناة</button> (لو نشرت دلوقتي المهمة هتستنى لحد ما تربط)'; $('#pubLinkCh')?.addEventListener('click', () => openSettings('youtube').catch((e) => toast(e.message, 'bad'))); return; }
    const sel = projectChannels(p, chans);
    // a channel saved on the project but not linked now: shown (and kept), so publishing waits for it instead of
    // going to another channel
    const unlinked = (p.publishing?.targets || []).filter((x) => x.platform === 'youtube' && x.accountId && !chans.some((c) => c.id === x.accountId)).map((x) => x.accountId);
    box.className = 'chlist';
    box.innerHTML = chans.map((c) => `<label class="row"><input type="checkbox" value="${esc(c.id)}" ${sel.has(c.id) ? 'checked' : ''}> ${esc(c.title)}${c.default ? ' <span class="hint">(الافتراضية)</span>' : ''}</label>`).join('')
      + unlinked.map((id) => `<label class="row hint"><input type="checkbox" value="${esc(id)}" checked disabled data-unlinked="1"> <span dir="ltr">${esc(id)}</span> — مش مربوطة دلوقتي (النشر هيستنى لحد ما تربطها)</label>`).join('');
    box.querySelectorAll('input').forEach((cb) => cb.addEventListener('change', () => {
      const ids = [...box.querySelectorAll('input:checked')].map((x) => x.value);
      if (!ids.length) { cb.checked = true; toast('لازم قناة واحدة على الأقل', 'bad'); return; }
      const others = (p.publishing?.targets || []).filter((x) => x.platform !== 'youtube').map((x) => (x.accountId ? `${x.platform}:${x.accountId}` : x.platform));
      act(() => api('/api/projects/' + p.id + '/options', { method: 'PUT', body: JSON.stringify({ publishTargets: [...others, ...ids.map((id) => `youtube:${id}`)] }) }));
    }));
    const btn = btnNow;
    if (owns(btn) && chans.length > 1) btn.textContent = `${btn.dataset.again === '1' ? 'انشر نسخة تانية' : '⬆ انشر'} على ${sel.size} ${sel.size === 1 ? 'قناة' : 'قنوات'}`;
  });
  const btn = $('#btnPublish');
  if (!btn) return;
  // the panel is rebuilt on every project update (a channel ticked, a job moving on): keep what the user picked
  const draft = pubDraft[p.id] || (pubDraft[p.id] = {});
  if (draft.busy) btn.disabled = true; // a request still pending: the rebuilt button stays disabled too
  for (const id of ['pubPrivacy', 'pubKids', 'pubWhen']) {
    const el = $('#' + id);
    if (draft[id] != null) el.value = draft[id];
    el.addEventListener('change', () => { draft[id] = el.value; });
  }
  const privEl = $('#pubPrivacy'), kidsEl = $('#pubKids');
  api('/api/settings').then((st) => {
    if (owns(privEl) && draft.pubPrivacy == null) privEl.value = st.youtube?.privacy || 'private';
    if (owns(kidsEl) && draft.pubKids == null && st.youtube?.madeForKids) kidsEl.value = st.youtube.madeForKids;
  }).catch(() => {});
  btn.addEventListener('click', () => {
    const priv = $('#pubPrivacy').value, kidsV = $('#pubKids').value;
    if (!kidsV) { toast('اختار جمهور الفيديو: موجّه للأطفال ولا لأ', 'bad'); $('#pubKids').focus(); return; }
    const channels = [...panel.querySelectorAll('#pubChannels input:checked')].map((x) => x.value);
    if (priv === 'public' && !confirm(`هيتنشر Public على ${channels.length > 1 ? `${channels.length} قنوات` : 'قناتك'}. متأكد؟`)) return;
    if (draft.busy) return; // one request at a time (kept outside the button, which a rebuild replaces)
    draft.busy = true; btn.disabled = true;
    act(() => api('/api/projects/' + p.id + '/publish', { method: 'POST', body: JSON.stringify({ privacy: priv, channels, metadata: { youtube: { madeForKids: kidsV } }, scheduledAt: when($('#pubWhen')), allowDuplicate: btn.dataset.again === '1' }) }))
      .then((r) => {
        if (r !== undefined) delete draft.pubWhen; // the time is kept when the request failed (a retry must not publish now)
        delete draft.busy;
        const cur = $('#btnPublish'); // the button on screen now (the panel may have been rebuilt meanwhile)
        if (cur && current?.id === p.id) cur.disabled = false;
      });
  });
}

// ---------- youtube ----------
let YT = { linked: false };
async function loadYt() {
  try { YT = await api('/api/youtube'); } catch { YT = { linked: false }; }
  const box = $('#ytStatus');
  if (box) {
    const chans = YT.channels || (YT.channel ? [{ ...YT.channel, default: true }] : []);
    box.innerHTML = YT.linked
      ? `<p class="ok">✔ ${chans.length > 1 ? `${chans.length} قنوات مربوطة` : 'قناة مربوطة'}</p><ul class="ytchannels">${chans.map((c) => `<li data-ch="${esc(c.id)}">${c.thumbnail ? `<img src="${esc(c.thumbnail)}" alt="">` : ''}<span>«${esc(c.title || c.id)}»</span>
          ${c.default ? '<span class="pill">الافتراضية</span>' : '<button type="button" class="small" data-ytdef>خليها الافتراضية</button>'}
          <button type="button" class="small danger" data-ytunlink>فك الربط</button></li>`).join('')}</ul>`
      : '<span class="bad">' + (YT.configured ? 'مفيش قناة مربوطة — دوس «حفظ واربط القناة»' : 'لسه مفيش Client ID و Client secret — اتبع الخطوات تحت') + '</span>';
    $('#btnYtUnlink').hidden = chans.length < 2;
    $('#btnYtLink').textContent = YT.linked ? '+ اربط قناة تانية' : 'حفظ واربط القناة';
    if (!YT.configured) $('#ytGuide').open = true;
  }
  const row = $('#newPublishRow');
  if (row) { $('#newPublish').disabled = !YT.linked; row.title = YT.linked ? '' : 'اربط قناتك من الإعدادات ← يوتيوب'; row.style.opacity = YT.linked ? 1 : 0.5; }
  return YT;
}
$('#btnYtLink').addEventListener('click', async () => {
  $('#settingsErr').textContent = '';
  try {
    await api('/api/settings', { method: 'PUT', body: JSON.stringify(collectSettings()) });
    const st = await loadYt();
    if (!st.configured) { $('#settingsErr').textContent = 'اكتب Client ID و Client secret الأول.'; return; }
    window.open('/oauth/youtube/start', 'ytlink', 'width=520,height=720');
    const t0 = Date.now(), before = JSON.stringify((st.channels || []).map((c) => c.id));
    const poll = setInterval(async () => {
      const s2 = await loadYt();
      if (JSON.stringify((s2.channels || []).map((c) => c.id)) !== before || Date.now() - t0 > 180000) clearInterval(poll);
    }, 2000);
  } catch (e) { $('#settingsErr').textContent = e.message; }
});
window.addEventListener('message', (e) => { if (e.origin === location.origin && e.data && 'youtube' in e.data) loadYt(); });
// one channel: make it the default / unlink it (the list is re-rendered by loadYt, so the listener sits on the box)
$('#ytStatus')?.addEventListener('click', async (e) => {
  const li = e.target.closest('li[data-ch]');
  if (!li) return;
  const id = encodeURIComponent(li.dataset.ch), title = li.querySelector('span')?.textContent || '';
  if (e.target.matches('[data-ytdef]')) { await act(() => api(`/api/youtube/channels/${id}/default`, { method: 'POST' })); loadYt(); }
  if (e.target.matches('[data-ytunlink]')) {
    if (!confirm(`تفك ربط ${title}؟ المهام اللي رايحة للقناة دي هتستنى لحد ما تربطها تاني.`)) return;
    await act(() => api(`/api/youtube/channels/${id}`, { method: 'DELETE' }));
    loadYt();
  }
});
$('#btnYtUnlink').addEventListener('click', async () => {
  if (!confirm('تفك ربط كل القنوات؟ مش هتقدر تنشر لحد ما تربطها تاني.')) return;
  await act(() => api('/api/youtube', { method: 'DELETE' }));
  loadYt();
});

// ---------- boot ----------
async function applyDefaultApprovals() {
  try {
    const st = await api('/api/settings');
    document.querySelectorAll('[data-appr]').forEach((c) => { c.checked = st.approvals?.[c.dataset.appr] === 'wait'; });
  } catch {}
}
document.querySelectorAll('[data-all]').forEach((b) => b.addEventListener('click', () => document.querySelectorAll('[data-appr]').forEach((c) => { c.checked = b.dataset.all === 'wait'; })));
renderNewApprovals();
applyDefaultApprovals();
loadYt().then(async () => { try { const st = await api('/api/settings'); if (YT.linked) $('#newPublish').checked = !!st.youtube?.autoPublish; } catch {} });
health();
route();
loadProjects().then(() => {
  const id = new URLSearchParams(location.search).get('p');
  if (id) openProject(id);
});
