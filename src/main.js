const { app, BrowserWindow, ipcMain, dialog, shell, Tray, Menu, globalShortcut, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const { exec } = require('child_process');
const store = require('./store');
const scanner = require('./scanner');
const ai = require('./ai');
const sync = require('./sync');
const settings = require('./settings');
const foldersync = require('./foldersync');
const notifier = require('./notifier');

// One data folder for both dev and installed builds. Copies (never moves) data from the old app names.
{
  const appData = app.getPath('appData');
  // WAYPOST_USER_DATA lets tests (and curious devs) run against a throwaway data folder.
  const userData = process.env.WAYPOST_USER_DATA || path.join(appData, 'Waypost');
  app.setPath('userData', userData);
  if (!process.env.WAYPOST_USER_DATA && !fs.existsSync(userData)) {
    for (const old of ['workflow-hub', 'WorkFlow']) {
      const dir = path.join(appData, old);
      if (!fs.existsSync(path.join(dir, 'workflow-data.json'))) continue;
      try {
        fs.mkdirSync(userData, { recursive: true });
        for (const f of ['workflow-data.json', 'settings.json'])
          if (fs.existsSync(path.join(dir, f))) fs.copyFileSync(path.join(dir, f), path.join(userData, f));
      } catch {}
      break;
    }
  }
}

// Launched at sign-in: stay in the tray instead of opening a window.
const startHidden = process.argv.includes('--hidden');
const LOGIN_ITEM = { name: 'Waypost', args: ['--hidden'] };
app.setAppUserModelId('dev.waypost.app');

let win = null;
let tray = null;
let quitting = false;

// ---- icons ---------------------------------------------------------------
const asset = (f) => path.join(__dirname, 'assets', f);
const windowIcon = () => nativeImage.createFromPath(asset('icon-256.png'));
// tray.png (16px) and tray@2x.png (32px): Electron picks the right one for the display scaling.
const trayIcon = () => nativeImage.createFromPath(asset('tray.png'));

// ---- window / tray -------------------------------------------------------
function showWindow() {
  if (!win) return createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}
function toggleWindow() {
  if (win && win.isVisible() && win.isFocused()) win.hide();
  else showWindow();
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 600,
    show: !startHidden,
    backgroundColor: '#0f1115',
    title: 'Waypost',
    icon: windowIcon(),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  // Never navigate away or open child windows inside the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.on('close', (e) => {
    if (!quitting) {
      e.preventDefault();
      win.hide();
    }
  });
}

function createTray() {
  tray = new Tray(trayIcon());
  tray.setToolTip('Waypost (Ctrl+Alt+P)');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Open Waypost', click: showWindow },
      { type: 'separator' },
      { label: 'Quit', click: () => { quitting = true; app.quit(); } },
    ])
  );
  tray.on('click', showWindow);
}

// ---- IPC -----------------------------------------------------------------
const safePath = (p) => !/["%]/.test(p);

let scanQueue = Promise.resolve();
ipcMain.handle('projects:list', () => store.list());

ipcMain.handle('projects:pickAndAdd', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Choose a project folder',
    properties: ['openDirectory', 'multiSelections'],
  });
  if (r.canceled) return [];
  const results = [];
  for (const f of r.filePaths) {
    const repos = scanner.discoverRepos(f);
    if (!repos.length) { results.push(store.add(f)); continue; }
    const rootN = path.resolve(f);
    const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
    const rootIsRepo = repos.some((d) => same(d, rootN));
    const rootTracked = store.list().some((p) => p.path && same(p.path, rootN));
    // Repos sitting directly in a plain folder: offer one parent row for the folder.
    if (!rootIsRepo && !rootTracked && repos.length > 1) {
      const c = await dialog.showMessageBox(win, {
        type: 'question',
        buttons: ['Group them', 'Add separately'],
        defaultId: 0,
        cancelId: 1,
        message: `Group these ${repos.length} repos under "${path.basename(rootN)}"?`,
        detail: 'Grouping adds one parent row for the folder with each repo nested under it. You can regroup anytime from All projects > Select.',
      });
      if (c.response === 0) results.push(store.add(f));
    }
    // Plain (non-git) folders further down that hold repos become group rows, e.g. RISE or VISTA.
    const groups = new Set();
    for (const d of repos) {
      const rel = path.relative(rootN, path.resolve(d));
      if (!rel) continue;
      const topPath = path.join(rootN, rel.split(path.sep)[0]);
      if (!fs.existsSync(path.join(topPath, '.git'))) groups.add(topPath);
    }
    for (const g of groups) results.push(store.add(g));
    for (const d of repos) results.push(store.add(d));
  }
  return results;
});

