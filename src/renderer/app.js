'use strict';

const state = {
  files: [],
  vaultPath: null,
  sessionId: null,
  vaultEntries: [],
  busy: false,
  toastTimer: null,
  thumbnailObserver: null,
  thumbnailGeneration: 0,
  pendingMoveEntryId: null,
  update: { status: 'idle', currentVersion: '—' }
};
const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];

function fileName(filePath) {
  return filePath.replaceAll('\\', '/').split('/').pop();
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '未知大小';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let index = -1;
  do { value /= 1024; index += 1; } while (value >= 1024 && index < units.length - 1);
  return `${value.toFixed(value >= 10 ? 1 : 2)} ${units[index]}`;
}

function fileType(name) {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return '文件';
  return name.slice(dot + 1).toUpperCase();
}

function formatDate(time) {
  return Number.isFinite(time) && time > 0 ? new Date(time).toLocaleString() : '未知';
}

function canPreviewImage(name) {
  return /\.(png|jpe?g|webp|gif|bmp|ico)$/i.test(name);
}

function showToast(message, error = false) {
  const toast = $('#toast');
  clearTimeout(state.toastTimer);
  toast.textContent = message;
  toast.classList.toggle('error', error);
  toast.classList.remove('hidden');
  state.toastTimer = setTimeout(() => toast.classList.add('hidden'), 4600);
}

function renderUpdateState(update) {
  state.update = { ...state.update, ...update };
  const current = state.update;
  const messages = {
    idle: ['检查新版本', '点击下方按钮，从 GitHub Releases 检查是否有新版。'],
    checking: ['正在检查更新', '正在连接 GitHub，请稍候…'],
    available: ['发现新版本', `版本 ${current.availableVersion || ''} 已经可以下载。`],
    downloading: ['正在下载更新', '下载期间可以继续使用保险箱。'],
    downloaded: ['更新已准备好', '点击“重启并安装”，应用将关闭并完成更新。'],
    installing: ['正在重启安装', '正在关闭保险箱会话并启动安装程序…'],
    'not-available': ['已经是最新版本', '当前安装的文件保险箱已经是最新版。'],
    unsupported: ['安装版才能更新', current.error || '请安装正式版本后再检查更新。'],
    error: ['更新检查失败', current.error || '暂时无法检查更新，请稍后重试。']
  };
  const [title, message] = messages[current.status] || messages.idle;
  $('#update-title').textContent = title;
  $('#update-message').textContent = message;
  $('#current-version').textContent = current.currentVersion || '—';
  $('#available-version').textContent = current.availableVersion || '—';
  $('#available-version-row').classList.toggle('hidden', !current.availableVersion);

  const downloading = ['downloading', 'downloaded'].includes(current.status);
  $('#update-download-progress').classList.toggle('hidden', !downloading);
  $('#update-percent').textContent = `${current.percent || 0}%`;
  $('#update-progress-bar').style.width = `${current.percent || 0}%`;
  $('#update-bytes').textContent = current.total
    ? `${formatBytes(current.transferred || 0)} / ${formatBytes(current.total)}`
    : '';

  $('#release-notes-section').classList.toggle('hidden', !current.releaseNotes);
  $('#release-notes').textContent = current.releaseNotes || '';

  const action = $('#update-action');
  const actionLabels = {
    idle: '检查更新',
    checking: '正在检查…',
    available: '下载更新',
    downloading: `正在下载 ${current.percent || 0}%`,
    downloaded: '重启并安装',
    installing: '正在启动安装程序…',
    'not-available': '再次检查',
    unsupported: '关闭',
    error: '重新检查'
  };
  action.textContent = actionLabels[current.status] || '检查更新';
  action.disabled = ['checking', 'downloading', 'installing'].includes(current.status);
  const hasUpdate = ['available', 'downloading', 'downloaded'].includes(current.status);
  $('#open-updater').classList.toggle('has-update', hasUpdate);
  $('#open-updater').textContent = hasUpdate ? '有新版本' : '检查更新';
}

