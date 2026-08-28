'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('vaultViewer', {
  getCurrent: () => ipcRenderer.invoke('viewer:get-current'),
  navigate: (delta) => ipcRenderer.invoke('viewer:navigate', delta),
  close: () => ipcRenderer.invoke('viewer:close')
});