ipcMain.handle('projects:addGroup', (_e, name) => {
  const g = store.addGroup(String(name || '').trim().slice(0, 80) || 'Group');
  scheduleFolderSync();
  return g;
});
ipcMain.handle('projects:update', (_e, id, patch) => {
  const r = store.update(id, patch);
  if (Object.keys(patch || {}).some((k) => foldersync.SYNCED_KEYS.includes(k))) scheduleFolderSync();
  return r;
});
ipcMain.handle('projects:remove', (_e, id) => { store.remove(id); scheduleFolderSync(); return true; });

ipcMain.handle('projects:scan', (_e, id) => {
  const p = store.get(id);
  if (!p) return null;
  if (p.virtual) return { virtual: true, missing: false, types: [], git: { isRepo: false }, hasReadme: true, size: 0, junkSize: 0, junkDirs: [], scannedAt: Date.now() };
  // Serialize scans so we don't hammer the disk with 17 walks at once.
  const job = scanQueue.then(() => scanner.scan(p.path)).catch((err) => ({ missing: false, error: String(err) }));
  scanQueue = job.catch(() => {});
  return job;
});

ipcMain.handle('projects:open', (_e, id, target) => {
  const p = store.get(id);
  if (!p) return { ok: false, error: 'Unknown project' };
  if (p.virtual) return { ok: false, error: 'Groups have no folder.' };
  store.update(id, { lastOpenedAt: Date.now() });
  if (target === 'explorer') {
    shell.openPath(p.path);
    return { ok: true };
  }
  if (!safePath(p.path)) return { ok: false, error: 'Folder path has unsupported characters (" or %).' };
  if (target === 'vscode') {
    exec(`code "${p.path}"`, { windowsHide: true }, (err) => {
      if (err) shell.openPath(p.path);
    });
    return { ok: true };
  }
  if (target === 'terminal') {
    exec(`wt -d "${p.path}"`, { windowsHide: true }, (err) => {
      if (err) exec(`start "" cmd /K cd /d "${p.path}"`, { windowsHide: false });
    });
    return { ok: true };
  }
  return { ok: false, error: 'Unknown target' };
});

