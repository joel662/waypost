// Reads facts about a project folder: last real change, type, size, git state.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const JUNK = new Set([
  'library', 'node_modules', 'logs', 'temp', 'obj', 'build', 'builds', '.git',
  'dist', 'dist-electron', '__pycache__', '.next', '.gradle', 'usersettings',
  '.vs', '.idea', 'venv', '.venv', 'build_web', 'out',
]);
const isJunk = (name) =>
  JUNK.has(name.toLowerCase()) || /burstdebuginformation/i.test(name);

const MAX_ENTRIES = 120000;
const TIME_BUDGET_MS = 10000;

async function walk(root) {
  const start = Date.now();
  let count = 0;
  let truncated = false;
  let lastChanged = 0;
  let size = 0;
  let junkSize = 0;
  const junkDirs = new Map(); // name -> bytes

  async function visit(dir, inJunk, junkName) {
    if (truncated) return;
    let entries;
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const subdirs = [];
    await Promise.all(
      entries.map(async (e) => {
        if (truncated) return;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          subdirs.push(e);
          return;
        }
        if (!e.isFile()) return;
        if (++count > MAX_ENTRIES || Date.now() - start > TIME_BUDGET_MS) {
          truncated = true;
          return;
        }
        try {
          const st = await fs.promises.stat(full);
          if (inJunk) {
            junkSize += st.size;
            junkDirs.set(junkName, (junkDirs.get(junkName) || 0) + st.size);
          } else {
            size += st.size;
            if (st.mtimeMs > lastChanged) lastChanged = st.mtimeMs;
          }
        } catch {}
      })
    );
    for (const d of subdirs) {
      const full = path.join(dir, d.name);
      if (inJunk) await visit(full, true, junkName);
      else if (isJunk(d.name)) {
        if (d.name === '.git') continue;
        await visit(full, true, d.name);
      } else await visit(full, false);
    }
  }

  await visit(root, false);
  return {
    lastChanged: lastChanged || null,
    size,
    junkSize,
    junkDirs: [...junkDirs.entries()]
      .map(([name, bytes]) => ({ name, bytes }))
      .sort((a, b) => b.bytes - a.bytes),
    truncated,
  };
}

function exists(p) {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
}

function detectAt(dir) {
  const types = [];
  if (exists(path.join(dir, 'ProjectSettings', 'ProjectVersion.txt'))) types.push('Unity');
  const pkgPath = path.join(dir, 'package.json');
  if (exists(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      const deps = { ...pkg.dependencies, ...pkg.devDependencies };
      if (deps.next) types.push('Next.js');
      else if (deps.electron) types.push('Electron');
      else if (deps.react) types.push('React');
      else types.push('Node');
    } catch {
      types.push('Node');
    }
  }
  let files = [];
  try {
    files = fs.readdirSync(dir);
  } catch {}
  if (files.includes('requirements.txt') || files.some((f) => f.endsWith('.py'))) types.push('Python');
  if (files.some((f) => f.endsWith('.tex'))) types.push('LaTeX');
  if (files.some((f) => f.endsWith('.sln') || f.endsWith('.slnx')) && !types.includes('Unity')) types.push('.NET');
  if (files.includes('index.html') && !types.length) types.push('Web');
  if (files.some((f) => /\.(docx|pdf)$/i.test(f)) && !types.length) types.push('Documents');
  return types;
}

function detectTypes(root) {
  let types = detectAt(root);
  if (!types.length) {
    try {
      for (const e of fs.readdirSync(root, { withFileTypes: true })) {
        if (e.isDirectory() && !isJunk(e.name) && !e.name.startsWith('.')) {
          for (const t of detectAt(path.join(root, e.name))) if (!types.includes(t)) types.push(t);
        }
      }
    } catch {}
  }
  return types.length ? types : ['Files'];
}

function git(cwd, args) {
  return new Promise((resolve) => {
    execFile('git', ['-C', cwd, ...args], { timeout: 15000, windowsHide: true }, (err, stdout) => {
      resolve(err ? null : stdout.trim());
    });
  });
}

async function gitInfo(root) {
  if (!exists(path.join(root, '.git'))) return { isRepo: false };
  const [branch, status, remote, ahead] = await Promise.all([
    git(root, ['rev-parse', '--abbrev-ref', 'HEAD']),
    git(root, ['status', '--porcelain']),
    git(root, ['remote', 'get-url', 'origin']),
    git(root, ['rev-list', '--count', '@{u}..HEAD']),
  ]);
  const lastCommit = await git(root, ['log', '-1', '--format=%cI|%s']);
  let lastCommitAt = null;
  let lastCommitMsg = null;
  if (lastCommit) {
    const i = lastCommit.indexOf('|');
    lastCommitAt = lastCommit.slice(0, i);
    lastCommitMsg = lastCommit.slice(i + 1);
  }
  return {
    isRepo: true,
    branch,
    dirtyCount: status ? status.split('\n').filter(Boolean).length : 0,
    remote: remote || null,
    ahead: ahead === null ? null : parseInt(ahead, 10) || 0, // null = no upstream
    lastCommitAt,
    lastCommitMsg,
  };
}

async function scan(root) {
  if (!exists(root)) return { missing: true };
  const [w, g] = await Promise.all([walk(root), gitInfo(root)]);
  return {
    missing: false,
    types: detectTypes(root),
    hasReadme: ['README.md', 'readme.md', 'README.txt', 'README'].some((f) => exists(path.join(root, f))),
    git: g,
    scannedAt: Date.now(),
    ...w,
  };
}

// Find every git repo under root (including root itself), up to maxDepth levels down.
// Skips regenerable folders and does not descend into Unity projects' internals.
function discoverRepos(root, maxDepth = 4, cap = 300) {
  const found = [];
  function visit(dir, depth) {
    if (found.length >= cap) return;
    if (exists(path.join(dir, '.git'))) found.push(dir);
    if (depth >= maxDepth) return;
    if (exists(path.join(dir, 'ProjectSettings', 'ProjectVersion.txt'))) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.') || isJunk(e.name)) continue;
      visit(path.join(dir, e.name), depth + 1);
    }
  }
  visit(root, 0);
  return found;
}

module.exports = { scan, discoverRepos };
