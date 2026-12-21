'use strict';

const STATUSES = ['active', 'idea', 'shipped', 'paused', 'abandoned'];
const DAY = 86400000;

const state = {
  projects: [],
  info: {}, // id -> scan result
  view: 'focus',
  q: '',
  status: 'all',
  openId: null,
  busy: new Set(), // ids with an AI request in flight
  collapsed: new Set(), // group ids the user collapsed
  selectMode: false,
  selected: new Set(),
  shown: [],
  onSelChange: null,
  settings: null,
  sync: { running: false, at: null, repos: {}, inbox: null },
};

// ---------- helpers ----------
function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

const fmtBytes = (b) => {
  if (b == null) return '–';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
  return `${b >= 10 || i === 0 ? Math.round(b) : b.toFixed(1)} ${u[i]}`;
};
const daysAgo = (ms) => (ms ? Math.floor((Date.now() - ms) / DAY) : null);
const agoText = (ms) => {
  const d = daysAgo(ms);
  if (d == null) return 'unknown';
  if (d <= 0) return 'today';
  if (d === 1) return 'yesterday';
  if (d < 60) return `${d} days ago`;
  return `${Math.round(d / 30)} months ago`;
};
const daysUntil = (iso) => {
  if (!iso) return null;
  const t = new Date(iso + 'T23:59:59').getTime();
  return Math.ceil((t - Date.now()) / DAY);
};
const deadlineText = (d) => (d == null ? '' : d < 0 ? `${-d}d overdue` : d === 0 ? 'due today' : `due in ${d}d`);

function toast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => t.classList.add('hidden'), 3000);
}

const byId = (id) => state.projects.find((p) => p.id === id);

function toggleStar(p) {
  save(p, { starred: !p.starred });
  renderMain();
  if (state.openId === p.id && !state.busy.has(p.id)) openDrawer(p.id);
}
const starButton = (p) =>
  h('button', {
    class: p.starred ? 'star on' : 'star',
    title: p.starred ? 'Unstar' : 'Star: pin to top of Focus',
    onclick: (e) => { e.stopPropagation(); toggleStar(p); },
  }, p.starred ? '★' : '☆');

