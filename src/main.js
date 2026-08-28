'use strict';

const { app, BrowserWindow, dialog, ipcMain, shell } = require('electron');
const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const path = require('node:path');
const {
  addFilesToOpenedVault,
  closeVault,
  encryptFiles,
  inspectVault,
  openVault,
  readOpenedVaultImage,
  removeEntryFromOpenedVault,
  restoreOpenedVault,
  VaultError
} = require('./vault');
const {
  checkForUpdates,
  downloadUpdate,
  initializeUpdater,
  installUpdate,
  publicState: publicUpdateState
} = require('./updater');

let mainWindow;
let pendingVaultPath = null;
const vaultSessions = new Map();
const imageViewers = new Map();
const SESSION_LIFETIME_MS = 30 * 60 * 1000;

async function closeSession(sessionId) {
  const session = vaultSessions.get(sessionId);
  if (!session) return;
  vaultSessions.delete(sessionId);
  clearTimeout(session.timer);
  for (const [viewerId, viewer] of imageViewers) {
    if (viewer.sessionId !== sessionId) continue;
    imageViewers.delete(viewerId);
    if (!viewer.window.isDestroyed()) viewer.window.close();
  }
  await closeVault(session.openedVault);
}

async function closeOwnerSessions(ownerId) {
  const ids = [...vaultSessions.entries()]
    .filter(([, session]) => session.ownerId === ownerId)
    .map(([sessionId]) => sessionId);
  await Promise.all(ids.map((sessionId) => closeSession(sessionId)));
}

function scheduleSessionCleanup(sessionId) {
  const session = vaultSessions.get(sessionId);
  if (!session) return;
  clearTimeout(session.timer);
  session.timer = setTimeout(() => closeSession(sessionId), SESSION_LIFETIME_MS);
  session.timer.unref();
}

function publicEntries(entries) {
  return entries.map(({ id, name, size, mtimeMs }) => ({ id, name, size, mtimeMs }));
}

function previewableEntries(entries) {
  return entries.filter((entry) => /\.(png|jpe?g|webp|gif|bmp|ico)$/i.test(entry.name));
}

async function viewerPayload(viewer) {
  const session = vaultSessions.get(viewer.sessionId);
  if (!session) throw new VaultError('SESSION_EXPIRED', '保险箱已自动锁定，请重新输入密码');
  scheduleSessionCleanup(viewer.sessionId);
  const entry = viewer.entries[viewer.position];
  const image = await readOpenedVaultImage(session.openedVault, entry.id);
  return {
    name: entry.name,
    mimeType: image.mimeType,
    data: image.data,
    position: viewer.position,
    count: viewer.entries.length,
    hasPrevious: viewer.position > 0,
    hasNext: viewer.position < viewer.entries.length - 1
  };
}

function vaultFromArgs(argv) {
  return argv.find((arg) => {
    if (typeof arg !== 'string') return false;
    const lower = arg.toLowerCase();
    return lower.endsWith('.fva') || lower.endsWith('.fvault');
  }) || null;
}

function sendVaultToWindow(vaultPath) {
  if (!vaultPath) return;
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    mainWindow.webContents.send('vault:open-file', vaultPath);
  } else {
    pendingVaultPath = vaultPath;
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 980,
    height: 720,
    minWidth: 760,
    minHeight: 600,
    title: '文件保险箱',
    backgroundColor: '#f4f1ea',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  mainWindow.setMenuBarVisibility(false);
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  initializeUpdater(mainWindow, {
    beforeInstall: async () => {
      await Promise.all([...vaultSessions.keys()].map((sessionId) => closeSession(sessionId)));
    }
  });
  const ownerId = mainWindow.webContents.id;
  mainWindow.webContents.once('destroyed', () => closeOwnerSessions(ownerId));
  mainWindow.webContents.once('did-finish-load', () => {
    if (pendingVaultPath) {
      sendVaultToWindow(pendingVaultPath);
      pendingVaultPath = null;
    }
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => sendVaultToWindow(vaultFromArgs(argv)));
  app.on('open-file', (event, filePath) => {
    event.preventDefault();
    sendVaultToWindow(filePath);
  });

  app.whenReady().then(() => {
    pendingVaultPath = pendingVaultPath || vaultFromArgs(process.argv);
    createWindow();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}

function publicError(error) {
  if (error instanceof VaultError) return { code: error.code, message: error.message };
  console.error(error);
  return { code: 'UNEXPECTED', message: '操作失败，请检查文件权限和磁盘空间后重试' };
}

ipcMain.handle('dialog:select-files', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: '选择要加密的文件',
    properties: ['openFile', 'multiSelections']
  });
  return result.canceled ? [] : result.filePaths;
});

