'use strict';

const { app, BrowserWindow, dialog, ipcMain, screen, shell } = require('electron');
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
let miniWindow;
let miniSessionId = null;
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
  if (miniSessionId === sessionId) {
    miniSessionId = null;
    if (miniWindow && !miniWindow.isDestroyed()) miniWindow.hide();
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
      mainWindow.webContents.send('vault:session-closed', sessionId);
    }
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

function sessionIdForOwner(ownerId) {
  return [...vaultSessions.entries()].find(([, session]) => session.ownerId === ownerId)?.[0] || null;
}

function miniState() {
  const session = vaultSessions.get(miniSessionId);
  if (!session) return { available: false, fileCount: 0, vaultName: '保险箱已锁定' };
  return {
    available: true,
    fileCount: session.openedVault.entries.length,
    vaultName: path.basename(session.openedVault.vaultPath)
  };
}

function sendMiniState(extra = {}) {
  if (!miniWindow || miniWindow.isDestroyed()) return;
  miniWindow.webContents.send('mini:state', { ...miniState(), ...extra });
}

function restoreMainWindow(maximize = false) {
  miniSessionId = null;
  if (miniWindow && !miniWindow.isDestroyed()) miniWindow.hide();
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (maximize) mainWindow.maximize();
  mainWindow.show();
  mainWindow.focus();
}

