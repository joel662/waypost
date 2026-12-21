const { contextBridge, ipcRenderer } = require('electron');

const call = (ch) => (...a) => ipcRenderer.invoke(ch, ...a);

contextBridge.exposeInMainWorld('api', {
  list: call('projects:list'),
  pickAndAdd: call('projects:pickAndAdd'),
  addGroup: call('projects:addGroup'),
  update: call('projects:update'),
  remove: call('projects:remove'),
  scan: call('projects:scan'),
  open: call('projects:open'),
  openLink: call('projects:openLink'),
  ask: call('ai:ask'),
  suggest: call('ai:suggest'),
  resetChat: call('ai:reset'),
  getSettings: call('settings:get'),
  setSettings: call('settings:set'),
  pickSyncFolder: call('settings:pickFolder'),
  runFolderSync: call('foldersync:run'),
  testNotification: call('notify:test'),
  sync: call('sync:run'),
  syncOne: call('sync:one'),
  pull: call('git:pull'),
  on: (channel, cb) => {
    if (!['sync:repo', 'sync:inbox', 'sync:done', 'data:changed', 'foldersync:status', 'nav'].includes(channel)) return;
    ipcRenderer.on(channel, (_e, payload) => cb(payload));
  },
});