ipcMain.handle('dialog:select-vault', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: '选择保险箱文件',
    properties: ['openFile'],
    filters: [{ name: '文件保险箱', extensions: ['fva', 'fvault'] }]
  });
  return result.canceled ? null : result.filePaths[0];
});

ipcMain.handle('vault:classify-paths', async (_event, paths) => {
  const result = { files: [], folders: [], unavailable: [] };
  if (!Array.isArray(paths)) return result;
  for (const itemPath of paths.slice(0, 10000)) {
    if (typeof itemPath !== 'string' || itemPath.length === 0) continue;
    try {
      const stat = await fsp.stat(itemPath);
      if (stat.isFile()) result.files.push(itemPath);
      else if (stat.isDirectory()) result.folders.push(itemPath);
      else result.unavailable.push(itemPath);
    } catch {
      result.unavailable.push(itemPath);
    }
  }
  return result;
});

ipcMain.handle('vault:inspect', async (_event, vaultPath) => {
  try {
    const { header, size } = await inspectVault(vaultPath);
    return { ok: true, info: { fileCount: header.fileCount, totalBytes: header.totalBytes, createdAt: header.createdAt, size } };
  } catch (error) {
    return { ok: false, error: publicError(error) };
  }
});

ipcMain.handle('vault:encrypt', async (event, { inputPaths, password, destroySource }) => {
  const defaultName = inputPaths.length === 1
    ? `${path.parse(inputPaths[0]).name}.fva`
    : `加密文件-${new Date().toISOString().slice(0, 10)}.fva`;
  const save = await dialog.showSaveDialog(mainWindow, {
    title: '保存加密保险箱',
    defaultPath: defaultName,
    filters: [{ name: '文件保险箱', extensions: ['fva'] }]
  });
  if (save.canceled || !save.filePath) return { ok: false, canceled: true };
  const outputPath = save.filePath.toLowerCase().endsWith('.fva') ? save.filePath : `${save.filePath}.fva`;
  try {
    const result = await encryptFiles({
      inputPaths,
      outputPath,
      password,
      destroySource: destroySource === true,
      onProgress: (progress) => event.sender.send('vault:progress', progress)
    });
    return { ok: true, result };
  } catch (error) {
    return { ok: false, error: publicError(error) };
  }
});

ipcMain.handle('vault:unlock', async (event, { vaultPath, password }) => {
  try {
    await closeOwnerSessions(event.sender.id);
    const openedVault = await openVault({
      vaultPath,
      password,
      onProgress: (progress) => event.sender.send('vault:progress', progress)
    });
    const sessionId = crypto.randomUUID();
    vaultSessions.set(sessionId, { ownerId: event.sender.id, openedVault, timer: null });
    scheduleSessionCleanup(sessionId);
    return { ok: true, result: { sessionId, entries: publicEntries(openedVault.entries) } };
  } catch (error) {
    return { ok: false, error: publicError(error) };
  }
});

ipcMain.handle('vault:preview-entry', async (event, { sessionId, entryIndex }) => {
  const session = vaultSessions.get(sessionId);
  if (!session || session.ownerId !== event.sender.id) {
    return { ok: false, error: { code: 'SESSION_EXPIRED', message: '保险箱已自动锁定，请重新输入密码' } };
  }
  try {
    scheduleSessionCleanup(sessionId);
    const result = await readOpenedVaultImage(session.openedVault, entryIndex);
    return { ok: true, result };
  } catch (error) {
    return { ok: false, error: publicError(error) };
  }
});