// ---------- grouping: a project can be nested under another ----------
const normPath = (s) => s.replace(/\//g, '\\').toLowerCase().replace(/\\+$/, '');
const byName = (a, b) => a.name.localeCompare(b.name);
function parentOf(p) {
  if (p.parentId === 'none') return null;
  if (p.parentId) {
    const x = byId(p.parentId);
    if (x && x.id !== p.id) return x;
  }
  const me = normPath(p.path);
  let best = null;
  for (const q of state.projects) {
    if (q.id === p.id) continue;
    const qp = normPath(q.path);
    if (me.startsWith(qp + '\\') && (!best || qp.length > normPath(best.path).length)) best = q;
  }
  return best;
}
const childrenOf = (p) => state.projects.filter((c) => parentOf(c) === p).sort(byName);
function descendants(p, seen = new Set()) {
  for (const c of childrenOf(p)) {
    if (seen.has(c.id)) continue;
    seen.add(c.id);
    descendants(c, seen);
  }
  return [...seen].map(byId);
}
const isContainer = (p) => !state.info[p.id]?.git?.isRepo && childrenOf(p).length > 0;

// ---------- scoring for "what should I work on" ----------
function focusScore(p) {
  if (p.virtual || isContainer(p)) return null;
  const i = state.info[p.id];
  const reasons = [];
  let score = 0;
  const dl = daysUntil(p.deadline);
  if (dl != null && p.status !== 'shipped' && p.status !== 'abandoned') {
    if (dl <= 21) {
      score += 120 - dl * 3;
      reasons.push(deadlineText(dl));
    }
  }
  if (p.status === 'active') {
    score += 30;
    const idle = daysAgo(i?.lastChanged);
    if (idle != null && idle > 3) {
      score += Math.min(idle, 30);
      reasons.push(`idle ${idle} days`);
    }
    if (i?.git?.dirtyCount) {
      score += 20;
      reasons.push(`${i.git.dirtyCount} uncommitted change${i.git.dirtyCount > 1 ? 's' : ''}`);
    }
    if (!p.nextAction) reasons.push('no next action saved');
  } else if (!reasons.length) {
    return null;
  }
  return { p, score, reasons };
}

// ---------- scanning ----------
let renderTimer = null;
function scheduleRender() {
  clearTimeout(renderTimer);
  renderTimer = setTimeout(() => {
    renderMain();
    if (state.openId) { updateFacts(); updateGh(); }
  }, 150);
}

async function scanAll() {
  for (const p of state.projects) {
    if (state.info[p.id]?.scannedAt && Date.now() - state.info[p.id].scannedAt < 60000) continue;
    try {
      state.info[p.id] = await window.api.scan(p.id);
    } catch (e) {
      state.info[p.id] = { error: String(e) };
    }
    scheduleRender();
  }
}

async function rescan(id) {
  state.info[id] = await window.api.scan(id);
  scheduleRender();
}

// ---------- cards ----------
function statusLabel(p) {
  return h('span', { class: `s-${p.status}` }, p.status);
}

function gitChips(i, container) {
  const chips = [];
  if (!i) return chips;
  if (i.missing) return [h('span', { class: 'chip bad' }, 'folder missing')];
  if (!i.git?.isRepo) {
    if (!container) chips.push(h('span', { class: 'chip warn' }, 'no git'));
  } else {
    if (i.git.branch) chips.push(h('span', { class: 'chip' }, '⎇ ' + i.git.branch));
    if (i.git.dirtyCount) chips.push(h('span', { class: 'chip warn' }, `${i.git.dirtyCount} uncommitted`));
    if (i.git.ahead > 0) chips.push(h('span', { class: 'chip warn' }, `${i.git.ahead} unpushed`));
    if (!i.git.remote) chips.push(h('span', { class: 'chip warn' }, 'no remote'));
    if (!i.git.dirtyCount && i.git.remote && !i.git.ahead) chips.push(h('span', { class: 'chip ok' }, 'backed up'));
  }
  return chips;
}

function syncChips(p) {
  const d = state.sync.repos[p.id];
  if (!d) return [];
  const chips = [];
  if (d.behind > 0) chips.push(h('span', { class: 'chip warn', title: 'New commits on the remote. Open the project to see them.' }, `${d.behind} behind`));
  if (d.prs?.length) chips.push(h('span', { class: 'chip', title: 'Open pull requests' }, `${d.prs.length} PR${d.prs.length > 1 ? 's' : ''}`));
  if (d.issues?.length) chips.push(h('span', { class: 'chip', title: 'Open issues' }, `${d.issues.length} issue${d.issues.length > 1 ? 's' : ''}`));
  if (d.error) chips.push(h('span', { class: 'chip bad', title: d.error }, 'sync error'));
  return chips;
}

function toggleSel(p, el) {
  if (state.selected.has(p.id)) state.selected.delete(p.id);
  else state.selected.add(p.id);
  const on = state.selected.has(p.id);
  el.classList.toggle('sel', on);
  const box = el.querySelector('.selbox');
  if (box) box.checked = on;
  state.onSelChange?.();
}

function moveSelected(target) {
  const ids = new Set(state.selected);
  // A selected project whose parent is also selected travels with that parent.
  const movers = [...ids].map(byId).filter((p) => p && !ids.has(parentOf(p)?.id));
  if (!movers.length) return toast('Select some projects first');
  for (const p of movers) if (p.id !== target) save(p, { parentId: target });
  state.selected.clear();
  state.selectMode = false;
  toast(`Moved ${movers.length} project${movers.length > 1 ? 's' : ''}`);
  renderMain();
}

function selectionBar() {
  const count = h('span', { class: 'selcount' });
  state.onSelChange = () => { count.textContent = `${state.selected.size} selected`; };
  state.onSelChange();
  const name = h('input', { placeholder: 'New group name…' });
  const groupBtn = h('button', { class: 'primary' }, 'Group selected');
  groupBtn.addEventListener('click', async () => {
    const n = name.value.trim();
    if (!n) return toast('Type a group name first');
    const g = await window.api.addGroup(n);
    state.projects = await window.api.list();
    if (!state.selected.size) { state.selectMode = false; toast(`Created empty group "${g.name}"`); return renderMain(); }
    moveSelected(g.id);
  });
  // Existing parents to move into: anything not selected and not inside a selected project.
  const blocked = new Set(state.selected);
  state.selected.forEach((id) => { const q = byId(id); if (q) descendants(q).forEach((c) => blocked.add(c.id)); });
  const move = h('select', {}, h('option', { value: '' }, 'Move into…'),
    state.projects.filter((q) => !blocked.has(q.id)).sort(byName).map((q) => h('option', { value: q.id }, q.name)));
  move.addEventListener('change', () => move.value && moveSelected(move.value));
  const top = h('button', { class: 'ghost' }, 'Make top-level');
  top.addEventListener('click', () => moveSelected('none'));
  const all = h('button', { class: 'ghost' }, 'Select all shown');
  all.addEventListener('click', () => { state.shown.forEach((q) => state.selected.add(q.id)); renderMain(); });
  const none = h('button', { class: 'ghost' }, 'Clear');
  none.addEventListener('click', () => { state.selected.clear(); renderMain(); });
  return h('div', { class: 'selbar' }, count, all, none, name, groupBtn, move, top);
}

function projectCard(p, reasons, opts = {}) {
  const i = state.info[p.id];
  const dl = daysUntil(p.deadline);
  const kids = opts.kids || [];
  const all = kids.length ? descendants(p) : [];
  const lc = p.virtual ? Math.max(0, ...all.map((c) => state.info[c.id]?.lastChanged || 0)) : i?.lastChanged;
  const dirty = all.reduce((n, c) => n + (state.info[c.id]?.git?.dirtyCount || 0), 0);
  const rollChips = kids.length
    ? [
        h('span', { class: 'chip' }, `${all.length} sub-project${all.length > 1 ? 's' : ''}`),
        dirty ? h('span', { class: 'chip warn' }, `${dirty} uncommitted across parts`) : null,
      ]
    : [];
  const par = opts.crumb ? parentOf(p) : null;
  const title = par ? `${par.name} › ${p.name}` : p.name;
  const chev = kids.length
    ? h('button', {
        class: 'chev',
        title: 'Show/hide sub-projects',
        onclick: (e) => { e.stopPropagation(); state.collapsed.has(p.id) ? state.collapsed.delete(p.id) : state.collapsed.add(p.id); renderMain(); },
      }, state.collapsed.has(p.id) ? '▶' : '▼')
    : null;
  return h(
    'div',
    {
      class: state.selectMode && state.selected.has(p.id) ? 'card sel' : 'card',
      onclick: (e) => (state.selectMode ? toggleSel(p, e.currentTarget) : openDrawer(p.id)),
    },
    h('div', { class: 'top' }, h('div', { class: 'name' }, state.selectMode ? h('input', { type: 'checkbox', class: 'selbox', checked: state.selected.has(p.id) }) : null, starButton(p), chev, title), statusLabel(p)),
    h('div', { class: 'mid' },
      h('div', { class: p.nextAction ? 'next' : 'next empty' }, p.nextAction || 'No next action yet'),
      reasons?.length ? h('div', { class: 'reason' }, reasons.join(' · ')) : null),
    h(
      'div',
      { class: 'chips' },
      ...(i?.types || []).map((t) => h('span', { class: 'chip' }, t)),
      lc ? h('span', { class: 'chip' }, `changed ${agoText(lc)}`) : !i ? h('span', { class: 'chip' }, 'scanning…') : null,
      dl != null && p.status !== 'shipped' ? h('span', { class: `chip ${dl < 0 ? 'bad' : dl <= 7 ? 'warn' : ''}` }, deadlineText(dl)) : null,
      ...rollChips,
      ...gitChips(i, kids.length > 0),
      ...syncChips(p),
      ...p.tags.map((t) => h('span', { class: 'chip' }, '#' + t))
    )
  );
}

function projectBlock(p, opts = {}) {
  const kids = childrenOf(p);
  const block = h('div', { class: 'block' }, projectCard(p, opts.reasons || null, { kids, crumb: opts.crumb }));
  if (kids.length && !state.collapsed.has(p.id)) block.append(h('div', { class: 'kids' }, kids.map((k) => projectBlock(k))));
  return block;
}

// ---------- views ----------
function emptyState() {
  return h(
    'div',
    { class: 'empty-state' },
    h('p', {}, 'No projects yet.'),
    h('button', { class: 'primary', onclick: addProjects }, '+ Add your first project folder')
  );
}

function viewFocus() {
  const starred = state.projects.filter((p) => p.starred).sort(byName);
  const wrap = h('div', {}, h('h1', {}, 'Focus'), h('div', { class: 'sub' }, 'Your starred projects.'));
  if (!state.projects.length) return wrap.appendChild(emptyState()), wrap;
  wrap.append(
    starred.length
      ? h('div', { class: 'grid' }, starred.map((p) => projectBlock(p, { crumb: true, reasons: focusScore(p)?.reasons })))
      : h('div', { class: 'empty-state' }, 'Nothing starred yet. Click the ☆ next to a project to pin it here.')
  );
  return wrap;
}

function viewAll() {
  const wrap = h('div', {}, h('h1', {}, 'All projects'), h('div', { class: 'sub' }, `${state.projects.length} tracked`));
  if (!state.projects.length) return wrap.appendChild(emptyState()), wrap;
  const q = h('input', { placeholder: 'Search name, tag, type…', value: state.q });
  q.addEventListener('input', () => { state.q = q.value; renderList(); });
  const sel = h('select', {}, h('option', { value: 'all' }, 'All statuses'), STATUSES.map((s) => h('option', { value: s }, s)));
  sel.value = state.status;
  sel.addEventListener('change', () => { state.status = sel.value; renderList(); });
  const list = h('div', { class: 'grid' });
  function renderList() {
    const needle = state.q.trim().toLowerCase();
    const matches = (p) => {
      if (state.status !== 'all' && p.status !== state.status) return false;
      if (!needle) return true;
      const hay = [p.name, ...p.tags, ...(state.info[p.id]?.types || [])].join(' ').toLowerCase();
      return hay.includes(needle);
    };
    const hasStar = (p) => (p.starred || descendants(p).some((c) => c.starred) ? 1 : 0);
    const latest = (p) => Math.max(state.info[p.id]?.lastChanged || 0, ...descendants(p).map((c) => state.info[c.id]?.lastChanged || 0));
    const items = state.projects
      .filter((p) => !parentOf(p))
      .filter((p) => matches(p) || descendants(p).some(matches))
      .sort((a, b) => (hasStar(b) - hasStar(a)) || latest(b) - latest(a));
    state.shown = items;
    list.replaceChildren(...items.map((p) => projectBlock(p)));
    if (!items.length) list.append(h('div', { class: 'empty-state' }, 'No matches.'));
  }
  renderList();
  const selBtn = h('button', { class: 'ghost' }, state.selectMode ? 'Done' : 'Select');
  selBtn.addEventListener('click', () => { state.selectMode = !state.selectMode; state.selected.clear(); renderMain(); });
  wrap.append(h('div', { class: 'toolbar' }, q, sel, selBtn), ...(state.selectMode ? [selectionBar()] : []), list);
  return wrap;
}

function projectForRepo(repo) {
  const r = (repo || '').toLowerCase();
  return state.projects.find((p) => (state.sync.repos[p.id]?.repo || '').toLowerCase() === r);
}

function inboxItem(it) {
  const proj = projectForRepo(it.repo);
  return h('div', { class: 'item', onclick: () => window.api.openLink(it.url) },
    h('div', { class: 'l' },
      h('div', { class: 't' }, (it.kind === 'pr' ? '⇄ ' : '● ') + it.title + (it.isDraft ? ' (draft)' : '')),
      h('div', { class: 'm' }, `${it.repo} #${it.number}${it.author ? ' · ' + it.author : ''}${proj ? ' · ↳ ' + proj.name : ''}`)),
    h('div', { class: 'm' }, agoText(Date.parse(it.updatedAt))));
}

const inboxCount = () => {
  const i = state.sync.inbox;
  return i && !i.error ? i.reviewRequested.length + i.mentions.length + i.assigned.length : 0;
};

function viewInbox() {
  const i = state.sync.inbox;
  const wrap = h('div', {}, h('h1', {}, 'Inbox'),
    h('div', { class: 'sub' }, i?.login ? `GitHub activity for @${i.login}` : 'GitHub activity'));
  if (!i) return wrap.appendChild(h('div', { class: 'empty-state' }, state.sync.running ? 'Syncing…' : 'Click ⟳ Sync to load your GitHub activity.')), wrap;
  if (i.error) return wrap.appendChild(h('div', { class: 'empty-state' }, 'Could not load GitHub activity: ' + i.error)), wrap;
  const sections = [
    ['Review requested', i.reviewRequested],
    ['You were mentioned', i.mentions],
    ['Assigned to you', i.assigned],
    ['Your open pull requests', i.myPrs],
  ];
  let any = false;
  sections.forEach(([title, items], idx) => {
    if (!items.length) return;
    any = true;
    wrap.append(h('h2', idx ? {} : { class: 'first' }, `${title} (${items.length})`), ...items.map(inboxItem));
  });
  if (!any) wrap.append(h('div', { class: 'empty-state' }, 'All clear. Nothing is waiting on you.'));
  if (i.errors?.length) wrap.append(h('div', { class: 'sub' }, 'Some searches failed: ' + i.errors.join('; ')));
  return wrap;
}

function viewSettings() {
  const wrap = h('div', {}, h('h1', {}, 'Settings'));
  const s = state.settings;
  if (!s) return wrap.appendChild(h('div', { class: 'sub' }, 'Loading…')), wrap;
  const st = s.status || {};

  const setMode = async (mode) => {
    state.settings = await window.api.setSettings({ sync: { mode } });
    renderMain();
  };
  const pick = async () => {
    const f = await window.api.pickSyncFolder();
    if (!f) return;
    state.settings = await window.api.setSettings({ sync: { folder: f, mode: 'folder' } });
    renderMain();
  };
  const radio = (value, label, hint, disabled) =>
    h('label', { class: 'opt' + (disabled ? ' off' : '') },
      h('input', { type: 'radio', name: 'mode', checked: s.sync.mode === value, disabled, onchange: () => setMode(value) }),
      h('div', {}, h('div', { class: 'optt' }, label), h('div', { class: 'reason' }, hint)));

  const notifyToggle = (key, label, hint) => {
    const on = key === 'enabled' ? s.notify?.enabled : s.notify?.types?.[key];
    const box = h('input', { type: 'checkbox', checked: !!on });
    box.addEventListener('change', async () => {
      const patch = key === 'enabled' ? { enabled: box.checked } : { types: { [key]: box.checked } };
      state.settings = await window.api.setSettings({ notify: patch });
      renderMain();
    });
    return h('label', { class: 'opt' }, box, h('div', {}, h('div', { class: 'optt' }, label), h('div', { class: 'reason' }, hint)));
  };
  const auto = s.autostart || {};
  const autoBox = h('input', { type: 'checkbox', checked: !!auto.enabled, disabled: !auto.supported });
  autoBox.addEventListener('change', async () => {
    state.settings = await window.api.setSettings({ autostart: autoBox.checked });
    renderMain();
  });
  wrap.append(
    h('h2', { class: 'first' }, 'General'),
    h('label', { class: 'opt' + (auto.supported ? '' : ' off') }, autoBox,
      h('div', {}, h('div', { class: 'optt' }, 'Start Waypost when I sign in to Windows'),
        h('div', { class: 'reason' }, auto.supported ? 'Starts quietly in the system tray, ready for Ctrl+Alt+P.' : 'Available in the installed app (run npm run dist to build the installer).'))),
    h('h2', {}, 'Notifications'),
    h('div', { class: 'sub' }, 'Windows toasts while Waypost is running (including in the tray). Checked on every sync, every 10 minutes.'),
    notifyToggle('enabled', 'Notifications', 'Master switch.'),
    ...(s.notify?.enabled ? [
      notifyToggle('review', 'Review requested', 'Someone asked you to review a pull request.'),
      notifyToggle('mention', 'Mentions', 'You were @mentioned in an issue or PR.'),
      notifyToggle('assigned', 'Assigned to you', 'An issue or PR was assigned to you.'),
      notifyToggle('behind', 'Repo fell behind', 'New commits landed on the remote of a tracked repo.'),
      notifyToggle('deadline', 'Deadlines', 'Due tomorrow, due today, and overdue (once each).'),
      h('div', { class: 'actions' }, h('button', { class: 'ghost', onclick: async () => { const ok = await window.api.testNotification(); toast(ok ? 'Sent. If you saw nothing, check Windows Focus Assist / Do Not Disturb.' : 'Notifications are not supported here.'); } }, 'Send a test notification')),
    ] : []),
    h('h2', {}, 'Sync & backup'),
    h('div', { class: 'sub' }, 'Optional. Without it, your data lives only in a local file on this PC.'),
    radio('off', 'Off', 'Local file only.'),
    radio('folder', 'Folder', 'Keeps a small file in a folder you choose (OneDrive, Dropbox, a git repo). No accounts or keys.')
  );

  if (s.sync.mode === 'folder') {
    const statusText = st.error
      ? h('div', { class: 'nudge' }, st.error)
      : st.at
        ? h('div', { class: 'reason' }, `Last synced ${agoClock(st.at)}: ${st.pushed || 0} sent, ${st.applied || 0} received.${st.unmatched ? ` ${st.unmatched} item(s) from other machines have no matching project here.` : ''}`)
        : h('div', { class: 'reason' }, 'Not synced yet.');
    wrap.append(
      h('div', { class: 'field' }, h('label', {}, 'Sync folder'),
        h('div', { class: 'row2' }, h('input', { value: s.sync.folder || '', readonly: true, placeholder: 'No folder chosen' }), h('button', { class: 'ghost', onclick: pick }, 'Choose…'))),
      h('div', { class: 'actions' }, h('button', { class: 'ghost', onclick: async () => { await window.api.runFolderSync(); state.settings = await window.api.getSettings(); renderMain(); } }, 'Sync now')),
      statusText
    );
    if (!s.sync.folder) wrap.append(h('div', { class: 'nudge' }, 'Choose a folder to start syncing.'));
  }

  wrap.append(
    h('h2', {}, 'What syncs'),
    h('div', { class: 'reason' }, 'Synced: name, status, next action, deadline, tags, links, notes, stars and groups.'),
    h('div', { class: 'reason' }, 'Stays on this PC: folder paths, Claude chat history, scan results and GitHub data.'),
    h('div', { class: 'reason' }, 'Projects are matched between machines by their GitHub remote and folder name. The most recent edit to each project wins.')
  );
  return wrap;
}

function viewHealth() {
  const wrap = h('div', {}, h('h1', {}, 'Health'), h('div', { class: 'sub' }, 'Backups, stale work and disk weight.'));
  if (!state.projects.length) return wrap.appendChild(emptyState()), wrap;
  const issues = [];
  let totalJunk = 0;
  for (const p of state.projects) {
    const i = state.info[p.id];
    if (!i) continue;
    if (p.virtual || (!i.missing && isContainer(p))) continue;
    if (i.missing) { issues.push([p, 'bad', 'Folder not found. Moved or deleted?']); continue; }
    totalJunk += i.junkSize || 0;
    if (!i.git?.isRepo) issues.push([p, 'warn', 'Not under git: nothing backed up except OneDrive.']);
    else {
      if (!i.git.remote) issues.push([p, 'warn', 'Git repo has no remote: not on GitHub.']);
      if (i.git.dirtyCount) issues.push([p, 'warn', `${i.git.dirtyCount} uncommitted change${i.git.dirtyCount > 1 ? 's' : ''}.`]);
      if (i.git.ahead > 0) issues.push([p, 'warn', `${i.git.ahead} commit${i.git.ahead > 1 ? 's' : ''} not pushed.`]);
      const behind = state.sync.repos[p.id]?.behind;
      if (behind > 0) issues.push([p, 'warn', `${behind} new commit${behind > 1 ? 's' : ''} on the remote. Open the project to pull.`]);
    }
    if (p.status === 'active') {
      const idle = daysAgo(i.lastChanged);
      if (idle != null && idle > 30) issues.push([p, 'warn', `Marked active but untouched for ${idle} days.`]);
    }
    if (!i.hasReadme) issues.push([p, '', 'No README.']);
    if ((i.junkSize || 0) > 500 * 1024 * 1024) issues.push([p, 'warn', `${fmtBytes(i.junkSize)} of regenerable folders (${i.junkDirs.slice(0, 3).map((d) => d.name).join(', ')}) syncing through OneDrive.`]);
  }
  wrap.append(h('div', { class: 'sub' }, `Regenerable junk across all projects: ${fmtBytes(totalJunk)}`));
  if (!issues.length) wrap.append(h('div', { class: 'empty-state' }, 'Nothing to flag yet (scans may still be running).'));
  else {
    wrap.append(
      h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, 'Project'), h('th', {}, 'Issue'))),
        h('tbody', {}, issues.map(([p, sev, msg]) =>
          h('tr', { class: 'row', onclick: () => openDrawer(p.id) }, h('td', {}, p.name), h('td', {}, h('span', { class: `chip ${sev}` }, msg)))))
      )
    );
  }
  return wrap;
}