function switchTab(name) {
  $$('.tab').forEach((tab) => tab.classList.toggle('active', tab.dataset.tab === name));
  $$('.panel').forEach((panel) => panel.classList.toggle('active', panel.id === `${name}-panel`));
}

function setBusy(busy) {
  state.busy = busy;
  $$('button, input').forEach((element) => { element.disabled = busy; });
  if (!busy) $('#progress-card').classList.add('hidden');
}

function renderFiles() {
  const hasFiles = state.files.length > 0;
  $('#selected-card').classList.toggle('hidden', !hasFiles);
  $('#encrypt-form').classList.toggle('hidden', !hasFiles);
  $('#drop-zone').classList.toggle('hidden', hasFiles);
  $('#file-count').textContent = String(state.files.length);
  $('#file-total').textContent = state.files.length === 1 ? fileName(state.files[0]) : '多个文件将打包进同一个保险箱';
  const list = $('#file-list');
  list.replaceChildren(...state.files.map((filePath) => {
    const item = document.createElement('li');
    const dot = document.createElement('span');
    dot.className = 'file-dot';
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = fileName(filePath);
    name.title = filePath;
    item.append(dot, name);
    return item;
  }));
}

function updateEntrySelection() {
  const checkboxes = $$('.entry-select');
  const selected = checkboxes.filter((checkbox) => checkbox.checked).length;
  checkboxes.forEach((checkbox) => {
    checkbox.closest('li')?.classList.toggle('selected', checkbox.checked);
  });
  $('#selected-entry-count').textContent = `已选择 ${selected} / ${checkboxes.length}`;
  $('#select-all-entries').checked = checkboxes.length > 0 && selected === checkboxes.length;
  $('#select-all-entries').indeterminate = selected > 0 && selected < checkboxes.length;
  $('#save-selected').disabled = state.busy || selected === 0;
}

async function loadEntryThumbnail(item, generation) {
  if (generation !== state.thumbnailGeneration || item.dataset.thumbnailState) return;
  item.dataset.thumbnailState = 'loading';
  const entryId = Number(item.dataset.entryId);
  const sessionId = state.sessionId;
  const thumbnail = item.querySelector('.entry-thumbnail');
  try {
    const response = await window.fileVault.previewEntry(sessionId, entryId);
    if (generation !== state.thumbnailGeneration || sessionId !== state.sessionId || !item.isConnected) return;
    if (!response.ok) {
      item.dataset.thumbnailState = 'unavailable';
      if (response.error.code === 'SESSION_EXPIRED') await lockCurrentSession();
      return;
    }
    const image = document.createElement('img');
    image.alt = '';
    image.decoding = 'async';
    image.onload = () => {
      if (generation !== state.thumbnailGeneration || !item.isConnected) return;
      item.classList.add('has-thumbnail');
      item.dataset.thumbnailState = 'ready';
    };
    image.onerror = () => { item.dataset.thumbnailState = 'unavailable'; };
    image.src = `data:${response.result.mimeType};base64,${response.result.data}`;
    thumbnail.append(image);
  } catch {
    if (generation === state.thumbnailGeneration) item.dataset.thumbnailState = 'unavailable';
  }
}

