// Channel Style — library (reference videos + style profiles), analysis screen, profile editing, and the project
// style dialog (style + intensity + consistency report). Server: server/style/routes.mjs, pipeline.styleReport.
import { $, $$, esc, api, act, toast, modal } from '../ui.js';

export const INTENSITY = { subtle: 'خفيف', balanced: 'متوسط', strong: 'قوي' };
const PACE = { 'very-fast': 'سريع جداً', fast: 'سريع', medium: 'متوسط', slow: 'هادي', 'very-slow': 'هادي جداً' };
const TRANS = { none: 'قطع مباشر', fade: 'اختفاء تدريجي', push: 'دفع', zoom: 'زوم', slide: 'انزلاق', wipe: 'مسح', rise: 'صعود' };
const CAPS = { boxed: 'صندوق', karaoke: 'كاريوكي', minimal: 'بسيط', outline: 'محدد' };
const POS = { top: 'فوق', middle: 'النص', center: 'النص', bottom: 'تحت' };
const DENS = { low: 'قليلة', medium: 'متوسطة', high: 'عالية' };
/** The report's notes are English in the API; the known ones are shown in Arabic. */
const NOTE_AR = [
  [/^not rendered yet: captions/, 'لسه ما اترندرش: الكابشن بيتقاس على الفيديو'],
  [/^not rendered yet: the renderer palette/, 'لسه ما اترندرش: بتتقارن ألوان الإعدادات، مش البكسلات'],
  [/^not rendered yet: levels/, 'لسه ما اترندرش: بتتقارن المستويات، مش الصوت'],
  [/^proxy: number of items/, 'تقدير من عدد العناصر في كل مشهد'],
  [/^the camera setting is compared/, 'بيتقارن إعداد الكاميرا؛ مشاهد الكروت حركتها أقل من إنها تتقاس بالبكسل'],
  [/^the profile has no typography/, 'الأسلوب مفيهوش قياس للخط'],
  [/^the profile has no audio/, 'الأسلوب مفيهوش قياس للصوت'],
  [/^the profile was deleted/, 'ملف الأسلوب اتمسح: مفيش قياس نقارن بيه'],
  [/^the channel cuts faster/, 'القناة بتقطع أسرع من 2.2 ث للقطة؛ الخطة واقفة عند الحد ده'],
  [/^one scene: no transitions/, 'مشهد واحد: مفيش انتقالات'],
  [/^every style typography value was changed/, 'كل قيم الخط اتغيّرت بإيدك'],
  [/^the render has no measurable audio/, 'الفيديو مفيهوش صوت يتقاس'],
  [/^no scene template with a variable item count/, 'مفيش مشهد عدد عناصره بيتغيّر'],
  [/^no motion setting/, 'المشروع مفيهوش إعداد حركة'],
];
/** An issue from the report in Arabic (built from its structured fields; unknown kinds fall back to the API text). */
function issueAr(i) {
  const after = (t) => (String(t).split(': ')[1] || '').trim();
  if (i.metric === 'shotDuration' && !i.info && i.scenes) return `${i.scenes.length} مشهد طوله برّه المدى المناسب للأسلوب`;
  if (i.metric === 'transitions' && !i.info && i.scenes) return 'انتقالات الأسلوب نادراً ما بيستخدمها';
  if (i.metric === 'density' && !i.info && i.scenes) return 'عدد العناصر مش مناسب لكثافة الأسلوب (تقدير)';
  if (i.metric === 'typography' && /^changed by you/.test(i.message)) return `اتغيّر بإيدك وفضل زي ما هو: ${after(i.message)}`;
  if (i.metric === 'typography' && /^differs/.test(i.message)) return `مختلف عن الأسلوب: ${after(i.message)}`;
  if (i.metric === 'audio' && (i.actions || []).includes('music')) return 'القناة بتستخدم موسيقى خلفية، والفيديو ده مفيهوش';
  const low = /^.+ (\d+)%$/.exec(i.message);
  if (low) return `الدرجة قليلة (${low[1]}%)`;
  return noteAr(i.message);
}
const noteAr = (t) => (t ? (NOTE_AR.find(([re]) => re.test(t))?.[1] ?? t) : '');
const STATUS = { stale: 'الملف اتغيّر — حلّله تاني', none: 'ما اتحللش', queued: 'في الطابور', running: 'بيتحلل', done: 'اتحلل', failed: 'فشل', cancelled: 'اتلغى', interrupted: 'اتقطع' };
const date = (s) => (s ? new Date(s).toLocaleDateString('ar-EG', { year: 'numeric', month: 'short', day: 'numeric' }) : '—');
const sec = (x) => (x == null ? '—' : `${Number(x).toFixed(1)} ث`);
const pctBar = (v, label) => `<div class="cf"><span>${esc(label)}</span><div class="bar" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round((v ?? 0) * 100)}" aria-label="${esc(label)}"><i style="width:${Math.round((v ?? 0) * 100)}%"></i></div><b>${v == null ? '—' : Math.round(v * 100) + '%'}</b></div>`;
const swatches = (hexes) => `<div class="sw">${hexes.filter(Boolean).map((h) => `<i style="background:${esc(h)}" title="${esc(h)}"></i>`).join('')}</div>`;