function renderMain() {
  const main = document.getElementById('main');
  const scroll = main.scrollTop;
  const v = { focus: viewFocus, all: viewAll, inbox: viewInbox, health: viewHealth, settings: viewSettings }[state.view]();
  main.replaceChildren(v);
  main.scrollTop = scroll;
}

// ---------- drawer ----------
function factsList(p) {
  const i = state.info[p.id];
  const dl = h('dl', { class: 'facts' });
  if (p.virtual) return dl;
  const add = (k, v) => dl.append(h('dt', {}, k), h('dd', {}, v));
  if (!i) { add('Scan', 'running…'); return dl; }
  if (i.missing) { add('Folder', 'not found'); return dl; }
  add('Type', (i.types || []).join(', '));
  add('Last changed', i.lastChanged ? `${agoText(i.lastChanged)} (${new Date(i.lastChanged).toLocaleDateString()})` : 'unknown');
  add('Size', `${fmtBytes(i.size)} + ${fmtBytes(i.junkSize)} regenerable${i.truncated ? ' (partial scan)' : ''}`);
  if (i.git?.isRepo) {
    add('Git', `${i.git.branch}${i.git.dirtyCount ? `, ${i.git.dirtyCount} uncommitted` : ', clean'}${i.git.ahead > 0 ? `, ${i.git.ahead} unpushed` : ''}`);
    if (i.git.lastCommitMsg) add('Last commit', `${i.git.lastCommitMsg} (${agoText(Date.parse(i.git.lastCommitAt))})`);
    if (i.git.remote) add('Remote', i.git.remote);
  } else add('Git', 'not a repository');
  return dl;
}

