// App settings, kept separate from project data. No secrets are stored here.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { app } = require('electron');

const file = () => path.join(app.getPath('userData'), 'settings.json');
const MODES = new Set(['off', 'folder']);
const TYPES = ['review', 'mention', 'assigned', 'behind', 'deadline'];
let cache = null;

function load() {
  if (cache) return cache;
  let s = {};
  try { s = JSON.parse(fs.readFileSync(file(), 'utf8')); } catch {}
  cache = {
    deviceId: typeof s.deviceId === 'string' ? s.deviceId : crypto.randomUUID(),
    sync: {
      mode: MODES.has(s.sync?.mode) ? s.sync.mode : 'off',
      folder: typeof s.sync?.folder === 'string' ? s.sync.folder : '',
    },
    notify: {
      enabled: s.notify?.enabled !== false,
      types: Object.fromEntries(TYPES.map((t) => [t, s.notify?.types?.[t] !== false])),
    },
    // Internal bookkeeping for notifications. Never exposed to or editable from the UI.
    seen: Array.isArray(s.seen) ? s.seen.filter((x) => typeof x === 'string').slice(-1000) : [],
    baselined: s.baselined === true,
    deadlineSeen: s.deadlineSeen && typeof s.deadlineSeen === 'object' ? s.deadlineSeen : {},
  };
  persist();
  return cache;
}

function persist() {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  const tmp = file() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cache, null, 2));
  fs.renameSync(tmp, file());
}

const get = () => load();

function set(patch) {
  const s = load();
  if (patch?.sync) {
    if (MODES.has(patch.sync.mode)) s.sync.mode = patch.sync.mode;
    if (typeof patch.sync.folder === 'string' && path.isAbsolute(patch.sync.folder) && patch.sync.folder.length < 500)
      s.sync.folder = patch.sync.folder;
  }
  if (patch?.notify) {
    if (typeof patch.notify.enabled === 'boolean') s.notify.enabled = patch.notify.enabled;
    for (const t of TYPES) if (typeof patch.notify.types?.[t] === 'boolean') s.notify.types[t] = patch.notify.types[t];
  }
  persist();
  return s;
}

// What the UI is allowed to see.
const publicView = () => {
  const s = load();
  return { sync: s.sync, notify: s.notify };
};

const getSeen = () => load().seen;
function addSeen(urls) {
  const s = load();
  const have = new Set(s.seen);
  for (const u of urls) if (typeof u === 'string' && !have.has(u)) { s.seen.push(u); have.add(u); }
  s.seen = s.seen.slice(-1000);
  persist();
}
const isBaselined = () => load().baselined;
function setBaselined() { load().baselined = true; persist(); }
const getDeadlineSeen = () => load().deadlineSeen;
function markDeadlineSeen(key) {
  const s = load();
  s.deadlineSeen[key] = Date.now();
  const keys = Object.keys(s.deadlineSeen);
  if (keys.length > 500) for (const k of keys.slice(0, keys.length - 500)) delete s.deadlineSeen[k];
  persist();
}

module.exports = { get, set, publicView, getSeen, addSeen, isBaselined, setBaselined, getDeadlineSeen, markDeadlineSeen };
