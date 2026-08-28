'use strict';

const { app } = require('electron');
const { autoUpdater } = require('electron-updater');

let mainWindow = null;
let initialized = false;
let installing = false;
let beforeInstall = async () => {};

const state = {
  status: 'idle',
  currentVersion: app.getVersion(),
  availableVersion: null,
  releaseName: null,
  releaseNotes: null,
  percent: 0,
  transferred: 0,
  total: 0,
  error: null
};

function publicState() {
  return { ...state };
}

function sendState(patch = {}) {
  Object.assign(state, patch);
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('updater:state', publicState());
  }
}

function normalizeReleaseNotes(notes) {
  if (typeof notes === 'string') return notes.slice(0, 6000);
  if (!Array.isArray(notes)) return null;
  return notes
    .map((item) => typeof item?.note === 'string' ? item.note : '')
    .filter(Boolean)
    .join('\n\n')
    .slice(0, 6000) || null;
}

function friendlyError(error) {
  const message = error instanceof Error ? error.message : String(error || '未知错误');
  if (/net::|ENOTFOUND|ETIMEDOUT|ECONN/i.test(message)) return '无法连接更新服务器，请检查网络后重试';
  if (/404|latest\.yml|latest-mac\.yml/i.test(message)) return '更新服务器尚未发布适用于当前系统的版本';
  return `检查更新失败：${message}`.slice(0, 500);
}

function initializeUpdater(window, options = {}) {
  mainWindow = window;
  beforeInstall = options.beforeInstall || beforeInstall;
  if (initialized) return;
  initialized = true;

  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.allowPrerelease = false;

  autoUpdater.on('checking-for-update', () => sendState({
    status: 'checking',
    error: null,
    percent: 0,
    transferred: 0,
    total: 0
  }));

  autoUpdater.on('update-available', (info) => sendState({
    status: 'available',
    availableVersion: info.version,
    releaseName: typeof info.releaseName === 'string' ? info.releaseName : null,
    releaseNotes: normalizeReleaseNotes(info.releaseNotes),
    error: null
  }));

  autoUpdater.on('update-not-available', () => sendState({
    status: 'not-available',
    availableVersion: null,
    releaseName: null,
    releaseNotes: null,
    error: null
  }));

  autoUpdater.on('download-progress', (progress) => sendState({
    status: 'downloading',
    percent: Math.max(0, Math.min(100, Math.round(progress.percent || 0))),
    transferred: progress.transferred || 0,
    total: progress.total || 0,
    error: null
  }));

  autoUpdater.on('update-downloaded', (info) => sendState({
    status: 'downloaded',
    availableVersion: info.version,
    percent: 100,
    error: null
  }));

  autoUpdater.on('error', (error) => {
    if (!installing) sendState({ status: 'error', error: friendlyError(error) });
  });
}

async function checkForUpdates() {
  if (!app.isPackaged) {
    sendState({ status: 'unsupported', error: '开发模式不检查更新，请安装打包后的版本进行测试' });
    return publicState();
  }
  if (['checking', 'downloading'].includes(state.status)) return publicState();
  sendState({ status: 'checking', error: null });
  try {
    await autoUpdater.checkForUpdates();
  } catch (error) {
    sendState({ status: 'error', error: friendlyError(error) });
  }
  return publicState();
}

async function downloadUpdate() {
  if (state.status !== 'available') return publicState();
  sendState({ status: 'downloading', percent: 0, error: null });
  try {
    await autoUpdater.downloadUpdate();
  } catch (error) {
    sendState({ status: 'error', error: friendlyError(error) });
  }
  return publicState();
}

async function installUpdate() {
  if (state.status !== 'downloaded' || installing) return { ok: false };
  installing = true;
  sendState({ status: 'installing', error: null });
  try {
    await beforeInstall();
    setImmediate(() => autoUpdater.quitAndInstall(false, true));
    return { ok: true };
  } catch (error) {
    installing = false;
    sendState({ status: 'error', error: friendlyError(error) });
    return { ok: false };
  }
}

module.exports = {
  checkForUpdates,
  downloadUpdate,
  initializeUpdater,
  installUpdate,
  publicState
};
