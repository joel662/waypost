// Records a walkthrough of the real app against a made-up workspace (no personal data).
//   node scripts/record-demo.js     -> demo-out/raw.webm
// Convert with ffmpeg afterwards (see README of the demo in the project notes).
const { _electron: electron } = require('playwright-core');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const PROJECT = path.join(__dirname, '..');
const ELECTRON = require('electron');
// A short neutral path (drive root) so no username shows up in the project panel.
const ROOT = path.join(path.parse(os.tmpdir()).root, 'waypost-demo');
const OUT = path.join(PROJECT, 'demo-out');

const git = (cwd, ...a) =>
  execFileSync('git', a, { cwd, stdio: 'pipe', env: { ...process.env, GIT_AUTHOR_NAME: 'Dev', GIT_AUTHOR_EMAIL: 'dev@example.com', GIT_COMMITTER_NAME: 'Dev', GIT_COMMITTER_EMAIL: 'dev@example.com' } }).toString();

function commit(dir, file, text, msg) {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', msg);
}
function repo(dir, commits) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  commits.forEach(([f, t, m]) => commit(dir, f, t, m));
}

function fixtures() {
  fs.rmSync(ROOT, { recursive: true, force: true });
  const ws = path.join(ROOT, 'acme-workspace');
  repo(path.join(ws, 'api-server'), [['README.md', '# api-server', 'Initial commit'], ['src/auth.js', '// auth', 'Add token auth'], ['src/users.js', '// users', 'Add users endpoint']]);
  repo(path.join(ws, 'web-app'), [['README.md', '# web-app', 'Initial commit'], ['src/App.jsx', '// app', 'Add dashboard']]);
  repo(path.join(ws, 'services', 'billing'), [['README.md', '# billing', 'Initial commit'], ['index.js', '// billing', 'Add invoices']]);
  repo(path.join(ws, 'services', 'notifications'), [['README.md', '# notifications', 'Initial commit']]);
  // api-server has work in progress
  ['src/refresh.js', 'src/session.js', 'notes.md'].forEach((f) => fs.writeFileSync(path.join(ws, 'api-server', f), 'wip'));
  // mobile-app tracks a remote that has moved ahead
  const seed = path.join(ROOT, 'seed');
  repo(seed, [['README.md', '# mobile-app', 'Initial commit'], ['App.tsx', '// app', 'Add login screen']]);
  const bare = path.join(ROOT, 'mobile-app.git');
  git(ROOT, 'clone', '-q', '--bare', 'seed', bare);
  git(ws, 'clone', '-q', bare, 'mobile-app');
  git(seed, 'remote', 'add', 'origin', bare);
  commit(seed, 'App.tsx', '// app v2', 'Fix crash on cold start');
  git(seed, 'push', '-q', 'origin', 'main');
  return ws;
}

const CURSOR = `(() => {
  const c = document.createElement('div');
  c.style.cssText = 'position:fixed;left:0;top:0;width:22px;height:22px;z-index:99999;pointer-events:none;transition:none';
  c.innerHTML = '<svg width="22" height="22" viewBox="0 0 22 22"><path d="M3 2l14 8.5-6 1.6-2.4 5.9z" fill="#fff" stroke="#111" stroke-width="1.3" stroke-linejoin="round"/></svg>';
  document.body.appendChild(c);
  const ring = document.createElement('div');
  ring.style.cssText = 'position:fixed;width:34px;height:34px;margin:-17px 0 0 -17px;border:2px solid #7c5cff;border-radius:50%;z-index:99998;pointer-events:none;opacity:0;transform:scale(.4);transition:transform .35s ease-out,opacity .35s ease-out';
  document.body.appendChild(ring);
  document.addEventListener('mousemove', (e) => { c.style.transform = 'translate(' + e.clientX + 'px,' + e.clientY + 'px)'; });
  document.addEventListener('mousedown', (e) => {
    ring.style.transition = 'none'; ring.style.left = e.clientX + 'px'; ring.style.top = e.clientY + 'px'; ring.style.opacity = '.9'; ring.style.transform = 'scale(.4)';
    requestAnimationFrame(() => requestAnimationFrame(() => { ring.style.transition = 'transform .35s ease-out,opacity .35s ease-out'; ring.style.opacity = '0'; ring.style.transform = 'scale(1.2)'; }));
  }, true);
})()`;

