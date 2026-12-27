// HTTP routes of Channel Style Learning, mounted by server/index.mjs under /api/styles/…
//   refs:      GET/POST /refs · GET/PATCH/DELETE /refs/:id · /refs/:id/{thumb,video,analysis} · POST /refs/:id/{analyze,cancel}
//   profiles:  see the profiles section (Phase 4)
import path from 'node:path';
import * as R from './refs.mjs';
import * as AN from './analyze.mjs';
import * as PR from './profile.mjs';
import * as PS from './presets.mjs';

const err = (status, message) => Object.assign(new Error(message), { status });

/** Public view of a reference (no file paths). */
export const publicRef = (r) => ({ ...r, analyzing: AN.isAnalyzing(r.id), stale: r.analysis?.status === 'done' && !AN.isCurrent(r) });

export async function styleRoute({ req, res, parts, m, json, readJson, sendFile, safeDecode }) {
  const [, , kind, id, action] = parts; // api / styles / kind / id / action
  if (kind === 'refs') {
    if (!id && m === 'GET') return json(res, 200, { refs: R.listRefs().map(publicRef), limitMb: Math.round(R.REF_LIMIT / 1048576), formats: R.REF_FORMATS });
    if (!id && m === 'POST') {
      const h = (k) => safeDecode(String(req.headers[k] || ''));
      // every header is decoded (and a malformed one refused) before anything reaches disk
      const meta = { rights: h('x-rights'), name: h('x-filename'), notes: h('x-notes'), analyze: h('x-analyze') !== 'false' };
      if (!R.RIGHTS.includes(meta.rights)) throw err(400, 'لازم تأكد إن الفيديو بتاعك أو معاك إذن تحلله');
      const tmp = await R.streamRefToTemp(req);
      const ref = await R.addRef(tmp, { name: meta.name, rights: meta.rights, notes: meta.notes });
      if (meta.analyze) AN.startAnalysis(ref.id);
      return json(res, 201, publicRef(R.getRef(ref.id)));
    }
    const r = R.getRef(id);
    if (!r) return json(res, 404, { error: 'reference not found' });
    if (!action) {
      if (m === 'GET') return json(res, 200, publicRef({ ...r, missing: !R.currentFingerprint(r) }));
      if (m === 'PATCH') return json(res, 200, publicRef(R.updateRef(id, await readJson(req))));
      if (m === 'DELETE') { AN.cancelAnalysis(id); await AN.waitAnalysis(id).catch(() => {}); R.deleteRef(id); return json(res, 200, { ok: true }); }
    }
    if (action === 'thumb' && m === 'GET') { if (!r.thumb) return json(res, 404, { error: 'no thumbnail' }); return sendFile(req, res, path.join(R.refDir(id), r.thumb), { cache: 'max-age=3600' }); }
    if (action === 'video' && m === 'GET') return sendFile(req, res, R.refFile(r)); // range requests → seekable preview
    if (action === 'analysis' && m === 'GET') { const a = AN.getAnalysis(id); return a ? json(res, 200, a) : json(res, 404, { error: 'not analyzed yet' }); }
    if (action === 'analyze' && m === 'POST') { const body = await readJson(req); const out = AN.startAnalysis(id, { force: body?.force === true }); return json(res, 202, { ...out, ref: publicRef(out.ref) }); }
    if (action === 'cancel' && m === 'POST') return json(res, 200, { cancelled: AN.cancelAnalysis(id), ref: publicRef(R.getRef(id)) });
  }
  if (kind === 'presets') {
    if (!id && m === 'GET') return json(res, 200, { presets: PS.listPresets() });
    if (id && action === 'apply' && m === 'POST') return json(res, 201, PS.applyPreset(id, await readJson(req)));
    if (id && !action && m === 'GET') { const p = PS.getPresetProfile(id); return p ? json(res, 200, p) : json(res, 404, { error: 'style preset not found' }); }
  }
  if (kind === 'profiles') {
    if (!id && m === 'GET') return json(res, 200, { profiles: PR.listProfiles().map(PR.summary) });
    if (!id && m === 'POST') return json(res, 201, PR.createProfile(await readJson(req)));
    if (id === 'schema' && m === 'GET') return json(res, 200, PR.SCHEMA);
    if (id === 'import' && m === 'POST') return json(res, 201, PR.importProfile(await readJson(req)));
    const p = PR.getProfile(id);
    if (!p) return json(res, 404, { error: 'style profile not found' });
    if (!action) {
      if (m === 'GET') return json(res, 200, p);
      if (m === 'PATCH') return json(res, 200, PR.updateProfile(id, await readJson(req)));
      if (m === 'DELETE') { PR.deleteProfile(id); return json(res, 200, { ok: true }); }
    }
    if (action === 'duplicate' && m === 'POST') return json(res, 201, PR.duplicateProfile(id, await readJson(req)));
    if (action === 'rebuild' && m === 'POST') return json(res, 200, PR.rebuildProfile(id, await readJson(req)));
    if (action === 'export' && m === 'GET') {
      const body = JSON.stringify(PR.exportProfile(id), null, 1);
      const fname = `style-${p.name.replace(/[^\p{L}\p{N}_-]+/gu, '-').slice(0, 40) || p.id}.json`;
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Disposition': `attachment; filename="${p.id}.json"; filename*=UTF-8''${encodeURIComponent(fname)}` });
      return res.end(body);
    }
  }
  return json(res, 404, { error: 'no such style route' });
}

/** Start-up: analyses that were running when the server stopped are marked interrupted. */
export function initStyles() { return R.recoverInterrupted(); }
export const shutdownStyles = () => AN.cancelAll();