/** Fills a <select> with the saved styles (first option: no style; last: create a new one). */
export async function fillStyleSelect(sel, value = '') {
  let profiles = [];
  try { profiles = (await api('/api/styles/profiles')).profiles; } catch { /* the form still works without styles */ }
  // a choice made while the list was loading wins over the value asked for when the load started
  if (sel.value && sel.value !== '__new' && sel.value !== value) value = sel.value;
  sel.innerHTML = `<option value="">بدون أسلوب</option>${profiles.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('')}<option value="__new">+ أسلوب جديد…</option>`;
  sel.value = profiles.some((p) => p.id === value) ? value : '';
  return profiles;
}

export async function mountStyles(el) {
  el.innerHTML = `
    <div class="phead"><div><h2>أسلوب القناة</h2><div class="sub">ارفع فيديوهات من قناتك، التطبيق يحلل إيقاعها وألوانها وخطوطها وصوتها، ويعمل منها أسلوب تطبقه على أي فيديو جديد. التحليل على جهازك بس.</div></div></div>
    <div class="panel">
      <h3>الفيديوهات المرجعية</h3>
      <div class="tools wrap">
        <label class="btnlink filebtn">⬆ رفع فيديوهات<input type="file" id="sfFiles" class="vh" accept="video/*" multiple></label>
        <label class="row"><input type="checkbox" id="sfRights"> الفيديوهات دي بتاعتي أو معايا إذن أحللها</label>
        <span class="hint" id="sfUpMsg" role="status" aria-live="polite"></span>
      </div>
      <div id="sfRefs" class="refgrid" aria-busy="true"><p class="hint">بيحمّل…</p></div>
    </div>
    <div class="panel">
      <h3>الأساليب</h3>
      <div class="tools wrap">
        <button class="primary" id="sfNew">+ أسلوب جديد</button>
        <label class="btnlink filebtn">استيراد أسلوب<input type="file" id="sfImport" class="vh" accept="application/json,.json"></label>
      </div>
      <div id="sfProfiles" class="stylegrid" aria-busy="true"><p class="hint">بيحمّل…</p></div>
    </div>`;
  let refs = [], timer = null;
  const alive = () => el.isConnected && !el.hidden;

  async function loadRefs() {
    const box = $('#sfRefs', el);
    try { refs = (await api('/api/styles/refs')).refs; } catch (e) { box.innerHTML = `<p class="err">${esc(e.message)}</p>`; return refs; }
    box.setAttribute('aria-busy', 'false');
    box.innerHTML = refs.length ? refs.map(refCard).join('') : '<p class="hint">لسه ما رفعتش فيديوهات. ارفع 3 لـ 10 فيديوهات من قناتك عشان الأسلوب يبقى دقيق.</p>';
    $$('[data-ref]', box).forEach((c) => {
      const id = c.dataset.ref, r = refs.find((x) => x.id === id);
      c.querySelector('[data-a=analyze]')?.addEventListener('click', () => act(() => api(`/api/styles/refs/${id}/analyze`, { method: 'POST', body: JSON.stringify({ force: true }) })).then(tick));
      c.querySelector('[data-a=cancel]')?.addEventListener('click', () => act(() => api(`/api/styles/refs/${id}/cancel`, { method: 'POST' }), 'اتلغى').then(tick));
      c.querySelector('[data-a=open]')?.addEventListener('click', () => openRefAnalysis(r));
      c.querySelector('[data-a=del]')?.addEventListener('click', () => confirmBox(`تمسح «${r.name}»؟ الأساليب اللي اتعملت منه هتفضل شغالة.`, () => act(() => api(`/api/styles/refs/${id}`, { method: 'DELETE' }), 'اتمسح').then(tick)));
    });
    return refs;
  }
  async function loadProfiles() {
    const box = $('#sfProfiles', el);
    let profiles;
    try { profiles = (await api('/api/styles/profiles')).profiles; } catch (e) { box.innerHTML = `<p class="err">${esc(e.message)}</p>`; return; }
    box.setAttribute('aria-busy', 'false');
    box.innerHTML = profiles.length ? profiles.map(profileCard).join('') : '<p class="hint">مفيش أساليب لسه. بعد ما الفيديوهات تتحلل، دوس «أسلوب جديد».</p>';
    $$('[data-prof]', box).forEach((c) => {
      const id = c.dataset.prof, name = profiles.find((p) => p.id === id)?.name;
      c.querySelector('[data-a=open]').addEventListener('click', () => openProfile(id, refresh));
      c.querySelector('[data-a=dup]').addEventListener('click', () => act(() => api(`/api/styles/profiles/${id}/duplicate`, { method: 'POST', body: JSON.stringify({ name: `${name} (نسخة)` }) }), 'اتنسخ').then(refresh));
      c.querySelector('[data-a=del]').addEventListener('click', () => confirmBox(`تمسح الأسلوب «${name}»؟ المشاريع اللي بتستخدمه هتكمّل من غير أسلوب.`, () => act(() => api(`/api/styles/profiles/${id}`, { method: 'DELETE' }), 'اتمسح').then(refresh)));
    });
  }
  // polls only while an analysis runs and the view is on screen
  async function tick() {
    await loadRefs();
    clearTimeout(timer);
    if (alive() && refs.some((r) => ['running', 'queued'].includes(r.analysis?.status) || r.analyzing)) timer = setTimeout(tick, 1200);
  }
  async function refresh() { await Promise.all([tick(), loadProfiles()]); }

  // upload: rights stated first; one file at a time so a bad file does not stop the others
  $('#sfFiles', el).addEventListener('change', async (e) => {
    const files = [...e.target.files]; e.target.value = '';
    const msg = $('#sfUpMsg', el);
    if (!$('#sfRights', el).checked) { msg.className = 'err'; msg.textContent = 'لازم تأكد الأول إن الفيديوهات بتاعتك أو معاك إذن تحللها.'; return; }
    msg.className = 'hint';
    let ok = 0;
    for (const [i, f] of files.entries()) {
      msg.textContent = `بيرفع ${i + 1} من ${files.length}: ${f.name}…`;
      const r = await act(() => api('/api/styles/refs', { method: 'POST', body: f, headers: { 'X-Filename': encodeURIComponent(f.name), 'X-Rights': 'own' } }));
      if (r) ok++;
      await tick();
    }
    msg.textContent = ok ? `اترفع ${ok} وبيتحلل دلوقتي.` : 'ما اترفعش ولا فيديو.';
    if (!ok) msg.className = 'err';
  });
  $('#sfImport', el).addEventListener('change', async (e) => {
    const f = e.target.files[0]; e.target.value = '';
    if (!f) return;
    let body;
    try { body = JSON.parse(await f.text()); } catch { toast('الملف مش JSON سليم', 'bad'); return; }
    if (await act(() => api('/api/styles/profiles/import', { method: 'POST', body: JSON.stringify(body) }), 'اتستورد')) loadProfiles();
  });
  $('#sfNew', el).addEventListener('click', () => newProfile(refs, refresh));
  await refresh();
}