ipcMain.handle('projects:openLink', (_e, url) => {
  if (/^https?:\/\//i.test(url)) shell.openExternal(url);
  return true;
});

ipcMain.handle('ai:ask', async (_e, id, message) => {
  const p = store.get(id);
  if (!p || p.virtual) return { ok: false, error: 'Groups have no folder to ask about.' };
  const r = await ai.ask(p, String(message || '').slice(0, 8000));
  const chat = [...(p.chat || []), { role: 'user', text: message, at: Date.now() }];
  if (r.ok) chat.push({ role: 'ai', text: r.text, at: Date.now() });
  store.update(id, { chat, ...(r.sessionId ? { sessionId: r.sessionId } : {}) });
  return r;
});

ipcMain.handle('ai:suggest', (_e, id) => {
  const p = store.get(id);
  if (!p || p.virtual) return { ok: false, error: 'Groups have no folder to look at.' };
  return ai.suggestNextAction(p);
});

ipcMain.handle('ai:reset', (_e, id) => {
  store.update(id, { sessionId: null, chat: [] });
  return true;
});

// ---- sync (git fetch + GitHub activity) ------------------------------------
let syncing = false;
const send = (ch, payload) => {
  if (win && !win.isDestroyed()) win.webContents.send(ch, payload);
};

ipcMain.handle('sync:run', async () => {
  if (syncing) return { skipped: true };
  syncing = true;
  try {
    await runFolderSync();
    const inboxJob = sync.syncInbox().then((i) => { send('sync:inbox', i); notifier.onInbox(i); }).catch((e) => send('sync:inbox', { error: e.message }));
    await sync.pool(store.list().filter((p) => !p.virtual), 4, async (p) => {
      try {
        const data = await sync.syncRepo(p);
        send('sync:repo', { id: p.id, data });
        notifier.onRepo(p, data);
      } catch (e) {
        send('sync:repo', { id: p.id, data: { error: e.message, behind: 0, incoming: [], prs: [], issues: [] } });
      }
    });
    await inboxJob;
  } finally {
    syncing = false;
    send('sync:done', { at: Date.now() });
  }
  return { ok: true };
});

ipcMain.handle('sync:one', (_e, id) => {
  const p = store.get(id);
  return p && !p.virtual ? sync.syncRepo(p) : null;
});

ipcMain.handle('git:pull', (_e, id) => {
  const p = store.get(id);
  return p ? sync.pull(p.path) : { ok: false, error: 'Unknown project' };
});

// ---- settings + folder sync -------------------------------------------------
let fsStatus = { at: null, error: null, applied: 0, pushed: 0, unmatched: 0 };
let fsRunning = false;
let fsTimer = null;

async function runFolderSync() {
  const s = settings.get().sync;
  if (s.mode !== 'folder' || !s.folder || fsRunning) return fsStatus;
  fsRunning = true;
  try {
    const r = await foldersync.run({ store, folder: s.folder });
    fsStatus = { at: Date.now(), error: null, ...r };
    if (r.applied) send('data:changed');
  } catch (e) {
    fsStatus = { ...fsStatus, at: Date.now(), error: e.message };
  } finally {
    fsRunning = false;
    send('foldersync:status', fsStatus);
  }
  return fsStatus;
}
function scheduleFolderSync() {
  clearTimeout(fsTimer);
  fsTimer = setTimeout(runFolderSync, 4000);
}

// Only meaningful for the installed app: in dev it would register electron.exe itself.
const autostartState = () => ({
  supported: app.isPackaged,
  enabled: app.isPackaged ? app.getLoginItemSettings(LOGIN_ITEM).openAtLogin : false,
});

ipcMain.handle('settings:get', () => ({ ...settings.publicView(), status: fsStatus, autostart: autostartState() }));
ipcMain.handle('settings:set', (_e, patch) => {
  if (typeof patch?.autostart === 'boolean' && app.isPackaged) {
    app.setLoginItemSettings({ openAtLogin: patch.autostart, ...LOGIN_ITEM });
  }
  const s = settings.set(patch);
  if (patch?.sync) scheduleFolderSync();
  return { ...settings.publicView(), status: fsStatus, autostart: autostartState() };
});
ipcMain.handle('notify:test', () => notifier.test());
ipcMain.handle('settings:pickFolder', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Choose a folder to sync through (OneDrive, Dropbox, ...)', properties: ['openDirectory', 'createDirectory'] });
  return r.canceled ? null : r.filePaths[0];
});
ipcMain.handle('foldersync:run', () => runFolderSync());

// ---- lifecycle -------------------------------------------------------------
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', showWindow);
  app.whenReady().then(() => {
    createWindow();
    createTray();
    setTimeout(runFolderSync, 1500);
    notifier.init({
      settings,
      openUrl: (u) => { if (/^https:\/\/github\.com\//i.test(u)) shell.openExternal(u); },
      goto: (target) => { showWindow(); send('nav', target); },
    });
    // Deadline reminders: shortly after launch (covers start-at-login), then hourly.
    setTimeout(() => notifier.checkDeadlines(store.list()), 20000);
    setInterval(() => notifier.checkDeadlines(store.list()), 60 * 60 * 1000);
    globalShortcut.register('Control+Alt+P', toggleWindow);
  });
  app.on('before-quit', () => { quitting = true; });
  app.on('will-quit', () => globalShortcut.unregisterAll());
  app.on('window-all-closed', () => {});
}
