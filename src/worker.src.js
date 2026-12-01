// QCC Job Site Workflow board — Cloudflare Worker + D1
// Bindings: DB (D1 database). Variable: BOARD_KEY (the private link path).
// The page is served only at https://<host>/<BOARD_KEY>/ ; everything else is 404.

const HTML = __HTML__;
const SEED = __SEED__;

const FIELDS = ['name','parent','party','owner','furnishedBy','installedBy','planRef','start','end','due','pct','notes'];
let ready = false;

async function ensure(db) {
  if (ready) return;
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS tasks_upd ON tasks(updated_at)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS photos (id TEXT PRIMARY KEY, task_id TEXT, caption TEXT, who TEXT, at INTEGER NOT NULL, mime TEXT, img BLOB)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS photos_at ON photos(at)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS log (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, who TEXT, action TEXT, task_id TEXT, task_name TEXT, changes TEXT, detail TEXT, snapshot TEXT)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)`),
  ]);
  ready = true;
}

const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' } });
const bad = (msg, status = 400) => json({ error: msg }, status);
const clean = (v, n = 2000) => String(v ?? '').slice(0, n);
const who = (v) => clean(v, 60).trim() || 'Someone';

function sanitize(d) {
  const o = {};
  for (const k of FIELDS) {
    if (k === 'pct') o.pct = Math.max(0, Math.min(100, Number(d.pct) || 0));
    else o[k] = clean(d[k], k === 'notes' ? 8000 : 500);
  }
  o.order = Number.isFinite(+d.order) ? +d.order : 999;
  for (const k of ['start', 'end', 'due']) if (o[k] && !/^\d{4}-\d{2}-\d{2}$/.test(o[k])) o[k] = '';
  return o;
}
function diff(a, b) {
  return FIELDS.filter(k => String(a[k] ?? '') !== String(b[k] ?? '')).map(k => ({ f: k, from: a[k] ?? '', to: b[k] ?? '' }));
}
async function addLog(db, e) {
  await db.prepare(`INSERT INTO log (at, who, action, task_id, task_name, changes, detail, snapshot) VALUES (?,?,?,?,?,?,?,?)`)
    .bind(Date.now(), e.who, e.action, e.taskId || '', e.taskName || '', JSON.stringify(e.changes || []), e.detail || '', e.snapshot ? JSON.stringify(e.snapshot) : null).run();
}
async function getTask(db, id) {
  const r = await db.prepare(`SELECT data, deleted FROM tasks WHERE id=?`).bind(id).first();
  return r ? { ...JSON.parse(r.data), id, deleted: !!r.deleted } : null;
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const key = env.BOARD_KEY;
    if (!key || !env.DB) return new Response('Board not configured (needs BOARD_KEY and DB binding).', { status: 500 });
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts[0] !== key) return new Response('Not found', { status: 404, headers: { 'x-robots-tag': 'noindex' } });
    if (parts.length === 1 && !url.pathname.endsWith('/')) return Response.redirect(url.origin + '/' + key + '/', 302);
    const db = env.DB;
    await ensure(db);
    const route = parts.slice(1);
    const m = req.method;

    try {
      if (route.length === 0 && m === 'GET')
        return new Response(HTML, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex, nofollow', 'referrer-policy': 'no-referrer' } });

      if (route[0] === 'robots.txt') return new Response('User-agent: *\nDisallow: /\n');

      if (route[0] === 'photo' && route[1] && m === 'GET') {
        const r = await db.prepare(`SELECT img, mime FROM photos WHERE id=?`).bind(route[1]).first();
        if (!r) return new Response('Not found', { status: 404 });
        return new Response(r.img instanceof ArrayBuffer ? r.img : new Uint8Array(r.img), { headers: { 'content-type': r.mime || 'image/jpeg', 'cache-control': 'private, max-age=31536000, immutable' } });
      }

      if (route[0] !== 'api') return new Response('Not found', { status: 404 });
      const a = route[1];

      if (a === 'state' && m === 'GET') {
        const since = Number(url.searchParams.get('since')) || 0;
        const logSince = Number(url.searchParams.get('logSince')) || 0;
        const now = Date.now();
        const [t, p, l, meta, cnt] = await db.batch([
          db.prepare(`SELECT id, data, updated_at, deleted FROM tasks WHERE updated_at >= ?`).bind(since),
          db.prepare(`SELECT id, task_id, caption, who, at FROM photos WHERE at >= ?`).bind(since),
          db.prepare(`SELECT * FROM log WHERE id > ? ORDER BY id LIMIT 2000`).bind(logSince),
          db.prepare(`SELECT k, v FROM meta`),
          db.prepare(`SELECT COUNT(*) AS n FROM tasks`),
        ]);
        return json({
          now,
          empty: cnt.results[0].n === 0,
          tasks: t.results.map(r => r.deleted ? { id: r.id, deleted: true } : { ...JSON.parse(r.data), id: r.id, updatedAt: r.updated_at }),
          photos: p.results.map(r => ({ id: r.id, taskId: r.task_id, caption: r.caption, by: r.who, at: r.at })),
          log: l.results.map(r => ({ id: r.id, at: r.at, who: r.who, action: r.action, taskId: r.task_id, taskName: r.task_name, changes: JSON.parse(r.changes || '[]'), detail: r.detail, restorable: !!r.snapshot })),
          meta: Object.fromEntries(meta.results.map(r => [r.k, r.v])),
        });
      }

      if (a === 'jib-photos' && m === 'GET') {
        const feedUrl = (env.PHOTO_FEED_URL || '').replace(/\/+$/, '');
        if (!/^https:\/\/|^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(feedUrl)) return json({ photos: [], error: 'photo feed not configured' });
        const cache = caches.default;
        const ck = new Request(feedUrl + '/jib/photos');
        let r = await cache.match(ck);
        if (!r) {
          const up = await fetch(feedUrl + '/jib/photos', { headers: { accept: 'application/json' } });
          if (!up.ok) return json({ photos: [], error: 'feed returned ' + up.status });
          const d = await up.json();
          r = json({ photos: Array.isArray(d.photos) ? d.photos : [] });
          r.headers.set('cache-control', 'public, max-age=30');
          await cache.put(ck, r.clone());
        }
        return new Response(r.body, { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
      }

      if (a === 'tasks' && route[2]) {
        const id = clean(route[2], 80);
        if (!/^[A-Za-z0-9_-]+$/.test(id)) return bad('bad id');
        if (m === 'PUT') {
          const body = await req.json();
          const name = who(body.who);
          const data = sanitize(body.data || {});
          if (!data.name) return bad('Name is required');
          if (data.parent === id) return bad('An item cannot go under itself');
          const old = await getTask(db, id);
          const isNew = !old || old.deleted;
          const ch = isNew ? [] : diff(old, data);
          if (!isNew && !ch.length) return json({ ok: true, unchanged: true });
          const now = Date.now();
          data.updatedAt = now; data.updatedBy = name;
          await db.prepare(`INSERT INTO tasks (id, data, updated_at, deleted) VALUES (?,?,?,0) ON CONFLICT(id) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at, deleted=0`)
            .bind(id, JSON.stringify(data), now).run();
          let detail = '';
          if (isNew) { const p = data.parent ? await getTask(db, data.parent) : null; detail = p ? 'Under ' + p.name : 'Top-level category'; }
          await addLog(db, { who: name, action: isNew ? 'Created' : 'Edited', taskId: id, taskName: data.name, changes: ch, detail });
          return json({ ok: true });
        }
        if (m === 'DELETE') {
          const name = who(url.searchParams.get('who'));
          const old = await getTask(db, id);
          if (!old || old.deleted) return bad('Not found', 404);
          const kid = await db.prepare(`SELECT 1 FROM tasks WHERE deleted=0 AND json_extract(data,'$.parent')=? LIMIT 1`).bind(id).first();
          if (kid) return bad('Move or delete the items inside it first');
          const parent = old.parent ? await getTask(db, old.parent) : null;
          await db.prepare(`UPDATE tasks SET deleted=1, updated_at=? WHERE id=?`).bind(Date.now(), id).run();
          const { deleted, ...snap } = old;
          await addLog(db, { who: name, action: 'Deleted', taskId: id, taskName: old.name, snapshot: snap,
            detail: `Was under ${parent ? parent.name : 'top level'}; ${old.owner || '—'}, ${old.start || '—'} to ${old.end || '—'}, ${old.pct || 0}% complete` });
          return json({ ok: true });
        }
      }

      if (a === 'parties' && m === 'POST') {
        const body = await req.json().catch(() => ({}));
        const name = who(body.who);
        const label = clean(body.label, 60).trim();
        const short = clean(body.short, 14).trim() || label.slice(0, 14);
        if (!label) return bad('Name is required');
        const row = await db.prepare(`SELECT v FROM meta WHERE k='parties'`).first();
        const list = row ? JSON.parse(row.v || '[]') : [];
        const existing = list.find(p => p.label.toLowerCase() === label.toLowerCase());
        if (existing) return json({ ok: true, id: existing.id, parties: list });
        let base = 'c-' + (label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'contractor');
        let id = base, n = 2; while (list.some(p => p.id === id)) id = base + '-' + n++;
        const colors = ['#7b5ea7', '#b5651d', '#2a9d8f', '#c0392b', '#5d6d7e', '#8e44ad', '#16a085', '#d35400', '#27ae60', '#2c3e50'];
        list.push({ id, label, short, color: colors[list.length % colors.length] });
        await db.prepare(`INSERT OR REPLACE INTO meta (k, v) VALUES ('parties', ?)`).bind(JSON.stringify(list)).run();
        await addLog(db, { who: name, action: 'Added contractor', taskName: label, detail: `Tag “${short}” added to the Whose work list` });
        return json({ ok: true, id, parties: list });
      }

      if (a === 'restore' && route[2] && m === 'POST') {
        const body = await req.json().catch(() => ({}));
        const name = who(body.who);
        const e = await db.prepare(`SELECT * FROM log WHERE id=?`).bind(Number(route[2])).first();
        if (!e || !e.snapshot) return bad('Nothing to restore');
        const cur = await getTask(db, e.task_id);
        if (cur && !cur.deleted) return bad('That item is already on the board');
        const snap = JSON.parse(e.snapshot);
        const { id, ...data } = snap;
        if (data.parent) { const p = await getTask(db, data.parent); if (!p || p.deleted) data.parent = ''; }
        const now = Date.now(); data.updatedAt = now; data.updatedBy = name;
        await db.prepare(`INSERT INTO tasks (id, data, updated_at, deleted) VALUES (?,?,?,0) ON CONFLICT(id) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at, deleted=0`)
          .bind(e.task_id, JSON.stringify(data), now).run();
        await addLog(db, { who: name, action: 'Restored', taskId: e.task_id, taskName: data.name, detail: data.parent ? '' : 'Restored at top level (its category was gone)' });
        return json({ ok: true });
      }

      if (a === 'photos' && m === 'POST') {
        const body = await req.json();
        const name = who(body.who);
        const mt = /^data:(image\/(jpeg|png|webp));base64,(.+)$/.exec(body.dataUrl || '');
        if (!mt) return bad('Not an image');
        const bin = Uint8Array.from(atob(mt[3]), c => c.charCodeAt(0));
        if (bin.length > 1_500_000) return bad('Photo too large');
        const id = 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
        const taskId = clean(body.taskId, 80);
        const t = taskId ? await getTask(db, taskId) : null;
        await db.prepare(`INSERT INTO photos (id, task_id, caption, who, at, mime, img) VALUES (?,?,?,?,?,?,?)`)
          .bind(id, taskId, clean(body.caption, 300), name, Date.now(), mt[1], bin).run();
        await addLog(db, { who: name, action: 'Uploaded photo', taskId, taskName: t ? t.name : 'General', detail: clean(body.caption, 300) });
        return json({ ok: true, id });
      }

      if (a === 'import-seed' && m === 'POST') {
        const body = await req.json().catch(() => ({}));
        const c = await db.prepare(`SELECT COUNT(*) AS n FROM tasks`).first();
        if (c.n > 0) return bad('The board already has data');
        const now = Date.now();
        const stmts = SEED.tasks.map(t => { const { id, ...d } = t; const data = { ...sanitize(d), updatedAt: now, updatedBy: 'Initial import' };
          return db.prepare(`INSERT INTO tasks (id, data, updated_at, deleted) VALUES (?,?,?,0)`).bind(id, JSON.stringify(data), now); });
        for (const [k, v] of Object.entries(SEED.meta || {})) stmts.push(db.prepare(`INSERT OR REPLACE INTO meta (k, v) VALUES (?,?)`).bind(k, v));
        await db.batch(stmts);
        await addLog(db, { who: who(body.who), action: 'Imported', taskName: 'Starting schedule', detail: `${SEED.tasks.length} items loaded` });
        return json({ ok: true });
      }

      return new Response('Not found', { status: 404 });
    } catch (err) {
      return bad('Server error: ' + (err && err.message || err), 500);
    }
  },
};