function updateFacts() {
  const slot = document.getElementById('facts');
  const p = byId(state.openId);
  if (slot && p) slot.replaceChildren(factsList(p));
}

function ghRow(it) {
  return h('div', { class: 'gh-row', onclick: () => window.api.openLink(it.url) },
    h('div', { class: 't' }, `#${it.number} ${it.title}${it.isDraft ? ' (draft)' : ''}`),
    h('div', { class: 'm' }, `${it.author || ''} · ${agoText(Date.parse(it.updatedAt))}`));
}

function ghBox(p) {
  if (p.virtual) return h('div');
  const d = state.sync.repos[p.id];
  const box = h('div');
  if (!d) return box.appendChild(h('div', { class: 'reason' }, state.sync.running ? 'Syncing…' : 'Not synced yet. Click ⟳ Sync.')), box;
  if (d.noRemote) return box.appendChild(h('div', { class: 'reason' }, 'No git remote, so nothing to sync.')), box;
  if (d.error) box.append(h('div', { class: 'nudge' }, d.error));
  if (d.behind > 0) {
    const pull = h('button', { class: 'ghost' }, `Pull ${d.behind} commit${d.behind > 1 ? 's' : ''} (fast-forward)`);
    pull.addEventListener('click', async () => {
      pull.disabled = true;
      pull.textContent = 'Pulling…';
      const r = await window.api.pull(p.id);
      toast(r.ok ? 'Pulled the latest commits.' : r.error);
      state.sync.repos[p.id] = (await window.api.syncOne(p.id)) || d;
      rescan(p.id);
      updateGh();
    });
    box.append(h('h3', {}, `${d.behind} new commit${d.behind > 1 ? 's' : ''} on the remote`),
      ...d.incoming.map((c) => h('div', { class: 'gh-row' }, h('div', { class: 't' }, c.subject), h('div', { class: 'm' }, `${c.author} · ${agoText(Date.parse(c.at))}`))),
      h('div', { class: 'actions' }, pull));
  }
  if (d.prs.length) box.append(h('h3', {}, `Open pull requests (${d.prs.length})`), ...d.prs.map(ghRow));
  if (d.issues.length) box.append(h('h3', {}, `Open issues (${d.issues.length})`), ...d.issues.map(ghRow));
  if (!d.behind && !d.prs.length && !d.issues.length && !d.error)
    box.append(h('div', { class: 'reason' }, `Up to date with ${d.repo || 'remote'}. No open PRs or issues.`));
  return box;
}

