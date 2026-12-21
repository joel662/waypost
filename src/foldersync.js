// Folder sync: keeps one JSON file in a user-chosen folder (OneDrive, Dropbox, a git repo...).
// Only metadata syncs. Paths and Claude chats stay on this machine.
// Projects are matched across machines by GitHub remote + folder name, not by path.
const fs = require('fs');
const path = require('path');
const { run, parseRepo } = require('./sync');

const FILE = 'waypost-sync.json';
const OLD_FILE = 'workflow-sync.json';
const STATUSES = new Set(['active', 'idea', 'shipped', 'paused', 'abandoned']);
const SYNCED = ['name', 'status', 'nextAction', 'nextActionUpdatedAt', 'deadline', 'tags', 'links', 'notes', 'starred'];
const SYNCED_KEYS = [...SYNCED, 'parentId'];

async function keyFor(p) {
  if (p.virtual) return `group:${p.id}`;
  const base = path.basename(p.path).toLowerCase();
  const rem = await run('git', ['-C', p.path, 'remote', 'get-url', 'origin']);
  if (rem.ok && rem.out) return `remote:${(parseRepo(rem.out) || rem.out).toLowerCase()}#${base}`;
  return `name:${base}`;
}

// Everything read from the shared file is untrusted: copy only known fields, with strict types.
function sanitize(r) {
  const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
  const out = {
    name: str(r.name, 200) || 'Untitled',
    status: STATUSES.has(r.status) ? r.status : 'active',
    nextAction: str(r.nextAction, 500),
    nextActionUpdatedAt: Number.isFinite(r.nextActionUpdatedAt) ? r.nextActionUpdatedAt : null,
    deadline: /^\d{4}-\d{2}-\d{2}$/.test(r.deadline || '') ? r.deadline : '',
    tags: Array.isArray(r.tags) ? r.tags.filter((t) => typeof t === 'string').slice(0, 50).map((t) => t.slice(0, 40)) : [],
    links: Array.isArray(r.links)
      ? r.links
          .filter((l) => l && typeof l.url === 'string' && /^https?:\/\//i.test(l.url))
          .slice(0, 50)
          .map((l) => ({ label: str(l.label, 100), url: l.url.slice(0, 1000) }))
      : [],
    notes: str(r.notes, 20000),
    starred: r.starred === true,
  };
  return out;
}

const pack = (p, parentKey) => ({
  ...Object.fromEntries(SYNCED.map((k) => [k, p[k]])),
  virtual: !!p.virtual,
  parentKey,
  modifiedAt: p.modifiedAt || 0,
});

async function runSync({ store, folder }) {
  if (!folder || !fs.existsSync(folder)) throw new Error('Sync folder not found. Choose it again in Settings.');
  const file = path.join(folder, FILE);
  const readFrom = !fs.existsSync(file) && fs.existsSync(path.join(folder, OLD_FILE)) ? path.join(folder, OLD_FILE) : file;

  let items = {};
  if (fs.existsSync(readFrom)) {
    let parsed;
    try { parsed = JSON.parse(fs.readFileSync(readFrom, 'utf8')); }
    catch { throw new Error('The sync file is unreadable (maybe mid-upload). Leaving it untouched; try again shortly.'); }
    if (parsed && typeof parsed.items === 'object' && parsed.items) items = parsed.items;
  }

  const local = store.list();
  const keys = new Map(await Promise.all(local.map(async (p) => [p.id, await keyFor(p)])));
  const idByKey = new Map();
  for (const p of local) if (!idByKey.has(keys.get(p.id))) idByKey.set(keys.get(p.id), p.id);

  let applied = 0;
  let pushed = 0;
  const touched = [];

  for (const p of local) {
    const k = keys.get(p.id);
    const r = items[k];
    const mod = p.modifiedAt || 0;
    if (r && Number.isFinite(r.modifiedAt) && r.modifiedAt > mod) {
      store.applySynced(p.id, sanitize(r), r.modifiedAt);
      touched.push([p.id, r.parentKey]);
      applied++;
    } else if (!r || mod > (Number.isFinite(r.modifiedAt) ? r.modifiedAt : 0)) {
      const pk = p.parentId === 'none' ? 'none' : p.parentId ? keys.get(p.parentId) || null : null;
      if (mod > 0 || !r) { items[k] = pack(p, pk); pushed++; }
    }
  }

  // Groups made on another machine have no folder, so they can simply be recreated here.
  for (const [k, r] of Object.entries(items)) {
    if (!k.startsWith('group:') || idByKey.has(k) || !r || r.virtual !== true) continue;
    const id = k.slice('group:'.length);
    if (!/^[0-9a-f-]{36}$/i.test(id)) continue;
    store.restoreGroup(id, sanitize(r), Number.isFinite(r.modifiedAt) ? r.modifiedAt : 0);
    idByKey.set(k, id);
    touched.push([id, r.parentKey]);
    applied++;
  }

  // Resolve parents now that every project and group exists.
  for (const [id, pk] of touched) {
    const parentId = pk === 'none' ? 'none' : pk && idByKey.has(pk) ? idByKey.get(pk) : null;
    store.setParentQuiet(id, parentId === id ? null : parentId);
  }

  if (pushed || readFrom !== file) fs.writeFileSync(file + '.tmp', JSON.stringify({ version: 1, updatedAt: Date.now(), items }, null, 2));
  if (pushed || readFrom !== file) fs.renameSync(file + '.tmp', file);

  const unmatched = Object.keys(items).filter((k) => !idByKey.has(k)).length;
  return { applied, pushed, unmatched };
}

module.exports = { run: runSync, SYNCED_KEYS };
