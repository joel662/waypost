// Fetches remotes (never modifies the working tree) and pulls GitHub activity via the gh CLI.
const { execFile } = require('child_process');

const ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
const REPO_RE = /^[\w.-]+\/[\w.-]+$/;

function run(cmd, args, { cwd, timeout = 60000 } = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, timeout, env: ENV, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: (stdout || '').trim(), err: (stderr || (err && err.message) || '').trim() });
    });
  });
}

async function gh(args, timeout = 40000) {
  const r = await run('gh', args, { timeout });
  if (!r.ok) throw new Error(r.err.split('\n')[0] || 'gh failed');
  return r.out ? JSON.parse(r.out) : [];
}

// "https://github.com/o/n.git" | "git@github.com:o/n.git" -> "o/n"
function parseRepo(url) {
  if (!url) return null;
  const m = url.match(/github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i);
  return m && REPO_RE.test(`${m[1]}/${m[2]}`) ? `${m[1]}/${m[2]}` : null;
}

async function pool(items, size, fn) {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: Math.min(size, queue.length) }, async () => {
      while (queue.length) await fn(queue.shift());
    })
  );
}

const norm = (it) => ({
  kind: it.kind,
  number: it.number,
  title: it.title,
  url: it.url,
  repo: it.repository?.nameWithOwner || it.repo,
  author: it.author?.login || null,
  updatedAt: it.updatedAt,
  isDraft: !!it.isDraft,
  reviewDecision: it.reviewDecision || null,
});

// One tracked project: fetch, then upstream commits + open PRs + open issues.
async function syncRepo(project) {
  const out = { fetchedAt: Date.now(), behind: 0, incoming: [], prs: [], issues: [], error: null, repo: null, noRemote: false };
  const rem = await run('git', ['-C', project.path, 'remote', 'get-url', 'origin']);
  if (!rem.ok) { out.noRemote = true; return out; }
  out.repo = parseRepo(rem.out);

  const f = await run('git', ['-C', project.path, 'fetch', '--quiet'], { timeout: 90000 });
  if (!f.ok) out.error = 'fetch failed: ' + (f.err.split('\n')[0] || 'unknown');

  const behind = await run('git', ['-C', project.path, 'rev-list', '--count', 'HEAD..@{u}']);
  if (behind.ok) out.behind = parseInt(behind.out, 10) || 0;
  if (out.behind > 0) {
    const log = await run('git', ['-C', project.path, 'log', 'HEAD..@{u}', '-n', '8', '--format=%h|%an|%cI|%s']);
    if (log.ok)
      out.incoming = log.out.split('\n').filter(Boolean).map((l) => {
        const [sha, author, at, ...rest] = l.split('|');
        return { sha, author, at, subject: rest.join('|') };
      });
  }

  if (out.repo) {
    const [prs, issues] = await Promise.allSettled([
      gh(['pr', 'list', '--repo', out.repo, '--state', 'open', '--limit', '30', '--json', 'number,title,url,author,isDraft,updatedAt,reviewDecision']),
      gh(['issue', 'list', '--repo', out.repo, '--state', 'open', '--limit', '30', '--json', 'number,title,url,author,updatedAt']),
    ]);
    if (prs.status === 'fulfilled') out.prs = prs.value.map((x) => norm({ ...x, kind: 'pr', repo: out.repo }));
    else out.error = out.error || 'GitHub: ' + prs.reason.message;
    if (issues.status === 'fulfilled') out.issues = issues.value.map((x) => norm({ ...x, kind: 'issue', repo: out.repo }));
  }
  return out;
}

// Account-wide: things waiting on you, wherever they live.
async function syncInbox() {
  const PR = 'number,title,url,repository,author,updatedAt,isDraft';
  const IS = 'number,title,url,repository,author,updatedAt';
  const s = (kind, flag, fields) => gh(['search', kind, flag, '--state=open', '--limit', '40', '--json', fields]);
  const [me, review, mentionPrs, mentionIssues, assignedIssues, assignedPrs, mine] = await Promise.allSettled([
    run('gh', ['api', 'user', '--jq', '.login']).then((r) => (r.ok ? r.out : null)),
    s('prs', '--review-requested=@me', PR),
    s('prs', '--mentions=@me', PR),
    s('issues', '--mentions=@me', IS),
    s('issues', '--assignee=@me', IS),
    s('prs', '--assignee=@me', PR),
    s('prs', '--author=@me', PR),
  ]);
  const val = (r) => (r.status === 'fulfilled' ? r.value : []);
  const login = me.status === 'fulfilled' ? me.value : null;
  const errors = [review, mentionPrs, mentionIssues, assignedIssues, assignedPrs, mine].filter((r) => r.status === 'rejected').map((r) => r.reason.message);

  const seen = new Set();
  const take = (items, kind, filter = () => true) =>
    items
      .map((x) => norm({ ...x, kind }))
      .filter((x) => filter(x) && !seen.has(x.url) && seen.add(x.url))
      .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));

  const reviewRequested = take(val(review), 'pr');
  const mentions = [
    ...take(val(mentionPrs), 'pr', (x) => x.author !== login),
    ...take(val(mentionIssues), 'issue', (x) => x.author !== login),
  ].sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  const assigned = [...take(val(assignedIssues), 'issue'), ...take(val(assignedPrs), 'pr')];
  const myPrs = take(val(mine), 'pr');
  return { login, reviewRequested, mentions, assigned, myPrs, errors };
}

// Fast-forward only, and only on a clean tree. Never rewrites local work.
async function pull(projectPath) {
  const st = await run('git', ['-C', projectPath, 'status', '--porcelain']);
  if (!st.ok) return { ok: false, error: 'Could not read git status.' };
  if (st.out) return { ok: false, error: 'You have uncommitted changes. Commit or stash them first.' };
  const r = await run('git', ['-C', projectPath, 'pull', '--ff-only'], { timeout: 120000 });
  return r.ok ? { ok: true } : { ok: false, error: r.err.split('\n')[0] || 'Pull failed (not a fast-forward?)' };
}

module.exports = { syncRepo, syncInbox, pull, pool, parseRepo, run };
