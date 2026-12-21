// Desktop notifications. New GitHub items, repos that fell behind, and deadlines.
// Dedupes via a persisted "seen" list and stays silent on the very first sync so you
// don't get a wall of toasts for things that were already waiting.
const MAX_INLINE = 2; // more than this many at once collapses into a single summary toast

let deps = null;
const live = new Set(); // keep references so toasts aren't garbage-collected before they're clicked
const behindSeen = new Map(); // project id -> last behind count we knew about (this run)

function init(d) {
  deps = d;
}

function defaultShow(title, body, onClick) {
  const { Notification } = require('electron');
  if (!Notification.isSupported()) return false;
  const n = new Notification({ title, body });
  live.add(n);
  n.on('click', () => onClick && onClick());
  n.on('close', () => live.delete(n));
  n.show();
  return true;
}
const show = (...a) => (deps.show || defaultShow)(...a);

const cfg = () => deps.settings.get().notify;
const enabled = (type) => cfg().enabled && cfg().types[type];
const clip = (s, n = 110) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
const itemText = (it) => clip(`${it.repo} #${it.number}: ${it.title}`);

function onInbox(inbox) {
  if (!inbox || inbox.error) return;
  const st = deps.settings;
  const seen = new Set(st.getSeen());
  const first = !st.isBaselined();
  const groups = [
    ['review', 'Review requested', inbox.reviewRequested || []],
    ['mention', 'You were mentioned', inbox.mentions || []],
    ['assigned', 'Assigned to you', inbox.assigned || []],
  ];
  const toasts = [];
  const allUrls = [];
  for (const [type, title, items] of groups) {
    const fresh = items.filter((it) => !seen.has(it.url));
    items.forEach((it) => allUrls.push(it.url));
    if (first || !fresh.length || !enabled(type)) continue;
    if (fresh.length <= MAX_INLINE) fresh.forEach((it) => toasts.push([title, itemText(it), () => deps.openUrl(it.url)]));
    else toasts.push([`${fresh.length} new: ${title.toLowerCase()}`, itemText(fresh[0]) + ' and more', () => deps.goto({ view: 'inbox' })]);
  }
  st.addSeen(allUrls); // also covers types that are switched off, so enabling later won't flood
  if (first) st.setBaselined();
  toasts.forEach((t) => show(...t));
}

function onRepo(project, data) {
  if (!data || data.noRemote) return;
  const prev = behindSeen.get(project.id);
  behindSeen.set(project.id, data.behind || 0);
  if (prev === undefined) return; // first look this run: record silently
  if ((data.behind || 0) > prev && enabled('behind')) {
    const n = data.behind;
    show(`${project.name}: ${n} new commit${n > 1 ? 's' : ''} on the remote`, clip(data.incoming?.[0]?.subject || 'Open Waypost to pull.'), () => deps.goto({ project: project.id }));
  }
}

function checkDeadlines(projects, now = new Date()) {
  if (!enabled('deadline')) return;
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const st = deps.settings;
  const seen = st.getDeadlineSeen();
  const due = [];
  for (const p of projects) {
    if (!p.deadline || p.status === 'shipped' || p.status === 'abandoned') continue;
    const [y, m, d] = p.deadline.split('-').map(Number);
    const days = Math.round((new Date(y, m - 1, d) - today) / 86400000);
    const stage = days === 0 ? 'today' : days === 1 ? 'tomorrow' : days < 0 ? 'overdue' : null;
    if (!stage) continue;
    const key = `${p.id}|${p.deadline}|${stage}`;
    if (seen[key]) continue;
    st.markDeadlineSeen(key);
    due.push({ p, stage, days });
  }
  const label = ({ p, stage, days }) =>
    `${p.name} is ${stage === 'overdue' ? `${-days} day${-days > 1 ? 's' : ''} overdue` : `due ${stage}`}`;
  if (due.length <= MAX_INLINE + 1) due.forEach((x) => show('Deadline', label(x), () => deps.goto({ project: x.p.id })));
  else show(`${due.length} deadlines need attention`, clip(due.map(label).join('; ')), () => deps.goto({ view: 'all' }));
}

function test() {
  return show('Waypost notifications are on', 'You will see review requests, mentions, behind repos and deadlines here.', () => deps.goto({ view: 'inbox' }));
}

module.exports = { init, onInbox, onRepo, checkDeadlines, test };