function renderVaultEntries() {
  state.thumbnailGeneration += 1;
  const generation = state.thumbnailGeneration;
  state.thumbnailObserver?.disconnect();
  const list = $('#vault-entry-list');
  list.replaceChildren(...state.vaultEntries.map((entry) => {
    const item = document.createElement('li');
    item.dataset.entryId = String(entry.id);
    item.tabIndex = 0;
    item.setAttribute('role', 'button');
    item.setAttribute('aria-label', canPreviewImage(entry.name) ? `全屏预览 ${entry.name}` : `查看 ${entry.name} 的详情`);
    item.classList.toggle('previewable', canPreviewImage(entry.name));
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = true;
    checkbox.className = 'entry-select';
    checkbox.dataset.index = String(entry.id);
    checkbox.setAttribute('aria-label', `选择 ${entry.name}`);
    const thumbnail = document.createElement('div');
    thumbnail.className = 'entry-thumbnail';
    const type = document.createElement('span');
    type.className = 'entry-type';
    type.textContent = fileType(entry.name).slice(0, 4);
    thumbnail.append(type);
    const copy = document.createElement('div');
    copy.className = 'entry-copy';
    const name = document.createElement('strong');
    name.textContent = entry.name;
    name.title = entry.name;
    const meta = document.createElement('span');
    meta.textContent = `${formatBytes(entry.size)} · ${formatDate(entry.mtimeMs)}`;
    copy.append(name, meta);
    const moveButton = document.createElement('button');
    moveButton.type = 'button';
    moveButton.className = 'entry-move';
    moveButton.textContent = '移出保险箱';
    moveButton.setAttribute('aria-label', `移出 ${entry.name}`);
    item.append(checkbox, thumbnail, copy, moveButton);
    return item;
  }));
  state.thumbnailObserver = new IntersectionObserver((records) => {
    records.forEach((record) => {
      if (!record.isIntersecting) return;
      state.thumbnailObserver?.unobserve(record.target);
      loadEntryThumbnail(record.target, generation);
    });
  }, { root: list, rootMargin: '180px' });
  list.querySelectorAll('li.previewable').forEach((item) => state.thumbnailObserver.observe(item));
  updateEntrySelection();
}

function updateOpenedVaultSummary() {
  const total = state.vaultEntries.reduce((sum, entry) => sum + entry.size, 0);
  $('#opened-vault-info').textContent = `${state.vaultEntries.length} 个文件 · ${formatBytes(total)}`;
}

async function lockCurrentSession() {
  const sessionId = state.sessionId;
  state.thumbnailGeneration += 1;
  state.thumbnailObserver?.disconnect();
  state.thumbnailObserver = null;
  state.sessionId = null;
  state.vaultEntries = [];
  state.pendingMoveEntryId = null;
  document.body.classList.remove('vault-open');
  $('#opened-vault').classList.remove('dragging');
  if ($('#file-detail-dialog').open) $('#file-detail-dialog').close();
  if ($('#move-entry-dialog').open) $('#move-entry-dialog').close();
  $('#opened-vault').classList.add('hidden');
  if (sessionId) await window.fileVault.lock(sessionId);
}

async function moveFilesIntoOpenedVault(paths) {
  if (state.busy || !state.sessionId || !Array.isArray(paths) || paths.length === 0) return;
  setBusy(true);
  try {
    const classified = await window.fileVault.classifyPaths(paths);
    const vaultPath = state.vaultPath?.toLocaleLowerCase();
    const includesCurrentVault = classified.files.some((filePath) => filePath.toLocaleLowerCase() === vaultPath);
    const seen = new Set();
    const files = classified.files.filter((filePath) => {
      const comparablePath = filePath.toLocaleLowerCase();
      if (comparablePath === vaultPath || seen.has(comparablePath)) return false;
      seen.add(comparablePath);
      return true;
    });
    if (classified.folders.length > 0) {
      showToast('文件夹不能移入保险箱，请打开文件夹后选择其中的文件', true);
    } else if (classified.unavailable.length > 0) {
      showToast('有项目已失效或不是普通文件，请重新选择', true);
    } else if (includesCurrentVault) {
      showToast('不能把当前保险箱移入它自己内部', true);
    }
    if (files.length === 0) return;

    const confirmed = window.confirm(
      `确定将这 ${files.length} 个文件移入保险箱，并在成功加入后销毁源文件吗？\n\n` +
      '此操作不可撤销。程序会尝试覆写并删除源文件，但 SSD、云盘或文件系统历史仍可能留有副本。'
    );
    if (!confirmed) return;

    const response = await window.fileVault.addFilesToVault(state.sessionId, files);
    if (!response.ok) {
      if (response.error.code === 'SESSION_EXPIRED') await lockCurrentSession();
      return showToast(response.error.message, true);
    }
    state.vaultEntries = response.result.entries;
    renderVaultEntries();
    updateOpenedVaultSummary();
    const deletion = response.result.sourceDeletion;
    if (deletion?.failed.length > 0) {
      showToast(`已向保险箱添加 ${response.result.addedCount} 个文件，但有 ${deletion.failed.length} 个源文件未能完全销毁`, true);
    } else {
      showToast(`已向保险箱添加并销毁源文件 ${response.result.addedCount} 个`);
    }
  } finally {
    setBusy(false);
    if (state.sessionId) updateEntrySelection();
  }
}