(async () => {
  const ws = fixtures();
  fs.mkdirSync(OUT, { recursive: true });
  for (const f of fs.readdirSync(OUT)) fs.rmSync(path.join(OUT, f), { recursive: true, force: true });
  // Hide the gh CLI from the app so the demo never shows a real GitHub inbox.
  const PATH = process.env.PATH.split(path.delimiter).filter((p) => !/GitHub CLI/i.test(p)).join(path.delimiter);
  const app = await electron.launch({
    executablePath: ELECTRON, args: ['.'], cwd: PROJECT,
    env: { ...process.env, PATH, WAYPOST_USER_DATA: path.join(ROOT, 'userdata') },
    recordVideo: { dir: OUT, size: { width: 1280, height: 800 } },
  });
  const page = await app.firstWindow();
  page.on('dialog', (d) => d.accept().catch(() => {}));
  await page.waitForSelector('.brand');
  await app.evaluate(({ dialog }, p) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [p] }); dialog.showMessageBox = async () => ({ response: 0 }); }, ws);
  await page.evaluate(CURSOR);
  const wait = (ms) => page.waitForTimeout(ms);
  const card = (n) => page.locator('.card').filter({ has: page.locator('.name', { hasText: new RegExp(n + '$') }) }).first();
  async function go(loc, { click = true } = {}) {
    await loc.scrollIntoViewIfNeeded();
    const b = await loc.boundingBox();
    const x = b.x + Math.min(b.width / 2, 90), y = b.y + b.height / 2;
    await page.mouse.move(x, y, { steps: 28 });
    await wait(220);
    if (click) await page.mouse.click(x, y);
  }

  await page.mouse.move(640, 400);
  await wait(1800);                                              // empty state

  await go(page.locator('#addBtn'));                             // add the workspace folder
  await page.waitForFunction(() => document.querySelectorAll('.card').length >= 6, null, { timeout: 20000 });
  await page.waitForFunction(() => ![...document.querySelectorAll('.chip')].some((c) => c.textContent === 'scanning…'), null, { timeout: 30000 });
  await wait(2600);                                              // nested repos + git chips

  await go(page.locator('#syncBtn'));                            // fetch: mobile-app falls behind
  await page.waitForFunction(() => document.body.textContent.includes('1 behind'), null, { timeout: 60000 });
  await wait(2200);

  await go(card('mobile-app'));                                  // open it, pull the new commit
  await page.waitForSelector('#gh button:has-text("Pull")');
  await wait(1800);
  await go(page.locator('#gh button:has-text("Pull")'));
  await page.waitForFunction(() => /Pulled/.test(document.getElementById('toast').textContent), null, { timeout: 20000 });
  await wait(1800);
  await go(page.locator('#drawer .drawer-head > button'));         // close
  await wait(500);

  await go(card('api-server'));                                  // write a next action
  await page.waitForSelector('#drawer:not(.hidden)');
  const next = page.locator('#drawer .field:has(label:text-is("Next action")) input');
  await go(next);
  await page.keyboard.type('Fix token refresh on the login flow', { delay: 55 });
  await page.keyboard.press('Tab');
  const due = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
  await page.locator('#drawer .field:has(label:text-is("Deadline")) input').fill(due);
  await wait(1600);
  await go(page.locator('#drawer .drawer-head > button'));
  await wait(600);

  await go(card('acme-workspace').locator('.star'));            // star the workspace
  await wait(500);
  await go(page.locator('button.nav[data-view="focus"]'));       // Focus shows it with its sub-rows
  await wait(3200);

  await go(page.locator('button.nav[data-view="health"]'));
  await wait(2600);
  await go(page.locator('button.nav[data-view="focus"]'));
  await wait(1500);

  const video = page.video();
  await app.close();
  const p = await video.path();
  fs.renameSync(p, path.join(OUT, 'raw.webm'));
  console.log('recorded', path.join(OUT, 'raw.webm'));
})().catch((e) => { console.error('RECORDING FAILED', e); process.exit(1); });