function updateGh() {
  const slot = document.getElementById('gh');
  const p = byId(state.openId);
  if (slot && p) slot.replaceChildren(ghBox(p));
}

function closeDrawer() {
  state.openId = null;
  document.getElementById('drawer').classList.add('hidden');
  renderMain();
}

function save(p, patch) {
  Object.assign(p, patch);
  if ('nextAction' in patch) p.nextActionUpdatedAt = Date.now();
  window.api.update(p.id, patch);
}

function chatBubble(m) {
  return h('div', { class: `msg ${m.role}` }, m.text);
}

function openDrawer(id) {
  const p = byId(id);
  if (!p) return;
  state.openId = id;
  const d = document.getElementById('drawer');
  d.classList.remove('hidden');

  const next = h('input', { value: p.nextAction, placeholder: 'e.g. Fix the upvote bug on the feed' });
  next.addEventListener('change', () => { save(p, { nextAction: next.value.trim() }); scheduleRender(); });
  const suggestBtn = h('button', { class: 'ghost', title: 'Ask Claude to look at the project and suggest one' }, '✨ Suggest');
  suggestBtn.addEventListener('click', async () => {
    suggestBtn.disabled = true;
    suggestBtn.textContent = 'Thinking…';
    const r = await window.api.suggest(p.id);
    suggestBtn.disabled = false;
    suggestBtn.textContent = '✨ Suggest';
    if (r.ok && r.text) { next.value = r.text; next.focus(); toast('Suggestion filled in. Edit it, then click away to save.'); }
    else toast(r.error || 'No suggestion');
  });

  const status = h('select', {}, STATUSES.map((s) => h('option', { value: s }, s)));
  status.value = p.status;
  status.addEventListener('change', () => { save(p, { status: status.value }); scheduleRender(); });
  const deadline = h('input', { type: 'date', value: p.deadline || '' });
  deadline.addEventListener('change', () => { save(p, { deadline: deadline.value }); scheduleRender(); });
  const tags = h('input', { value: p.tags.join(', '), placeholder: 'hackathon, XR, research' });
  tags.addEventListener('change', () => {
    save(p, { tags: tags.value.split(',').map((t) => t.trim().replace(/^#/, '')).filter(Boolean) });
    scheduleRender();
  });
  const notes = h('textarea', { rows: 4, placeholder: 'Anything worth remembering…' }, p.notes);
  notes.addEventListener('change', () => save(p, { notes: notes.value }));

  // links
  const linksBox = h('div');
  const drawLinks = () => {
    linksBox.replaceChildren(
      ...p.links.map((l, idx) =>
        h('div', { class: 'link-row' },
          h('a', { onclick: () => window.api.openLink(l.url) }, l.label || l.url),
          h('button', { class: 'ghost', onclick: () => { p.links.splice(idx, 1); save(p, { links: p.links }); drawLinks(); } }, '✕'))),
      (() => {
        const label = h('input', { placeholder: 'Label (Demo, Repo, Figma)' });
        const url = h('input', { placeholder: 'https://…' });
        const add = h('button', { class: 'ghost' }, 'Add');
        add.addEventListener('click', () => {
          if (!/^https?:\/\//i.test(url.value.trim())) return toast('Link must start with http:// or https://');
          p.links.push({ label: label.value.trim(), url: url.value.trim() });
          save(p, { links: p.links });
          drawLinks();
        });
        return h('div', { class: 'link-row' }, label, url, add);
      })()
    );
  };
  drawLinks();

  // grouping
  const groupName = h('input', { value: p.name });
  groupName.addEventListener('change', () => { if (groupName.value.trim()) { save(p, { name: groupName.value.trim() }); scheduleRender(); } });
  const blocked = new Set([p.id, ...descendants(p).map((c) => c.id)]);
  const parentSel = h('select', {},
    h('option', { value: 'auto' }, 'Automatic (by folder)'),
    h('option', { value: 'none' }, 'Nothing: top level'),
    state.projects.filter((q) => !blocked.has(q.id)).sort(byName).map((q) => h('option', { value: q.id }, q.name)));
  parentSel.value = p.parentId || 'auto';
  parentSel.addEventListener('change', () => {
    save(p, { parentId: parentSel.value === 'auto' ? null : parentSel.value });
    scheduleRender();
  });
  const kidsNow = childrenOf(p);
  const subsBox = kidsNow.length
    ? h('div', { class: 'field' }, h('label', {}, `Sub-projects (${kidsNow.length})`),
        kidsNow.map((k) => h('div', { class: 'sub-row', onclick: () => openDrawer(k.id) },
          h('div', { class: 'name' }, k.name),
          h('div', { class: 'chips' },
            state.info[k.id]?.lastChanged ? h('span', { class: 'chip' }, `changed ${agoText(state.info[k.id].lastChanged)}`) : null,
            ...gitChips(state.info[k.id], false)))))
    : null;

  // AI chat
  const msgs = h('div', { class: 'msgs' }, (p.chat || []).map(chatBubble));
  const input = h('input', { placeholder: 'Ask Claude about this project…' });
  const send = h('button', { class: 'primary' }, 'Send');
  async function ask(text) {
    text = text.trim();
    if (!text || state.busy.has(p.id)) return;
    state.busy.add(p.id);
    input.value = '';
    send.disabled = true;
    msgs.append(chatBubble({ role: 'user', text }));
    const thinking = h('div', { class: 'msg ai thinking' }, 'Claude is reading the project…');
    msgs.append(thinking);
    msgs.scrollTop = msgs.scrollHeight;
    const r = await window.api.ask(p.id, text);
    thinking.remove();
    if (r.ok) {
      p.chat = [...(p.chat || []), { role: 'user', text }, { role: 'ai', text: r.text }];
      if (r.sessionId) p.sessionId = r.sessionId;
      msgs.append(chatBubble({ role: 'ai', text: r.text }));
    } else {
      msgs.append(chatBubble({ role: 'err', text: r.error }));
    }
    state.busy.delete(p.id);
    send.disabled = false;
    msgs.scrollTop = msgs.scrollHeight;
  }
  send.addEventListener('click', () => ask(input.value));
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') ask(input.value); });
  const quick = ['Where did I leave off?', 'What’s unfinished or broken?', 'Summarize this project'].map((q) =>
    h('button', { class: 'ghost', onclick: () => ask(q) }, q));
  const clear = h('button', { class: 'ghost', onclick: async () => { await window.api.resetChat(p.id); p.chat = []; p.sessionId = null; msgs.replaceChildren(); } }, 'New chat');

  const nudge = p.lastOpenedAt && p.lastOpenedAt > (p.nextActionUpdatedAt || 0)
    ? h('div', { class: 'nudge' }, 'You’ve opened this since you last saved a next action. Update it before you leave.') : null;

  d.replaceChildren(...[
    h('div', { class: 'drawer-head' },
      h('div', { class: 'drawer-title' }, starButton(p), h('h1', {}, p.name)),
      h('button', { class: 'ghost', onclick: closeDrawer }, '✕')),
    h('div', { class: 'path' }, p.virtual ? 'Group (no folder). Holds the projects you put under it.' : p.path),
    p.virtual ? h('div', { class: 'field' }, h('label', {}, 'Group name'), groupName) : null,
    p.virtual ? null : h('div', { class: 'actions' },
      h('button', { class: 'ghost', onclick: () => window.api.open(p.id, 'vscode').then(afterOpen) }, 'VS Code'),
      h('button', { class: 'ghost', onclick: () => window.api.open(p.id, 'explorer').then(afterOpen) }, 'Explorer'),
      h('button', { class: 'ghost', onclick: () => window.api.open(p.id, 'terminal').then(afterOpen) }, 'Terminal'),
      h('button', { class: 'ghost', onclick: () => rescan(p.id).then(() => toast('Rescanned')) }, 'Rescan')),
    h('div', { class: 'field' }, h('label', {}, 'Next action'), h('div', { class: 'row2' }, next, suggestBtn), nudge),
    h('div', { class: 'row2' },
      h('div', { class: 'field' }, h('label', {}, 'Status'), status),
      h('div', { class: 'field' }, h('label', {}, 'Deadline'), deadline)),
    h('div', { class: 'field' }, h('label', {}, 'Tags'), tags),
    h('div', { class: 'field' }, h('label', {}, 'Part of'), parentSel),
    h('div', { id: 'facts' }, factsList(p)),
    subsBox,
    p.virtual ? null : h('div', { class: 'field' }, h('label', {}, 'GitHub'), h('div', { id: 'gh', class: 'gh' }, ghBox(p))),
    h('div', { class: 'field' }, h('label', {}, 'Links'), linksBox),
    h('div', { class: 'field' }, h('label', {}, 'Notes'), notes),
    p.virtual ? null : h('h2', {}, 'Ask Claude (uses your Claude Code login, read-only)'),
    p.virtual ? null : h('div', { class: 'chat' }, msgs, h('div', { class: 'quick' }, quick, clear), h('div', { class: 'chatin' }, input, send)),
    h('div', { class: 'actions' },
      h('button', {
        class: 'ghost danger',
        onclick: async () => {
          if (!confirm(p.virtual ? `Delete group "${p.name}"? The projects inside it are kept.` : `Stop tracking "${p.name}"? Your files are not touched.`)) return;
          await window.api.remove(p.id);
          state.projects = state.projects.filter((x) => x.id !== p.id);
          closeDrawer();
        },
      }, p.virtual ? 'Delete group' : 'Stop tracking'))
  ].filter(Boolean));
  msgs.scrollTop = msgs.scrollHeight;
}

async function afterOpen(r) {
  if (r && !r.ok) toast(r.error);
  state.projects = await window.api.list();
  renderMain();
}

// ---------- add ----------
async function addProjects() {
  const results = await window.api.pickAndAdd();
  if (!results.length) return;
  state.projects = await window.api.list();
  const dupes = results.filter((r) => r.duplicate).length;
  toast(`Added ${results.length - dupes}${dupes ? `, ${dupes} already tracked` : ''}`);
  state.view = state.view === 'health' ? 'health' : 'all';
  syncNav();
  renderMain();
  scanAll();
  runSync();
}

function syncNav() {
  document.querySelectorAll('.nav').forEach((b) => b.classList.toggle('active', b.dataset.view === state.view));
}

// ---------- sync ----------
function updateSyncUI() {
  const btn = document.getElementById('syncBtn');
  const st = document.getElementById('syncStatus');
  btn.disabled = state.sync.running;
  btn.textContent = state.sync.running ? '⟳ Syncing…' : '⟳ Sync';
  st.textContent = state.sync.running ? 'Fetching and checking GitHub…' : state.sync.at ? `Synced ${agoClock(state.sync.at)}` : 'Not synced yet';
  const n = inboxCount();
  const badge = document.getElementById('inboxBadge');
  badge.textContent = n;
  badge.classList.toggle('hidden', !n);
}
const agoClock = (ms) => {
  const m = Math.floor((Date.now() - ms) / 60000);
  return m < 1 ? 'just now' : m < 60 ? `${m}m ago` : `${Math.floor(m / 60)}h ago`;
};
function runSync() {
  if (state.sync.running || !state.projects.length) return;
  state.sync.running = true;
  updateSyncUI();
  window.api.sync();
}
window.api.on('sync:repo', ({ id, data }) => { state.sync.repos[id] = data; scheduleRender(); });
window.api.on('sync:inbox', (inbox) => { state.sync.inbox = inbox; updateSyncUI(); scheduleRender(); });
window.api.on('nav', (t) => {
  if (t?.view) { state.view = t.view; syncNav(); renderMain(); }
  if (t?.project && byId(t.project)) openDrawer(t.project);
});
window.api.on('data:changed', async () => { state.projects = await window.api.list(); renderMain(); scanAll(); });
window.api.on('foldersync:status', async () => { state.settings = await window.api.getSettings(); if (state.view === 'settings') renderMain(); });
window.api.on('sync:done', ({ at }) => { state.sync.running = false; state.sync.at = at; updateSyncUI(); scheduleRender(); });
document.getElementById('syncBtn').addEventListener('click', runSync);
setInterval(updateSyncUI, 30000);
setInterval(runSync, 10 * 60 * 1000);

// ---------- boot ----------
document.querySelectorAll('.nav').forEach((b) =>
  b.addEventListener('click', () => {
    state.view = b.dataset.view;
    syncNav();
    renderMain();
  }));
document.getElementById('addBtn').addEventListener('click', addProjects);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && state.openId) closeDrawer(); });

(async function init() {
  state.projects = await window.api.list();
  state.settings = await window.api.getSettings();
  renderMain();
  updateSyncUI();
  scanAll();
  runSync();
})();
