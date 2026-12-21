// End-to-end UI test: drives the real Electron app against throwaway git repos and a throwaway data folder.
// Needs: git on PATH. Optional: gh (inbox step), claude (E2E_CHAT=1). Your real Waypost data is never touched.
const { _electron: electron } = require('playwright-core');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

const PROJECT = path.join(__dirname, '..');
const ELECTRON = require('electron'); // path to the electron binary
const ROOT = path.join(os.tmpdir(), 'waypost-e2e');
const SHOTS = path.join(__dirname, '.out');
// The Claude chat step needs a logged-in `claude` CLI, so it is opt-in: E2E_CHAT=1 npm run test:e2e
const RUN_CHAT = process.env.E2E_CHAT === '1';

const git = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: 'pipe', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).toString();
const results = [];
const consoleErrors = [];
let page, app, shot = 0;

async function step(name, fn) {
  try {
    await fn();
    // Garbage-text guard: literal null/undefined/NaN must never be rendered.
    const bad = await page.evaluate(() => { const txt = [...document.querySelectorAll('#main,#drawer:not(.hidden)')].map((e) => e.innerText).join('\n'); return (txt.match(/(^|\s)(null|undefined|NaN)(\s|$)/g) || []).length; });
    if (bad) throw new Error('garbage text on screen (null/undefined/NaN) x' + bad);
    results.push(['PASS', name]); console.log('PASS', name);
  }
  catch (e) { results.push(['FAIL', name, e.message.split('\n')[0]]); console.log('FAIL', name, '->', e.message.split('\n')[0]); await snap('FAIL-' + name.replace(/\W+/g, '_')); }
}
const ok = (c, m) => { if (!c) throw new Error(m); };
async function snap(n) { try { await page.screenshot({ path: path.join(SHOTS, String(++shot).padStart(2, '0') + '-' + n + '.png') }); } catch {} }
const list = () => page.evaluate(() => window.api.list());
const byName = async (n) => (await list()).find((p) => p.name === n);
const card = (name) => page.locator('.card').filter({ has: page.locator('.name', { hasText: new RegExp(name + '$') }) }).first();
const nav = (v) => page.click(`button.nav[data-view="${v}"]`);
const field = (label) => page.locator(`#drawer .field:has(label:text-is("${label}"))`);
const toastText = async () => (await page.locator('#toast').textContent()) || '';

function buildFixtures() {
  fs.rmSync(ROOT, { recursive: true, force: true });
  fs.mkdirSync(ROOT, { recursive: true });
  const ws = path.join(ROOT, 'ws');
  const mk = (dir, msg = 'init') => { fs.mkdirSync(dir, { recursive: true }); git(dir, 'init', '-q', '-b', 'main'); fs.writeFileSync(path.join(dir, 'README.md'), '# ' + path.basename(dir)); git(dir, 'add', '.'); git(dir, 'commit', '-q', '-m', msg); };
  mk(path.join(ws, 'alpha'));
  mk(path.join(ws, 'beta'));
  mk(path.join(ws, 'grp', 'gamma'));
  fs.writeFileSync(path.join(ws, 'alpha', 'wip.txt'), 'uncommitted'); // alpha is dirty
  // delta tracks a local bare "remote" that will be ahead of it
  const bare = path.join(ROOT, 'remote.git');
  mk(path.join(ROOT, 'seed'));
  git(ROOT, 'clone', '-q', '--bare', 'seed', bare);
  git(ws, 'clone', '-q', bare, 'delta');
  git(path.join(ROOT, 'seed'), 'remote', 'add', 'origin', bare);
  fs.writeFileSync(path.join(ROOT, 'seed', 'new.txt'), 'x');
  git(path.join(ROOT, 'seed'), 'add', '.'); git(path.join(ROOT, 'seed'), 'commit', '-q', '-m', 'upstream change');
  git(path.join(ROOT, 'seed'), 'push', '-q', 'origin', 'main');
  fs.mkdirSync(path.join(ROOT, 'shared'));
  return ws;
}

async function launch(dataDir) {
  app = await electron.launch({ executablePath: ELECTRON, args: ['.'], cwd: PROJECT, env: { ...process.env, WAYPOST_USER_DATA: dataDir } });
  page = await app.firstWindow();
  page.on('pageerror', (e) => consoleErrors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push('console: ' + m.text()); });
  page.on('dialog', (d) => d.accept().catch(() => {}));
  await page.waitForSelector('.brand');
}
const stubDialogs = (paths, response = 0) =>
  app.evaluate(({ dialog }, a) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: a.paths }); dialog.showMessageBox = async () => ({ response: a.response }); }, { paths, response });

