'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('vpn', {
  state: () => ipcRenderer.sendSync('state'),
  toggle: () => ipcRenderer.send('toggle'),
  on: cb => ipcRenderer.on('ev', (e, name, data) => cb(name, data)),
  setPref: (k, v) => ipcRenderer.send('pref', k, v),
  open: u => ipcRenderer.send('open', u),
  system: v => ipcRenderer.send('system', v),
  servers: t => ipcRenderer.send('servers', t)
});