async function addFiles(paths) {
  if (!Array.isArray(paths) || paths.length === 0) return;
  const classified = await window.fileVault.classifyPaths(paths);
  const seen = new Set(state.files.map((value) => value.toLocaleLowerCase()));
  for (const filePath of classified.files) {
    if (filePath.toLowerCase().endsWith('.fva') || filePath.toLowerCase().endsWith('.fvault')) continue;
    if (!seen.has(filePath.toLocaleLowerCase())) {
      state.files.push(filePath);
      seen.add(filePath.toLocaleLowerCase());
    }
  }
  renderFiles();
  if (classified.folders.length > 0) {
    const first = fileName(classified.folders[0]);
    const subject = classified.folders.length > 1 ? `${first} 等 ${classified.folders.length} 个项目都是文件夹` : `${first} 是文件夹`;
    showToast(`${subject}，请打开文件夹后选择其中的文件（支持多选）`, true);
  } else if (classified.unavailable.length > 0) {
    showToast('有项目已失效或不是普通文件，请重新选择', true);
  } else if (classified.files.length > 0 && state.files.length === 0) {
    showToast('.fva 保险箱不能再次加入新保险箱', true);
  }
}

async function loadVault(vaultPath) {
  const lowerPath = vaultPath ? vaultPath.toLowerCase() : '';
  if (!vaultPath || (!lowerPath.endsWith('.fva') && !lowerPath.endsWith('.fvault'))) {
    showToast('请选择 .fva 保险箱文件', true);
    return;
  }
  await lockCurrentSession();
  state.vaultPath = vaultPath;
  switchTab('decrypt');
  $('#vault-picker').classList.add('hidden');
  $('#decrypt-form').classList.remove('hidden');
  $('#vault-name').textContent = fileName(vaultPath);
  $('#vault-info').textContent = '正在读取保险箱信息…';
  const result = await window.fileVault.inspectVault(vaultPath);
  if (!result.ok) {
    state.vaultPath = null;
    $('#vault-picker').classList.remove('hidden');
    $('#decrypt-form').classList.add('hidden');
    showToast(result.error.message, true);
    return;
  }
  const created = result.info.createdAt ? new Date(result.info.createdAt).toLocaleString() : '时间未知';
  $('#vault-info').textContent = `${result.info.fileCount} 个文件 · ${formatBytes(result.info.totalBytes)} · 创建于 ${created}`;
  setTimeout(() => $('#decrypt-password').focus(), 60);
}

function setupDropZone(element, handler) {
  for (const eventName of ['dragenter', 'dragover']) {
    element.addEventListener(eventName, (event) => {
      event.preventDefault();
      if (!state.busy) element.classList.add('dragging');
    });
  }
  for (const eventName of ['dragleave', 'drop']) {
    element.addEventListener(eventName, (event) => {
      event.preventDefault();
      element.classList.remove('dragging');
    });
  }
  element.addEventListener('drop', (event) => {
    if (state.busy) return;
    const paths = [...event.dataTransfer.files].map((file) => window.fileVault.getPathForFile(file)).filter(Boolean);
    Promise.resolve(handler(paths)).catch(() => showToast('无法读取拖入的项目，请改用“选择文件”', true));
  });
}

$$('.tab').forEach((tab) => tab.addEventListener('click', () => !state.busy && switchTab(tab.dataset.tab)));
$('#select-files').addEventListener('click', async () => addFiles(await window.fileVault.selectFiles()));
$('#clear-files').addEventListener('click', () => {
  state.files = [];
  $('#encrypt-form').reset();
  renderFiles();
});
$('#select-vault').addEventListener('click', async () => loadVault(await window.fileVault.selectVault()));
$('#change-vault').addEventListener('click', () => {
  state.vaultPath = null;
  $('#decrypt-form').reset();
  $('#vault-picker').classList.remove('hidden');
  $('#decrypt-form').classList.add('hidden');
});