async function showMiniWindow(sessionId) {
  const session = vaultSessions.get(sessionId);
  if (!session || !mainWindow || mainWindow.isDestroyed()) return;
  miniSessionId = sessionId;
  if (!miniWindow || miniWindow.isDestroyed()) {
    miniWindow = new BrowserWindow({
      width: 148,
      height: 148,
      frame: false,
      transparent: true,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      hasShadow: true,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, 'mini-preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    });
    miniWindow.setMenuBarVisibility(false);
    miniWindow.setAlwaysOnTop(true, 'floating');
    const display = screen.getDisplayMatching(mainWindow.getBounds());
    const x = display.workArea.x + display.workArea.width - 172;
    const y = display.workArea.y + display.workArea.height - 172;
    miniWindow.setPosition(x, y, false);
    miniWindow.on('closed', () => {
      miniWindow = undefined;
      miniSessionId = null;
    });
    await miniWindow.loadFile(path.join(__dirname, 'renderer', 'mini.html'));
  }
  sendMiniState();
  miniWindow.show();
  miniWindow.focus();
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
    restoreMainWindow();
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
  mainWindow.on('minimize', (event) => {
    const sessionId = sessionIdForOwner(ownerId);
    if (!sessionId) return;
    event.preventDefault();
    mainWindow.hide();
    showMiniWindow(sessionId).catch((error) => {
      console.error(error);
      restoreMainWindow();
    });
  });
  mainWindow.on('closed', () => {
    if (miniWindow && !miniWindow.isDestroyed()) miniWindow.close();
    mainWindow = undefined;
  });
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
      if (mainWindow && !mainWindow.isDestroyed()) restoreMainWindow();
      else createWindow();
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

async function addFilesToSession(sessionId, inputPaths, onProgress) {
  const session = vaultSessions.get(sessionId);
  if (!session) throw new VaultError('SESSION_EXPIRED', '保险箱已自动锁定，请重新输入密码');
  if (session.busy) throw new VaultError('SESSION_BUSY', '保险箱正在处理其他操作，请稍候');
  session.busy = true;
  try {
    scheduleSessionCleanup(sessionId);
    return await addFilesToOpenedVault({
      openedVault: session.openedVault,
      inputPaths,
      destroySource: true,
      onProgress
    });
  } finally {
    session.busy = false;
  }
}

ipcMain.handle('dialog:select-files', async (_event, purpose) => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: purpose === 'move' ? '选择要移入保险箱的文件' : '选择要加密的文件',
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
    vaultSessions.set(sessionId, { ownerId: event.sender.id, openedVault, timer: null, busy: false });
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

function isMiniSender(event) {
  return Boolean(miniWindow && !miniWindow.isDestroyed() && event.sender.id === miniWindow.webContents.id);
}

ipcMain.handle('mini:get-state', (event) => (
  isMiniSender(event) ? { ok: true, state: miniState() } : { ok: false }
));

ipcMain.handle('mini:restore', (event) => {
  if (!isMiniSender(event)) return { ok: false };
  restoreMainWindow(true);
  return { ok: true };
});

ipcMain.on('mini:move', (event, point) => {
  if (!isMiniSender(event) || !point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return;
  const display = screen.getDisplayNearestPoint({ x: Math.round(point.x), y: Math.round(point.y) });
  const [width, height] = miniWindow.getSize();
  const x = Math.max(display.workArea.x, Math.min(Math.round(point.x), display.workArea.x + display.workArea.width - width));
  const y = Math.max(display.workArea.y, Math.min(Math.round(point.y), display.workArea.y + display.workArea.height - height));
  miniWindow.setPosition(x, y, false);
});

ipcMain.handle('mini:add-files', async (event, inputPaths) => {
  if (!isMiniSender(event) || !miniSessionId) return { ok: false, error: { message: '保险箱已锁定' } };
  if (!Array.isArray(inputPaths) || inputPaths.length === 0) {
    return { ok: false, error: { message: '没有读取到可移入的文件' } };
  }
  const activeSession = vaultSessions.get(miniSessionId);
  if (!activeSession) return { ok: false, error: { message: '保险箱已锁定' } };
  const comparableVaultPath = process.platform === 'win32'
    ? activeSession.openedVault.vaultPath.toLocaleLowerCase()
    : activeSession.openedVault.vaultPath;
  const seen = new Set();
  const validPaths = [];
  for (const itemPath of inputPaths.slice(0, 10000)) {
    if (typeof itemPath !== 'string' || itemPath.length === 0) continue;
    const resolvedPath = path.resolve(itemPath);
    const comparablePath = process.platform === 'win32' ? resolvedPath.toLocaleLowerCase() : resolvedPath;
    if (comparablePath === comparableVaultPath || seen.has(comparablePath)) continue;
    seen.add(comparablePath);
    try {
      if ((await fsp.stat(resolvedPath)).isFile()) validPaths.push(resolvedPath);
    } catch {}
  }
  if (validPaths.length === 0) {
    return { ok: false, error: { message: '请拖入普通文件，文件夹或当前保险箱不能移入' } };
  }
  const confirmation = await dialog.showMessageBox(miniWindow, {
    type: 'warning',
    buttons: ['取消', '移入并销毁源文件'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    title: '移入保险箱',
    message: `确定将这 ${validPaths.length} 个文件移入保险箱吗？`,
    detail: '文件成功加入保险箱后，源文件将被覆写、截断并删除。此操作不可撤销。'
  });
  if (confirmation.response !== 1) return { ok: false, canceled: true };

  const sessionId = miniSessionId;
  sendMiniState({ busy: true, status: '正在移入…', percent: 0 });
  try {
    const result = await addFilesToSession(sessionId, validPaths, (progress) => {
      sendMiniState({ busy: true, status: progress.phase === 'destroying' ? '正在销毁源文件…' : '正在加密…', percent: progress.percent });
    });
    const entries = publicEntries(result.entries);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('vault:entries-updated', { sessionId, entries });
    }
    const failedCount = result.sourceDeletion?.failed.length || 0;
    sendMiniState({ busy: false, status: failedCount > 0 ? `${failedCount} 个源文件未销毁` : '文件已移入', percent: 100 });
    return {
      ok: true,
      result: { addedCount: result.addedCount, failedCount, fileCount: entries.length }
    };
  } catch (error) {
    const publicFailure = publicError(error);
    sendMiniState({ busy: false, status: publicFailure.message, error: true });
    return { ok: false, error: publicFailure };
  }
});

ipcMain.handle('vault:add-files', async (event, payload) => {
  const { sessionId, inputPaths } = payload || {};
  const session = vaultSessions.get(sessionId);
  if (!session || session.ownerId !== event.sender.id) {
    return { ok: false, error: { code: 'SESSION_EXPIRED', message: '保险箱已自动锁定，请重新输入密码' } };
  }
  if (!Array.isArray(inputPaths) || inputPaths.length === 0) {
    return { ok: false, error: { code: 'NO_FILES', message: '请至少选择一个要移入保险箱的文件' } };
  }
  try {
    const result = await addFilesToSession(
      sessionId,
      inputPaths,
      (progress) => event.sender.send('vault:progress', progress)
    );
    return {
      ok: true,
      result: {
        addedCount: result.addedCount,
        entries: publicEntries(result.entries),
        sourceDeletion: result.sourceDeletion
      }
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