function refCard(r) {
  const a = r.analysis || {}, st = r.analyzing && a.status !== 'running' ? 'queued' : r.stale ? 'stale' : a.status;
  const busy = st === 'running' || st === 'queued';
  return `<div class="refcard" data-ref="${esc(r.id)}">
    <div class="thumb">${r.thumb ? `<img src="/api/styles/refs/${esc(r.id)}/thumb" alt="" loading="lazy">` : '<span>🎞</span>'}</div>
    <div class="meta"><b dir="auto" title="${esc(r.name)}">${esc(r.name)}</b>
      <span class="hint">${sec(r.duration)} · <bdi dir="ltr">${esc(r.width)}×${esc(r.height)}</bdi>${r.missing ? ' · <span class="err">الملف مش موجود</span>' : ''}</span>
      <span class="st st-${esc(st)}">${esc(STATUS[st] || st)}${['failed', 'interrupted'].includes(a.status) && a.error ? `: ${esc(a.error)}` : ''}</span>
      ${busy ? `<div class="bar" role="progressbar" aria-label="تقدم التحليل" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round((a.progress || 0) * 100)}"><i style="width:${Math.round((a.progress || 0) * 100)}%"></i></div>` : ''}
    </div>
    <div class="tools">
      ${st === 'done' ? '<button class="small" data-a="open">التحليل</button>' : ''}
      ${busy ? '<button class="small" data-a="cancel">إلغاء</button>' : `<button class="small" data-a="analyze">${st === 'done' ? 'إعادة التحليل' : 'حلّل'}</button>`}
      <button class="small ghost danger" data-a="del">مسح</button>
    </div>
  </div>`;
}

function profileCard(p) {
  return `<div class="stylecard" data-prof="${esc(p.id)}">
    <div class="thumb">${p.thumbRef ? `<img src="/api/styles/refs/${esc(p.thumbRef)}/thumb" alt="" loading="lazy">` : `<span style="background:${esc(p.roles?.bg || '#202830')}"></span>`}</div>
    <div class="meta">
      <b dir="auto">${esc(p.name)}</b>
      <span class="hint">${p.references} فيديو مرجعي · ${date(p.createdAt)}${p.manual ? ` · ${p.manual} تعديل يدوي` : ''} · <span class="st st-${esc(p.status)}">${p.status === 'ready' ? 'جاهز' : esc(p.status)}</span></span>
      ${p.description ? `<p class="desc" dir="auto">${esc(p.description)}</p>` : ''}
      ${swatches(p.palette || [])}
      <span class="hint">${esc(PACE[p.pace] || p.pace || '—')} · لقطة ${sec(p.medianShot)} · ${esc(TRANS[p.transition] || p.transition || '—')}${p.captionStyle ? ` · كابشن ${esc(CAPS[p.captionStyle] || p.captionStyle)}` : ''}</span>
    </div>
    <div class="tools">
      <button class="small primary" data-a="open">فتح وتعديل</button>
      <button class="small" data-a="dup">نسخ</button>
      <a class="btnlink small" href="/api/styles/profiles/${esc(p.id)}/export" download>تصدير</a>
      <button class="small ghost danger" data-a="del">مسح</button>
    </div>
  </div>`;
}

function confirmBox(text, onYes) {
  const m = modal('تأكيد', `<p>${esc(text)}</p><div class="tools"><button class="danger" data-y>أيوه</button><button data-n>لأ</button></div>`);
  m.el.querySelector('[data-y]').addEventListener('click', () => { m.close(); onYes(); });
  m.el.querySelector('[data-n]').addEventListener('click', m.close);
}

function newProfile(refs, done) {
  const ready = refs.filter((r) => r.analysis?.status === 'done');
  if (!ready.length) { toast(refs.length ? 'استنى لما فيديو واحد على الأقل يخلص تحليل' : 'ارفع فيديوهات مرجعية الأول', 'bad'); return; }
  const m = modal('أسلوب جديد', `
    <label>الاسم <input id="npName" maxlength="80" placeholder="مثلاً: قناتي — شورتس سريعة"></label>
    <label>الوصف <textarea id="npDesc" rows="2" maxlength="600"></textarea></label>
    <fieldset><legend>الفيديوهات اللي يتعمل منها</legend>${ready.map((r) => `<label class="row"><input type="checkbox" value="${esc(r.id)}" checked> <span dir="auto">${esc(r.name)}</span></label>`).join('')}</fieldset>
    <p class="err" id="npErr" role="alert"></p>
    <div class="tools"><button class="primary" id="npGo">اعمل الأسلوب</button></div>`);
  $('#npGo', m.el).addEventListener('click', async () => {
    const refIds = $$('fieldset input:checked', m.el).map((c) => c.value);
    if (!refIds.length) { $('#npErr', m.el).textContent = 'اختار فيديو واحد على الأقل.'; return; }
    $('#npGo', m.el).disabled = true; $('#npGo', m.el).textContent = 'بيتعمل…';
    try {
      const p = await api('/api/styles/profiles', { method: 'POST', body: JSON.stringify({ name: $('#npName', m.el).value, description: $('#npDesc', m.el).value, refIds }) });
      m.close(); toast('اتعمل الأسلوب'); await done(); openProfile(p.id, done);
    } catch (e) { $('#npErr', m.el).textContent = e.message; $('#npGo', m.el).disabled = false; $('#npGo', m.el).textContent = 'اعمل الأسلوب'; }
  });
}

const CONF_AR = { editing: 'الإيقاع', transitions: 'الانتقالات', camera: 'الكاميرا', visual: 'الألوان', typography: 'الخط', captions: 'الكابشن', audio: 'الصوت' };
/** The analysis sections shared by a profile and a single reference. */
function analysisHtml({ editing, visual, typography, audio, confidence, palette, bg }) {
  const dist = editing.dist;
  const trans = (editing.transitions || []).map((t) => `<div class="cf"><span>${esc(TRANS[t.type] || t.type)}</span><div class="bar"><i style="width:${Math.round(t.share * 100)}%"></i></div><b>${Math.round(t.share * 100)}%</b></div>`).join('') || '<p class="hint">مفيش انتقالات اتلقطت.</p>';
  const cs = typography?.captionStyle;
  return `<div class="anal">
    <section><h4>إيقاع المونتاج</h4>
      <p>${esc(PACE[editing.pace] || editing.pace || '—')} · متوسط اللقطة ${sec(editing.median)} · ${editing.cpm ?? '—'} قطعة/دقيقة</p>
      ${dist ? `<div class="dist" aria-label="توزيع طول اللقطات">${['p10', 'p25', 'p50', 'p75', 'p90'].map((k) => `<span><b>${sec(dist[k])}</b><small>${k}</small></span>`).join('')}</div>` : ''}
      <h5>الانتقالات</h5>${trans}
      ${editing.camera ? `<p class="hint">الكاميرا: ثابتة ${Math.round((editing.camera.staticShare || 0) * 100)}% · زوم ${Math.round((editing.camera.zoomShare || 0) * 100)}% · حركة جانبية ${Math.round((editing.camera.panShare || 0) * 100)}%</p>` : ''}
    </section>
    <section><h4>الألوان</h4>${swatches(palette)}<p class="hint">الخلفية ${esc(bg || '—')}${visual?.theme ? ` · ${visual.theme === 'light' ? 'فاتح' : 'غامق'}` : ''}${visual?.density ? ` · كثافة ${esc(DENS[visual.density] || visual.density)}` : ''}</p></section>
    <section><h4>الخط والكابشن</h4>${cs ? `<p>${esc(CAPS[cs.style] || cs.style || '—')} · ${esc(POS[cs.position] || cs.position || '—')} · ${cs.lines ?? '—'} سطر${cs.weight ? ` · وزن ${cs.weight}` : ''}</p>${swatches([cs.textColor, cs.highlightColor, cs.boxColor])}` : '<p class="hint">مفيش كابشن ظاهر.</p>'}</section>
    <section><h4>الصوت</h4>${audio ? `<p>${audio.hasMusic ? `فيه موسيقى (${audio.musicToVoiceDb ?? '—'} dB عن الصوت)` : 'من غير موسيقى'} · مؤثرات ${audio.sfx ?? '—'}/دقيقة${audio.lufs != null ? ` · ${audio.lufs} LUFS` : ''}</p>` : '<p class="hint">مفيش صوت يتقاس.</p>'}</section>
    ${confidence ? `<section><h4>الثقة في القياس</h4>${Object.entries(confidence).filter(([, v]) => v != null).map(([k, v]) => pctBar(v, CONF_AR[k] || k)).join('')}<p class="hint">ثقة قليلة = فيديوهات قليلة أو قياس صعب؛ القيم دي تقدير، وتقدر تعدلها بإيدك.</p></section>` : ''}
  </div>`;
}

async function openRefAnalysis(r) {
  const m = modal(r.name, '<p class="hint" aria-busy="true">بيحمّل التحليل…</p>', { wide: true });
  try {
    const a = await api(`/api/styles/refs/${r.id}/analysis`);
    const tr = Object.entries(a.editing.transitions || {}).filter(([, c]) => c > 0), tTot = tr.reduce((s, [, c]) => s + c, 0) || 1;
    $('.mbody', m.el).innerHTML = `<div class="refhead">${r.thumb ? `<img src="/api/styles/refs/${esc(r.id)}/thumb" alt="">` : ''}<p class="hint">${sec(a.source.duration)} · ${esc(a.source.aspect)}${a.sampling?.ms ? ` · اتحلل في ${(a.sampling.ms / 1000).toFixed(1)} ث` : ''}</p></div>` + analysisHtml({
      editing: { pace: a.editing.pace, median: a.editing.stats?.median, cpm: a.editing.cutsPerMinute, dist: a.editing.stats ? { p10: a.editing.stats.p10, p25: a.editing.stats.p25, p50: a.editing.stats.median, p75: a.editing.stats.p75, p90: a.editing.stats.p90 } : null, transitions: tr.map(([type, c]) => ({ type, share: c / tTot })), camera: a.camera },
      visual: { density: a.visual?.density?.level }, palette: (a.visual?.palette || []).map((c) => c.hex), bg: a.visual?.background?.hex,
      typography: { captionStyle: a.text?.caption }, audio: a.audio ? { hasMusic: a.audio.hasMusic, musicToVoiceDb: a.audio.musicToVoiceDb, sfx: a.audio.sfx?.perMinute, lufs: a.audio.integratedLufs } : null,
    });
  } catch (e) { $('.mbody', m.el).innerHTML = `<p class="err">${esc(e.message)}</p>`; }
}

/** Profile screen: the measured analysis + the values that can be corrected by hand. */
export async function openProfile(id, onChange = () => {}) {
  const m = modal('الأسلوب', '<p class="hint" aria-busy="true">بيحمّل…</p>', { wide: true });
  let p;
  try { p = await api(`/api/styles/profiles/${id}`); } catch (e) { $('.mbody', m.el).innerHTML = `<p class="err">${esc(e.message)}</p>`; return; }
  const E = p.editing, V = p.visual, T = p.typography, A = p.audio, cs = T.captionStyle;
  $('h3', m.el).textContent = p.name;
  $('.mbody', m.el).innerHTML = `
    <div class="refstrip">${p.references.map((r) => `<figure>${r.external ? '<span>🎞</span>' : `<img src="/api/styles/refs/${esc(r.id)}/thumb" alt="" loading="lazy">`}<figcaption dir="auto">${esc(r.name)}</figcaption></figure>`).join('')}</div>
    ${analysisHtml({
      editing: { pace: E.editingPace, median: E.medianShotDuration, cpm: E.cutsPerMinute, dist: E.shotDurationDistribution?.count ? E.shotDurationDistribution : null, transitions: E.transitionPreferences, camera: E.cameraMovement },
      visual: { theme: V.theme, density: V.visualDensity?.level }, palette: V.colorPalette.map((c) => c.hex), bg: V.background?.hex, typography: T,
      audio: A ? { hasMusic: A.hasMusic, musicToVoiceDb: A.musicToVoiceDb, sfx: A.soundEffectFrequency, lufs: A.integratedLufs } : null, confidence: p.confidence,
    })}
    <form class="panel" id="pfForm">
      <h4>تعديل يدوي</h4>
      <p class="hint">القيم اللي تغيّرها هنا بتتعلّم «يدوي» وبتفضل لو الأسلوب اتحسب تاني من الفيديوهات.</p>
      <div class="two"><label>الاسم <input name="name" maxlength="80" value="${esc(p.name)}"></label>
        <label>متوسط اللقطة (ثانية) <input name="median" type="number" min="0.5" max="30" step="0.1" value="${E.medianShotDuration ?? ''}"></label></div>
      <label>الوصف <textarea name="description" rows="2" maxlength="600">${esc(p.description || '')}</textarea></label>
      <div class="two">
        <label>الشكل <select name="theme"><option value="dark" ${V.theme !== 'light' ? 'selected' : ''}>غامق</option><option value="light" ${V.theme === 'light' ? 'selected' : ''}>فاتح</option></select></label>
        <label>شكل الكابشن <select name="capStyle"><option value="">—</option>${Object.entries(CAPS).map(([k, v]) => `<option value="${k}" ${cs?.style === k ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
      </div>
      <div class="two">
        <label>لون الخلفية <input type="color" name="bg" value="${esc(V.roles?.bg || '#0C1014')}"></label>
        <label>اللون المميز <input type="color" name="accent" value="${esc(V.roles?.accent || '#27B8C7')}"></label>
      </div>
      ${A ? `<label class="row"><input type="checkbox" name="music" ${A.hasMusic ? 'checked' : ''}> القناة بتستخدم موسيقى خلفية</label>` : ''}
      ${p.manual?.length ? `<p class="hint">معدّل يدوي: ${p.manual.map(esc).join('، ')}</p>` : ''}
      <p class="err" id="pfErr" role="alert"></p>
      <div class="tools"><button class="primary" type="submit">حفظ</button><button type="button" id="pfRebuild">احسب تاني من الفيديوهات</button></div>
    </form>`;
  const f = $('#pfForm', m.el);
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    const v = (n) => f.elements[n]?.value;
    const patch = { name: v('name'), description: v('description'), visual: {} };
    if (v('theme') !== V.theme) patch.visual.theme = v('theme');
    if (v('bg').toUpperCase() !== (V.roles?.bg || '').toUpperCase() || v('accent').toUpperCase() !== (V.roles?.accent || '').toUpperCase()) patch.visual.roles = { bg: v('bg').toUpperCase(), accent: v('accent').toUpperCase() };
    if (!Object.keys(patch.visual).length) delete patch.visual;
    const med = Number(v('median'));
    if (med > 0 && Math.abs(med - (E.medianShotDuration ?? 0)) > 0.04) patch.editing = { medianShotDuration: med };
    if (v('capStyle') && v('capStyle') !== cs?.style) patch.typography = { captionStyle: { style: v('capStyle') } };
    if (A && f.elements.music && f.elements.music.checked !== A.hasMusic) patch.audio = { hasMusic: f.elements.music.checked };
    const btn = f.querySelector('[type=submit]'); btn.disabled = true;
    try { await api(`/api/styles/profiles/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }); toast('اتحفظ'); m.close(); onChange(); }
    catch (err) { $('#pfErr', m.el).textContent = err.message; btn.disabled = false; }
  });
  $('#pfRebuild', m.el).addEventListener('click', async () => {
    if (await act(() => api(`/api/styles/profiles/${id}/rebuild`, { method: 'POST', body: '{}' }), 'اتحسب تاني (التعديلات اليدوية فضلت)')) { m.close(); onChange(); }
  });
}

// ------------------------------------------------------------------ project ------------------------------------
const GROUP_AR = { visual: 'التطابق البصري', typography: 'تطابق الخط', editing: 'إيقاع المونتاج', audio: 'تطابق الصوت' };
const METRIC_AR = { shotDuration: 'طول اللقطات', transitions: 'الانتقالات', typography: 'الخط', captions: 'الكابشن', color: 'الألوان', density: 'كثافة العناصر', camera: 'حركة الكاميرا', audio: 'الصوت' };
const BASIS_AR = { measured: 'مقاس', config: 'من الإعدادات', estimate: 'تقدير' };

/** Project dialog: choose / change the style and its intensity, see the consistency report and act on it. */
export async function openProjectStyle(project, { onChange = () => {} } = {}) {
  const cur = project.options?.style || null;
  const m = modal('أسلوب القناة للمشروع', `
    <div class="two">
      <label>الأسلوب <select id="psSel"></select></label>
      <div><span class="lbl">قوة الأسلوب</span><div class="seg" role="radiogroup" aria-label="قوة الأسلوب" id="psInt">${Object.entries(INTENSITY).map(([k, v]) => `<label><input type="radio" name="psInt" value="${k}" ${(cur?.intensity || 'balanced') === k ? 'checked' : ''}> ${v}</label>`).join('')}</div></div>
    </div>
    <p class="hint">تغيير الأسلوب بيغيّر طريقة العرض بس (الانتقالات، الألوان، الكابشن، الحركة، الصوت) — الكلام والمشاهد زي ما هي. القيم اللي غيّرتها بإيدك بتفضل. الرندر بيتعاد.</p>
    <div class="tools"><button class="primary" id="psApply">طبّق</button><button id="psReport" ${cur && project.storyboard ? '' : 'disabled'}>تقرير التطابق</button></div>
    <div id="psOut" aria-live="polite"></div>`, { wide: true });
  const sel = $('#psSel', m.el);
  await fillStyleSelect(sel, cur?.profileId || '');
  const syncInt = () => $$('#psInt input', m.el).forEach((r) => { r.disabled = !sel.value || sel.value === '__new'; });
  sel.addEventListener('change', () => { if (sel.value === '__new') { m.close(); location.hash = '#/styles'; return; } syncInt(); });
  syncInt();
  const intensity = () => $('#psInt input:checked', m.el)?.value || 'balanced';
  $('#psApply', m.el).addEventListener('click', async () => {
    const body = sel.value ? { profileId: sel.value, intensity: intensity() } : { profileId: null };
    const p = await act(() => api(`/api/projects/${project.id}/style`, { method: 'PUT', body: JSON.stringify(body) }), sel.value ? `الأسلوب اتطبّق (${INTENSITY[intensity()]})` : 'اتشال الأسلوب');
    if (p) { project = p; $('#psReport', m.el).disabled = !(p.options?.style && p.storyboard); $('#psOut', m.el).innerHTML = ''; onChange(p); }
  });
  $('#psReport', m.el).addEventListener('click', () => showReport());
  async function showReport() {
    const out = $('#psOut', m.el);
    const rendered = project.stages?.render?.status === 'done';
    out.innerHTML = `<p class="hint" aria-busy="true">${rendered ? 'بيقيس الفيديو المرندر… (أول مرة بتاخد شوية)' : 'بيقارن الستوري بورد بالأسلوب…'}</p>`;
    let r;
    try { r = await api(`/api/projects/${project.id}/style/report`); } catch (e) { out.innerHTML = `<p class="err">${esc(e.message)}</p>`; return; }
    const grp = Object.values(r.groups).map((g) => `<div class="score"><b>${g.score == null ? '—' : g.score + '%'}</b><span>${esc(GROUP_AR[g.id] || g.label)}${g.estimate ? ' <small>(تقدير)</small>' : ''}</span></div>`).join('');
    const met = Object.values(r.metrics).map((x) => `<tr><td>${esc(METRIC_AR[x.id] || x.label)}</td><td>${x.score == null ? '<span class="hint">ناقص</span>' : x.score + '%'}</td><td><small class="basis b-${esc(x.basis)}">${esc(BASIS_AR[x.basis] || x.basis)}</small></td><td class="hint">${esc(noteAr(x.note))}</td></tr>`).join('');
    const issues = r.issues.map((i) => `<li class="${i.info ? 'info' : ''}"><span>${esc(METRIC_AR[i.metric] || i.metric)}: ${esc(issueAr(i))}${i.scenes?.length ? ` — مشاهد ${i.scenes.map((s) => s + 1).join('، ')}` : ''}</span>
      <span class="tools">${(i.actions || []).includes('regenerate') && i.scenes?.length ? i.scenes.slice(0, 6).map((s) => `<button class="small" data-regen="${s}">أعد توليد مشهد ${s + 1}</button>`).join('') : ''}${(i.actions || []).some((a) => a === 'intensity' || a === 'restyle') ? '<button class="small" data-int>غيّر قوة الأسلوب</button>' : ''}${(i.actions || []).includes('music') ? '<span class="hint">أضف موسيقى من المحرر ← الصوت</span>' : ''}</span></li>`).join('');
    out.innerHTML = `<div class="report">
      <div class="overall"><b>${r.overall ?? '—'}%</b><span>تطابق مع «${esc(r.profileName)}» (${esc(INTENSITY[r.intensity] || r.intensity)})${r.rendered ? ' — مقاس على الفيديو المرندر' : ' — قبل الرندر: الستوري بورد والإعدادات'}${r.profileDeleted ? ' · <span class="warn">ملف الأسلوب اتمسح؛ المقارنة بالخطة المحفوظة</span>' : ''}</span></div>
      <div class="scores">${grp}</div>
      <div class="tablewrap"><table class="mtable"><thead><tr><th>القياس</th><th>الدرجة</th><th>الأساس</th><th></th></tr></thead><tbody>${met}</tbody></table></div>
      ${issues ? `<h4>الاختلافات</h4><ul class="issues">${issues}</ul>` : '<p class="ok">مفيش اختلافات.</p>'}
      <p class="hint">مفيش حاجة بتتعاد لوحدها: كل إجراء بموافقتك.</p>
      <div class="tools"><button class="primary" id="psAccept">${project.style?.accepted ? 'اتقبل ✔ — اقبل تاني' : 'اقبل النتيجة'}</button></div>
    </div>`;
    $$('[data-regen]', out).forEach((b) => b.addEventListener('click', async () => {
      const k = Number(b.dataset.regen);
      b.disabled = true; b.textContent = 'بيتولّد…';
      const res = await act(() => api(`/api/projects/${project.id}/scenes/${k}/regenerate`, { method: 'POST', body: JSON.stringify({ hint: '' }) }), `اتعاد مشهد ${k + 1}`);
      if (res) { project = res.project || project; onChange(project); showReport(); } else { b.disabled = false; b.textContent = `أعد توليد مشهد ${k + 1}`; }
    }));
    $$('[data-int]', out).forEach((b) => b.addEventListener('click', () => $('#psInt input:checked', m.el)?.focus()));
    $('#psAccept', out).addEventListener('click', async () => { const p = await act(() => api(`/api/projects/${project.id}/style/accept`, { method: 'POST', body: JSON.stringify({ reportId: r.reportId }) }), 'اتقبلت النتيجة'); if (p) { project = p; onChange(p); $('#psAccept', out).textContent = 'اتقبل ✔'; } });
  }
  if (cur && project.storyboard) showReport();
}