$('#lock-vault').addEventListener('click', async () => {
  if (state.busy) return;
  await lockCurrentSession();
  $('#decrypt-form').classList.remove('hidden');
  $('#decrypt-password').value = '';
  setTimeout(() => $('#decrypt-password').focus(), 50);
});

$('#select-all-entries').addEventListener('change', (event) => {
  $$('.entry-select').forEach((checkbox) => { checkbox.checked = event.target.checked; });
  updateEntrySelection();
});

$('#vault-entry-list').addEventListener('change', (event) => {
  if (event.target.classList.contains('entry-select')) updateEntrySelection();
});

async function activateVaultEntry(entryId) {
  if (state.busy || !state.sessionId) return;
  const entry = state.vaultEntries.find((item) => item.id === entryId);
  if (!entry) return;
  if (canPreviewImage(entry.name)) {
    const response = await window.fileVault.openImageViewer(state.sessionId, entry.id);
    if (!response.ok) {
      if (response.error.code === 'SESSION_EXPIRED') await lockCurrentSession();
      showToast(response.error.message, true);
    }
    return;
  }
  $('#detail-name').textContent = entry.name;
  $('#detail-type').textContent = fileType(entry.name);
  $('#detail-size').textContent = formatBytes(entry.size);
  $('#detail-time').textContent = formatDate(entry.mtimeMs);
  $('#file-detail-dialog').showModal();
}

$('#vault-entry-list').addEventListener('click', (event) => {
  const moveButton = event.target.closest('.entry-move');
  if (moveButton) {
    const item = moveButton.closest('[data-entry-id]');
    const entry = item && state.vaultEntries.find((candidate) => candidate.id === Number(item.dataset.entryId));
    if (!entry || state.busy) return;
    state.pendingMoveEntryId = entry.id;
    $('#move-entry-name').textContent = entry.name;
    $('#move-entry-dialog').showModal();
    return;
  }
  if (event.target.closest('input, button, label')) return;
  const item = event.target.closest('[data-entry-id]');
  if (item) activateVaultEntry(Number(item.dataset.entryId));
});

$('#vault-entry-list').addEventListener('keydown', (event) => {
  if (!['Enter', ' '].includes(event.key) || event.target.closest('input, button, label')) return;
  const item = event.target.closest('[data-entry-id]');
  if (!item) return;
  event.preventDefault();
  activateVaultEntry(Number(item.dataset.entryId));
});

$('#close-details').addEventListener('click', () => $('#file-detail-dialog').close());

function closeMoveEntryDialog() {
  state.pendingMoveEntryId = null;
  if ($('#move-entry-dialog').open) $('#move-entry-dialog').close();
}

async function movePendingEntry(mode) {
  if (state.busy || !state.sessionId || state.pendingMoveEntryId === null) return;
  const entryId = state.pendingMoveEntryId;
  const entry = state.vaultEntries.find((item) => item.id === entryId);
  closeMoveEntryDialog();
  if (!entry) return showToast('找不到要移出的文件，请重新选择', true);
  setBusy(true);
  try {
    const response = await window.fileVault.moveEntry(state.sessionId, entryId, mode);
    if (response.canceled) return;
    if (!response.ok) {
      if (response.error.code === 'SESSION_EXPIRED') await lockCurrentSession();
      return showToast(response.error.message, true);
    }
    state.vaultEntries = response.result.entries;
    renderVaultEntries();
    updateOpenedVaultSummary();
    const nowEmpty = state.vaultEntries.length === 0;
    if (response.result.savedPath) {
      showToast(`已保存并移出 ${response.result.removedEntry.name}${nowEmpty ? '，保险箱现在为空' : ''}`);
      window.fileVault.showItem(response.result.savedPath);
    } else {
      showToast(`已从保险箱销毁 ${response.result.removedEntry.name}${nowEmpty ? '，保险箱现在为空' : ''}`);
    }
  } finally {
    setBusy(false);
    if (state.sessionId) updateEntrySelection();
  }
}