ipcMain.handle('vault:open-image-viewer', async (event, { sessionId, entryIndex }) => {
  const session = vaultSessions.get(sessionId);
  if (!session || session.ownerId !== event.sender.id) {
    return { ok: false, error: { code: 'SESSION_EXPIRED', message: '保险箱已自动锁定，请重新输入密码' } };
  }
  const entries = previewableEntries(session.openedVault.entries);
  const position = entries.findIndex((entry) => entry.id === entryIndex);
  if (position < 0) {
    return { ok: false, error: { code: 'PREVIEW_UNSUPPORTED', message: '该文件不是支持预览的图片格式' } };
  }
  const ownerWindow = BrowserWindow.fromWebContents(event.sender);

  for (const [viewerId, viewer] of imageViewers) {
    if (viewer.ownerId !== event.sender.id) continue;
    imageViewers.delete(viewerId);
    if (!viewer.window.isDestroyed()) viewer.window.close();
  }

  const viewerWindow = new BrowserWindow({
    show: false,
    fullscreen: true,
    autoHideMenuBar: true,
    backgroundColor: '#0b0f0c',
    title: '图片预览 - 文件保险箱',
    webPreferences: {
      preload: path.join(__dirname, 'viewer-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  const viewerId = viewerWindow.webContents.id;
  imageViewers.set(viewerId, {
    window: viewerWindow,
    sessionId,
    ownerId: event.sender.id,
    entries,
    position
  });
  viewerWindow.on('closed', () => {
    imageViewers.delete(viewerId);
    if (ownerWindow && !ownerWindow.isDestroyed()) ownerWindow.focus();
  });
  viewerWindow.setMenuBarVisibility(false);
  try {
    await viewerWindow.loadFile(path.join(__dirname, 'renderer', 'viewer.html'));
  } catch (error) {
    imageViewers.delete(viewerId);
    viewerWindow.destroy();
    return { ok: false, error: publicError(error) };
  }
  viewerWindow.show();
  viewerWindow.setFullScreen(true);
  scheduleSessionCleanup(sessionId);
  return { ok: true };
});

ipcMain.handle('viewer:get-current', async (event) => {
  const viewer = imageViewers.get(event.sender.id);
  if (!viewer) return { ok: false, error: { code: 'VIEWER_CLOSED', message: '图片查看器已关闭' } };
  try {
    return { ok: true, result: await viewerPayload(viewer) };
  } catch (error) {
    return { ok: false, error: publicError(error) };
  }
});

ipcMain.handle('viewer:navigate', async (event, delta) => {
  const viewer = imageViewers.get(event.sender.id);
  if (!viewer) return { ok: false, error: { code: 'VIEWER_CLOSED', message: '图片查看器已关闭' } };
  const direction = delta < 0 ? -1 : 1;
  viewer.position = Math.max(0, Math.min(viewer.entries.length - 1, viewer.position + direction));
  try {
    return { ok: true, result: await viewerPayload(viewer) };
  } catch (error) {
    return { ok: false, error: publicError(error) };
  }
});

ipcMain.handle('viewer:close', (event) => {
  const viewer = imageViewers.get(event.sender.id);
  if (viewer && !viewer.window.isDestroyed()) viewer.window.close();
});

ipcMain.handle('vault:add-files', async (event, sessionId) => {
  const session = vaultSessions.get(sessionId);
  if (!session || session.ownerId !== event.sender.id) {
    return { ok: false, error: { code: 'SESSION_EXPIRED', message: '保险箱已自动锁定，请重新输入密码' } };
  }
  const selected = await dialog.showOpenDialog(mainWindow, {
    title: '选择要添加到保险箱的文件',
    properties: ['openFile', 'multiSelections']
  });
  if (selected.canceled || selected.filePaths.length === 0) return { ok: false, canceled: true };
  try {
    scheduleSessionCleanup(sessionId);
    const result = await addFilesToOpenedVault({
      openedVault: session.openedVault,
      inputPaths: selected.filePaths,
      onProgress: (progress) => event.sender.send('vault:progress', progress)
    });
    return {
      ok: true,
      result: { addedCount: result.addedCount, entries: publicEntries(result.entries) }
    };
  } catch (error) {
    return { ok: false, error: publicError(error) };
  }
});

ipcMain.handle('vault:save-entries', async (event, { sessionId, selectedIndexes }) => {
  const session = vaultSessions.get(sessionId);
  if (!session || session.ownerId !== event.sender.id) {
    return { ok: false, error: { code: 'SESSION_EXPIRED', message: '保险箱已自动锁定，请重新输入密码' } };
  }
  if (!Array.isArray(selectedIndexes) || selectedIndexes.length === 0) {
    return { ok: false, error: { code: 'NO_SELECTION', message: '请至少选择一个要保存的文件' } };
  }
  const selected = await dialog.showOpenDialog(mainWindow, {
    title: '选择保存文件的文件夹',
    properties: ['openDirectory', 'createDirectory']
  });
  if (selected.canceled || selected.filePaths.length === 0) return { ok: false, canceled: true };
  try {
    scheduleSessionCleanup(sessionId);
    const result = await restoreOpenedVault({
      openedVault: session.openedVault,
      destination: selected.filePaths[0],
      selectedIndexes,
      onProgress: (progress) => event.sender.send('vault:progress', progress)
    });
    return { ok: true, result };
  } catch (error) {
    return { ok: false, error: publicError(error) };
  }
});

ipcMain.handle('vault:move-entry', async (event, { sessionId, entryIndex, mode }) => {
  const session = vaultSessions.get(sessionId);
  if (!session || session.ownerId !== event.sender.id) {
    return { ok: false, error: { code: 'SESSION_EXPIRED', message: '保险箱已自动锁定，请重新输入密码' } };
  }
  if (!['save', 'destroy'].includes(mode)) {
    return { ok: false, error: { code: 'INVALID_ACTION', message: '请选择保存文件或直接销毁' } };
  }
  const entry = session.openedVault.entries.find((item) => item.id === entryIndex);
  if (!entry) {
    return { ok: false, error: { code: 'ENTRY_NOT_FOUND', message: '找不到保险箱中的这个文件' } };
  }
  let outputPath = null;
  if (mode === 'save') {
    const save = await dialog.showSaveDialog(mainWindow, {
      title: '保存并移出保险箱',
      defaultPath: entry.name
    });
    if (save.canceled || !save.filePath) return { ok: false, canceled: true };
    outputPath = save.filePath;
  }
  try {
    scheduleSessionCleanup(sessionId);
    const result = await removeEntryFromOpenedVault({
      openedVault: session.openedVault,
      entryIndex,
      outputPath,
      onProgress: (progress) => event.sender.send('vault:progress', progress)
    });
    for (const [viewerId, viewer] of imageViewers) {
      if (viewer.sessionId !== sessionId) continue;
      imageViewers.delete(viewerId);
      if (!viewer.window.isDestroyed()) viewer.window.close();
    }
    return {
      ok: true,
      result: {
        removedEntry: result.removedEntry,
        savedPath: result.savedPath,
        entries: publicEntries(result.entries)
      }
    };
  } catch (error) {
    return { ok: false, error: publicError(error) };
  }
});

ipcMain.handle('vault:lock', async (event, sessionId) => {
  const session = vaultSessions.get(sessionId);
  if (session && session.ownerId === event.sender.id) await closeSession(sessionId);
  return { ok: true };
});

ipcMain.handle('shell:show-item', async (_event, itemPath) => {
  shell.showItemInFolder(itemPath);
});

ipcMain.handle('updater:get-state', () => publicUpdateState());
ipcMain.handle('updater:check', () => checkForUpdates());
ipcMain.handle('updater:download', () => downloadUpdate());
ipcMain.handle('updater:install', () => installUpdate());
