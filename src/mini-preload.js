'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('miniVault', {
  getState: () => ipcRenderer.invoke('mini:get-state'),
  restore: () => ipcRenderer.invoke('mini:restore'),
  addFiles: (inputPaths) => ipcRenderer.invoke('mini:add-files', inputPaths),
  move: (x, y) => ipcRenderer.send('mini:move', { x, y }),
  getPathForFile: (file) => webUtils.getPathForFile(file),
  onState: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('mini:state', listener);
    return () => ipcRenderer.removeListener('mini:state', listener);
  }
});