$('#close-move-entry').addEventListener('click', closeMoveEntryDialog);
$('#move-entry-dialog').addEventListener('close', () => { state.pendingMoveEntryId = null; });
$('#move-entry-save').addEventListener('click', () => movePendingEntry('save'));
$('#move-entry-destroy').addEventListener('click', () => movePendingEntry('destroy'));


$('#add-to-vault').addEventListener('click', async () => {
  if (state.busy || !state.sessionId) return;
  await moveFilesIntoOpenedVault(await window.fileVault.selectFiles('move'));
});

$$('.reveal').forEach((button) => button.addEventListener('click', () => {
  const input = document.getElementById(button.dataset.target);
  input.type = input.type === 'password' ? 'text' : 'password';
  button.textContent = input.type === 'password' ? '显示' : '隐藏';
}));

$('#encrypt-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (state.busy || state.files.length === 0) return;
  const password = $('#encrypt-password').value;
  if (password.length < 8) return showToast('密码至少需要 8 个字符', true);
  if (password !== $('#confirm-password').value) return showToast('两次输入的密码不一致', true);
  const destroySource = $('#destroy-source').checked;
  if (destroySource) {
    const confirmed = window.confirm(
      `确定在保险箱创建成功后销毁这 ${state.files.length} 个源文件吗？\n\n` +
      '此操作不可撤销。程序会尝试覆写并删除文件，但 SSD、云盘或文件系统历史仍可能留有副本。'
    );
    if (!confirmed) return;
  }
  setBusy(true);
  try {
    const response = await window.fileVault.encrypt(state.files, password, destroySource);
    if (response.canceled) return;
    if (!response.ok) return showToast(response.error.message, true);
    const deletion = response.result.sourceDeletion;
    if (deletion && deletion.failed.length > 0) {
      showToast(`保险箱已创建，但有 ${deletion.failed.length} 个源文件未能完全销毁`, true);
    } else if (deletion) {
      showToast(`保险箱已创建，并已销毁 ${deletion.deletedPaths.length} 个源文件`);
    } else {
      showToast(`保险箱已创建：${fileName(response.result.outputPath)}`);
    }
    window.fileVault.showItem(response.result.outputPath);
    state.files = [];
    $('#encrypt-form').reset();
    renderFiles();
  } finally {
    setBusy(false);
  }
});

$('#decrypt-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (state.busy || !state.vaultPath) return;
  const password = $('#decrypt-password').value;
  if (!password) return showToast('请输入保险箱密码', true);
  setBusy(true);
  try {
    const response = await window.fileVault.unlock(state.vaultPath, password);
    if (!response.ok) return showToast(response.error.message, true);
    state.sessionId = response.result.sessionId;
    state.vaultEntries = response.result.entries;
    $('#decrypt-password').value = '';
    $('#decrypt-form').classList.add('hidden');
    $('#opened-vault').classList.remove('hidden');
    document.body.classList.add('vault-open');
    $('#opened-vault-name').textContent = fileName(state.vaultPath);
    updateOpenedVaultSummary();
    renderVaultEntries();
    showToast('保险箱已解锁，点击文件卡片可预览或查看详情');
  } finally {
    setBusy(false);
    if (state.sessionId) updateEntrySelection();
  }
});

$('#save-selected').addEventListener('click', async () => {
  if (state.busy || !state.sessionId) return;
  const selectedIndexes = $$('.entry-select')
    .filter((checkbox) => checkbox.checked)
    .map((checkbox) => Number(checkbox.dataset.index));
  if (selectedIndexes.length === 0) return showToast('请至少选择一个要保存的文件', true);
  setBusy(true);
  try {
    const response = await window.fileVault.saveEntries(state.sessionId, selectedIndexes);
    if (response.canceled) return;
    if (!response.ok) {
      if (response.error.code === 'SESSION_EXPIRED') await lockCurrentSession();
      return showToast(response.error.message, true);
    }
    showToast(`已保存 ${response.result.fileCount} 个文件`);
    if (response.result.restoredPaths[0]) window.fileVault.showItem(response.result.restoredPaths[0]);
  } finally {
    setBusy(false);
    if (state.sessionId) updateEntrySelection();
  }
});