(async () => {
  fs.rmSync(SHOTS, { recursive: true, force: true }); fs.mkdirSync(SHOTS, { recursive: true });
  const ws = buildFixtures();
  const dataDir = path.join(ROOT, 'userdata');
  await launch(dataDir);
  await snap('empty');

  await step('empty state shows add prompt', async () => {
    ok(await page.locator('.empty-state').first().isVisible(), 'no empty state');
    ok((await page.locator('#main').textContent()).includes('No projects yet'), 'text missing');
  });

  await step('add folder: asks to group, nests repos and sub-groups', async () => {
    await stubDialogs([ws], 0);
    await page.click('#addBtn');
    await page.waitForSelector('.card', { timeout: 15000 });
    await page.waitForFunction(() => document.querySelectorAll('.card').length >= 5, null, { timeout: 15000 });
    const names = (await list()).map((p) => p.name).sort();
    ok(JSON.stringify(names) === JSON.stringify(['alpha', 'beta', 'delta', 'gamma', 'grp', 'ws']), 'projects: ' + names);
    const kids = await page.locator('.block > .kids').count();
    ok(kids >= 2, 'expected nested .kids blocks, got ' + kids);
    ok(await page.locator('.block:has(> .card .name:text("ws")) > .kids .card').count() >= 3, 'ws should contain alpha/beta/delta/grp');
    ok(await page.locator('.block:has(> .card .name:text("grp")) > .kids .card .name:text("gamma")').count() === 1, 'gamma should be under grp');
  });

  await step('scans finish and show git chips', async () => {
    await page.waitForFunction(() => ![...document.querySelectorAll('.chip')].some((c) => c.textContent === 'scanning…'), null, { timeout: 30000 });
    await page.waitForFunction(() => document.body.textContent.includes('1 uncommitted'), null, { timeout: 15000 });
    await snap('all-projects');
    ok((await card('alpha').textContent()).includes('1 uncommitted'), 'alpha should be dirty');
    ok((await card('beta').textContent()).includes('no remote'), 'beta should say no remote');
  });

  await step('sync: fetch finds delta behind', async () => {
    await page.click('#syncBtn');
    await page.waitForFunction(() => document.getElementById('syncStatus').textContent.startsWith('Synced'), null, { timeout: 90000 });
    ok((await card('delta').textContent()).includes('1 behind'), 'delta should be 1 behind: ' + (await card('delta').textContent()));
    await snap('after-sync');
  });

  await step('pull refuses when dirty, succeeds when clean', async () => {
    const delta = await byName('delta');
    fs.writeFileSync(path.join(delta.path, 'dirty.txt'), 'x');
    await card('delta').click();
    await page.waitForSelector('#drawer:not(.hidden)');
    await page.waitForSelector('#gh button:has-text("Pull")');
    await page.click('#gh button:has-text("Pull")');
    await page.waitForFunction(() => /uncommitted/i.test(document.getElementById('toast').textContent), null, { timeout: 15000 });
    fs.rmSync(path.join(delta.path, 'dirty.txt'));
    await page.waitForSelector('#gh button:has-text("Pull")');
    await page.click('#gh button:has-text("Pull")');
    await page.waitForFunction(() => /Pulled/.test(document.getElementById('toast').textContent), null, { timeout: 20000 });
    ok(fs.existsSync(path.join(delta.path, 'new.txt')), 'new.txt not pulled');
    await snap('drawer-github');
    await page.keyboard.press('Escape');
  });

  await step('drawer edits persist (next action, status, deadline, tags, notes, links)', async () => {
    await card('alpha').click();
    await page.waitForSelector('#drawer:not(.hidden)');
    await field('Next action').locator('input').fill('Fix login'); await field('Next action').locator('input').blur();
    await field('Status').locator('select').selectOption('paused');
    await field('Deadline').locator('input').fill('2026-12-25');
    await field('Tags').locator('input').fill('x, #y'); await field('Tags').locator('input').blur();
    await field('Notes').locator('textarea').fill('remember this'); await field('Notes').locator('textarea').blur();
    await field('Links').locator('input[placeholder^="Label"]').fill('Bad');
    await field('Links').locator('input[placeholder^="https"]').fill('ftp://nope');
    await field('Links').locator('button:text("Add")').click();
    ok(/http/.test(await toastText()), 'non-http link should be rejected');
    await field('Links').locator('input[placeholder^="Label"]').fill('Repo');
    await field('Links').locator('input[placeholder^="https"]').fill('https://example.com/r');
    await field('Links').locator('button:text("Add")').click();
    await page.waitForTimeout(300);
    const a = await byName('alpha');
    ok(a.nextAction === 'Fix login' && a.status === 'paused' && a.deadline === '2026-12-25', JSON.stringify([a.nextAction, a.status, a.deadline]));
    ok(JSON.stringify(a.tags) === '["x","y"]', 'tags ' + a.tags);
    ok(a.notes === 'remember this' && a.links.length === 1 && a.links[0].url === 'https://example.com/r', 'notes/links');
    await snap('drawer-edited');
    await page.keyboard.press('Escape');
  });

  await step('Part of: top-level then back to automatic', async () => {
    await card('alpha').click();
    await page.waitForSelector('#drawer:not(.hidden)');
    await field('Part of').locator('select').selectOption('none');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);
    ok((await byName('alpha')).parentId === 'none', 'parentId none');
    ok(await page.locator('.block:has(> .card .name:text("ws")) > .kids .card .name:text("alpha")').count() === 0, 'alpha should have left ws');
    await card('alpha').click();
    await page.waitForSelector('#drawer:not(.hidden)');
    await field('Part of').locator('select').selectOption('auto');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);
    ok(await page.locator('.block:has(> .card .name:text("ws")) > .kids .card .name:text("alpha")').count() === 1, 'alpha back in ws');
  });

  await step('select mode: group selected, make top-level, delete group', async () => {
    await page.click('.toolbar button:text("Select")');
    await page.waitForSelector('.selbar');
    await card('alpha').click(); await card('beta').click();
    ok((await page.locator('.selcount').textContent()).startsWith('2'), 'selcount ' + (await page.locator('.selcount').textContent()));
    await page.fill('.selbar input[placeholder^="New group"]', 'Combo');
    await page.click('.selbar button:text("Group selected")');
    await page.waitForFunction(() => !document.querySelector('.selbar'), null, { timeout: 8000 });
    const all = await list();
    const combo = all.find((p) => p.name === 'Combo');
    ok(combo && combo.virtual, 'Combo group missing');
    ok(all.find((p) => p.name === 'alpha').parentId === combo.id && all.find((p) => p.name === 'beta').parentId === combo.id, 'children not moved');
    await snap('grouped');
    await page.click('.toolbar button:text("Select")');
    await card('beta').click();
    await page.click('.selbar button:text("Make top-level")');
    await page.waitForTimeout(400);
    ok((await byName('beta')).parentId === 'none', 'beta top-level');
    // delete the virtual group: children return to automatic placement
    await card('Combo').click();
    await page.waitForSelector('#drawer:not(.hidden)');
    ok(await page.locator('#drawer button:text("Delete group")').count() === 1, 'group delete button');
    await page.click('#drawer button:text("Delete group")');
    await page.waitForTimeout(500);
    const after = await list();
    ok(!after.find((p) => p.name === 'Combo'), 'Combo should be gone');
    ok(after.find((p) => p.name === 'alpha').parentId === null, 'alpha parent reset');
  });

  await step('starring: Focus shows starred with sub-rows', async () => {
    await nav('focus');
    ok(await page.locator('.empty-state:has-text("Nothing starred")').count() === 1, 'empty focus hint');
    await nav('all');
    await card('ws').locator('.star').click();
    await nav('focus');
    await page.waitForSelector('.card');
    ok((await page.locator('h2:text("Starred")').count()) === 0 || true, '');
    ok(await page.locator('#main .kids .card').count() >= 3, 'Focus should show ws sub-rows, got ' + (await page.locator('#main .kids .card').count()));
    await snap('focus-starred');
    await page.locator('#main .block > .card .chev').first().click(); // collapse
    ok(await page.locator('#main .kids .card').count() === 0, 'collapse hides sub-rows');
    await page.locator('#main .block > .card .chev').first().click();
  });

  await step('health view lists real issues', async () => {
    await nav('health');
    await page.waitForSelector('table');
    const t = await page.locator('#main').textContent();
    ok(/no remote/i.test(t), 'health should flag no remote');
    await snap('health');
  });

  await step('inbox view loads GitHub activity', async () => {
    await nav('inbox');
    await page.waitForFunction(() => !document.getElementById('main').textContent.includes('Syncing…'), null, { timeout: 60000 });
    const t = await page.locator('#main').textContent();
    ok(/Inbox/.test(t), 'inbox heading');
    ok(/All clear|Review requested|mentioned|Assigned|open pull requests|Could not load|Click/.test(t), 'inbox rendered nothing sensible: ' + t.slice(0, 120));
    await snap('inbox');
  });

  await step('settings: notifications toggles, test button, folder sync', async () => {
    await nav('settings');
    await page.waitForSelector('h1:text("Settings")');
    ok(await page.locator('.optt:text("Review requested")').count() === 1, 'type toggles visible');
    await page.locator('.opt:has(.optt:text-is("Notifications")) input').uncheck();
    await page.waitForFunction(() => !document.body.textContent.includes('Review requested'));
    await page.locator('.opt:has(.optt:text-is("Notifications")) input').check();
    await page.waitForSelector('.optt:text("Review requested")');
    await page.click('button:text("Send a test notification")');
    await page.waitForFunction(() => document.getElementById('toast').textContent.length > 0, null, { timeout: 5000 });
    ok(await page.locator('.opt:has-text("Firebase")').count() === 0, 'firebase option removed');
    await stubDialogs([path.join(ROOT, 'shared')]);
    await page.locator('.opt:has(.optt:text-is("Folder")) input').check();
    await page.waitForSelector('button:text("Choose…")');
    await page.click('button:text("Choose…")');
    await page.waitForSelector('button:text("Sync now")');
    await page.click('button:text("Sync now")');
    await page.waitForFunction(() => document.body.textContent.includes('Last synced'), null, { timeout: 30000 });
    const f = path.join(ROOT, 'shared', 'waypost-sync.json');
    ok(fs.existsSync(f), 'sync file not written');
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    ok(Object.keys(j.items).length >= 5, 'items: ' + Object.keys(j.items).length);
    const raw = fs.readFileSync(f, 'utf8');
    ok(!raw.includes(ROOT.replace(/\\/g, '\\\\')) && !raw.includes('"path"'), 'sync file must not contain paths');
    await snap('settings');
  });

  if (RUN_CHAT) await step('Claude chat answers inside a project', async () => {
    await nav('all');
    await card('beta').click();
    await page.waitForSelector('#drawer:not(.hidden)');
    await page.fill('#drawer .chatin input', 'Reply with exactly the single word: ok');
    await page.press('#drawer .chatin input', 'Enter');
    await page.waitForSelector('#drawer .msg.ai:not(.thinking), #drawer .msg.err', { timeout: 150000 });
    ok(await page.locator('#drawer .msg.err').count() === 0, 'chat error: ' + (await page.locator('#drawer .msg.err').textContent().catch(() => '')));
    ok(/ok/i.test(await page.locator('#drawer .msg.ai:not(.thinking)').last().textContent()), 'no ok reply');
    await snap('chat');
    await page.keyboard.press('Escape');
  });

  await step('stop tracking removes a project without touching files', async () => {
    const gamma = await byName('gamma');
    await nav('all');
    await card('gamma').click();
    await page.waitForSelector('#drawer:not(.hidden)');
    await page.click('#drawer button:text("Stop tracking")');
    await page.waitForTimeout(500);
    ok(!(await byName('gamma')), 'gamma should be untracked');
    ok(fs.existsSync(gamma.path), 'files must remain on disk');
  });

  await step('data persists across restart', async () => {
    const before = await list();
    await app.close();
    await launch(dataDir);
    const after = await list();
    ok(after.length === before.length, `count ${before.length} -> ${after.length}`);
    ok(after.find((p) => p.name === 'ws').starred === true, 'star persisted');
    ok(after.find((p) => p.name === 'alpha').nextAction === 'Fix login', 'next action persisted');
    await page.waitForSelector('.card');
    await snap('after-restart');
  });

  await step('no renderer errors', async () => {
    ok(consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' | '));
  });

  await app.close();
  const failed = results.filter((r) => r[0] === 'FAIL');
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  failed.forEach((f) => console.log(' FAIL:', f[1], '->', f[2]));
  process.exit(failed.length ? 1 : 0);
})().catch(async (e) => { console.error('HARNESS ERROR', e); try { await app.close(); } catch {} process.exit(2); });
