// Tiny JSON store in the app's userData folder. One file you can back up.
const fs = require('fs');
const path = require('path');
const { app } = require('electron');
const crypto = require('crypto');

const file = () => path.join(app.getPath('userData'), 'workflow-data.json');

let data = null;

function load() {
  if (data) return data;
  try {
    data = JSON.parse(fs.readFileSync(file(), 'utf8'));
  } catch {
    data = { projects: [] };
  }
  return data;
}

function save() {
  const tmp = file() + '.tmp';
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file());
}

function list() {
  return load().projects;
}

function get(id) {
  return list().find((p) => p.id === id);
}

function add(folder) {
  const d = load();
  const norm = path.resolve(folder);
  const existing = d.projects.find((p) => p.path && path.resolve(p.path).toLowerCase() === norm.toLowerCase());
  if (existing) return { project: existing, duplicate: true };
  const project = {
    id: crypto.randomUUID(),
    name: path.basename(norm),
    path: norm,
    status: 'active',
    nextAction: '',
    nextActionUpdatedAt: null,
    lastOpenedAt: null,
    deadline: '',
    tags: [],
    links: [],
    notes: '',
    sessionId: null,
    chat: [],
    parentId: null,
    starred: false,
    addedAt: Date.now(),
  };
  d.projects.push(project);
  save();
  return { project, duplicate: false };
}

const EDITABLE = new Set([
  'name', 'status', 'nextAction', 'deadline', 'tags', 'links', 'notes',
  'lastOpenedAt', 'sessionId', 'chat', 'parentId', 'starred',
]);

// Fields that are shared by folder sync; changing one stamps the project so the newest edit wins.
const SYNC_FIELDS = new Set(['name', 'status', 'nextAction', 'deadline', 'tags', 'links', 'notes', 'starred', 'parentId']);

function update(id, patch) {
  const p = get(id);
  if (!p) return null;
  for (const [k, v] of Object.entries(patch)) {
    if (!EDITABLE.has(k)) continue;
    p[k] = v;
    if (SYNC_FIELDS.has(k)) p.modifiedAt = Date.now();
    if (k === 'nextAction') p.nextActionUpdatedAt = Date.now();
  }
  if (Array.isArray(p.chat) && p.chat.length > 60) p.chat = p.chat.slice(-60);
  save();
  return p;
}

// Used by folder sync: apply remote values without re-stamping them as a local edit.
function applySynced(id, fields, modifiedAt) {
  const p = get(id);
  if (!p) return;
  Object.assign(p, fields, { modifiedAt });
  save();
}

function setParentQuiet(id, parentId) {
  const p = get(id);
  if (!p) return;
  p.parentId = parentId;
  save();
}

function restoreGroup(id, fields, modifiedAt) {
  const d = load();
  if (d.projects.some((p) => p.id === id)) return;
  d.projects.push({
    id, path: '', virtual: true, lastOpenedAt: null, sessionId: null, chat: [], parentId: null,
    addedAt: Date.now(), ...fields, modifiedAt,
  });
  save();
}

function addGroup(name) {
  const d = load();
  const project = {
    id: crypto.randomUUID(), name, path: '', virtual: true, status: 'active', nextAction: '',
    nextActionUpdatedAt: null, lastOpenedAt: null, deadline: '', tags: [], links: [], notes: '',
    sessionId: null, chat: [], parentId: null, starred: false, addedAt: Date.now(),
  };
  d.projects.push(project);
  save();
  return project;
}

function remove(id) {
  const d = load();
  d.projects = d.projects.filter((p) => p.id !== id);
  // Anything that was grouped under it goes back to automatic placement.
  d.projects.forEach((p) => { if (p.parentId === id) p.parentId = null; });
  save();
}

module.exports = { list, get, add, addGroup, update, remove, applySynced, setParentQuiet, restoreGroup };
