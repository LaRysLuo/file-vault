'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('fileVault', {
  selectFiles: (purpose) => ipcRenderer.invoke('dialog:select-files', purpose),
  selectVault: () => ipcRenderer.invoke('dialog:select-vault'),
  classifyPaths: (paths) => ipcRenderer.invoke('vault:classify-paths', paths),
  inspectVault: (vaultPath) => ipcRenderer.invoke('vault:inspect', vaultPath),
  encrypt: (inputPaths, password, destroySource) => ipcRenderer.invoke('vault:encrypt', { inputPaths, password, destroySource }),
  unlock: (vaultPath, password) => ipcRenderer.invoke('vault:unlock', { vaultPath, password }),
  previewEntry: (sessionId, entryIndex) => ipcRenderer.invoke('vault:preview-entry', { sessionId, entryIndex }),
  openImageViewer: (sessionId, entryIndex) => ipcRenderer.invoke('vault:open-image-viewer', { sessionId, entryIndex }),
  addFilesToVault: (sessionId, inputPaths) => ipcRenderer.invoke('vault:add-files', { sessionId, inputPaths }),
  saveEntries: (sessionId, selectedIndexes) => ipcRenderer.invoke('vault:save-entries', { sessionId, selectedIndexes }),
  moveEntry: (sessionId, entryIndex, mode) => ipcRenderer.invoke('vault:move-entry', { sessionId, entryIndex, mode }),
  lock: (sessionId) => ipcRenderer.invoke('vault:lock', sessionId),
  showItem: (itemPath) => ipcRenderer.invoke('shell:show-item', itemPath),
  getUpdateState: () => ipcRenderer.invoke('updater:get-state'),
  checkForUpdates: () => ipcRenderer.invoke('updater:check'),
  downloadUpdate: () => ipcRenderer.invoke('updater:download'),
  installUpdate: () => ipcRenderer.invoke('updater:install'),
  getPathForFile: (file) => webUtils.getPathForFile(file),
  onProgress: (callback) => {
    const listener = (_event, progress) => callback(progress);
    ipcRenderer.on('vault:progress', listener);
    return () => ipcRenderer.removeListener('vault:progress', listener);
  },
  onOpenVault: (callback) => {
    const listener = (_event, vaultPath) => callback(vaultPath);
    ipcRenderer.on('vault:open-file', listener);
    return () => ipcRenderer.removeListener('vault:open-file', listener);
  },
  onEntriesUpdated: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('vault:entries-updated', listener);
    return () => ipcRenderer.removeListener('vault:entries-updated', listener);
  },
  onSessionClosed: (callback) => {
    const listener = (_event, sessionId) => callback(sessionId);
    ipcRenderer.on('vault:session-closed', listener);
    return () => ipcRenderer.removeListener('vault:session-closed', listener);
  },
  onUpdateState: (callback) => {
    const listener = (_event, updateState) => callback(updateState);
    ipcRenderer.on('updater:state', listener);
    return () => ipcRenderer.removeListener('updater:state', listener);
  }
});