setupDropZone($('#drop-zone'), addFiles);
setupDropZone($('#vault-picker'), (paths) => loadVault(paths[0]));

for (const eventName of ['dragenter', 'dragover']) {
  window.addEventListener(eventName, (event) => {
    event.preventDefault();
    if (!state.busy && state.sessionId) {
      event.dataTransfer.dropEffect = 'move';
      $('#opened-vault').classList.add('dragging');
    }
  });
}
window.addEventListener('dragleave', (event) => {
  if (event.clientX <= 0 || event.clientY <= 0 || event.clientX >= window.innerWidth || event.clientY >= window.innerHeight) {
    $('#opened-vault').classList.remove('dragging');
  }
});
window.addEventListener('drop', (event) => {
  event.preventDefault();
  $('#opened-vault').classList.remove('dragging');
  if (state.busy || !state.sessionId) return;
  const paths = [...event.dataTransfer.files]
    .map((file) => window.fileVault.getPathForFile(file))
    .filter(Boolean);
  moveFilesIntoOpenedVault(paths).catch(() => showToast('无法读取拖入的项目，请改用“移入文件”', true));
});

window.fileVault.onProgress((progress) => {
  const titles = { encrypting: '正在加密文件…', destroying: '正在销毁源文件…', verifying: '正在验证密码与完整性…', updating: '正在更新保险箱…', removing: '正在移出保险箱…', restoring: '正在保存文件…', ready: '保险箱已解锁', complete: '处理完成' };
  $('#progress-card').classList.remove('hidden');
  $('#progress-title').textContent = titles[progress.phase] || '正在处理…';
  $('#progress-percent').textContent = `${progress.percent}%`;
  $('#progress-bar').style.width = `${progress.percent}%`;
  const details = {
    verifying: '验证完成前不会显示任何文件',
    destroying: '此阶段不可撤销，请不要关闭应用',
    removing: '正在重新加密保险箱，请不要移动或关闭保险箱文件',
    restoring: '正在写入所选文件，请不要关闭应用',
    updating: '正在重新认证加密，请不要移动或关闭保险箱文件'
  };
  $('#progress-detail').textContent = details[progress.phase] || '请不要关闭应用';
});

window.fileVault.onOpenVault((vaultPath) => loadVault(vaultPath));

window.fileVault.onEntriesUpdated(({ sessionId, entries }) => {
  if (sessionId !== state.sessionId || !Array.isArray(entries)) return;
  state.vaultEntries = entries;
  renderVaultEntries();
  updateOpenedVaultSummary();
});

window.fileVault.onSessionClosed((sessionId) => {
  if (sessionId === state.sessionId) lockCurrentSession();
});

$('#open-updater').addEventListener('click', async () => {
  $('#update-dialog').showModal();
  if (['idle', 'not-available', 'error'].includes(state.update.status)) {
    renderUpdateState({ status: 'checking', error: null });
    renderUpdateState(await window.fileVault.checkForUpdates());
  }
});

$('#close-updater').addEventListener('click', () => $('#update-dialog').close());

$('#update-action').addEventListener('click', async () => {
  const status = state.update.status;
  if (status === 'available') {
    renderUpdateState({ status: 'downloading', percent: 0, error: null });
    renderUpdateState(await window.fileVault.downloadUpdate());
    return;
  }
  if (status === 'downloaded') {
    renderUpdateState({ status: 'installing', error: null });
    await window.fileVault.installUpdate();
    return;
  }
  if (status === 'unsupported') {
    $('#update-dialog').close();
    return;
  }
  renderUpdateState({ status: 'checking', error: null });
  renderUpdateState(await window.fileVault.checkForUpdates());
});

window.fileVault.onUpdateState(renderUpdateState);
window.fileVault.getUpdateState().then(renderUpdateState);
