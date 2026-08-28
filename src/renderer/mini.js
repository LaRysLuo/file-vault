'use strict';

const box = document.querySelector('#floating-vault');
const count = document.querySelector('#file-count');
const status = document.querySelector('#status');
const progress = document.querySelector('#progress');
let currentState = { available: false, fileCount: 0 };
let pointer = null;
let statusTimer = null;

function render(state) {
  currentState = { ...currentState, ...state };
  count.textContent = currentState.fileCount > 999 ? '999+' : String(currentState.fileCount || 0);
  count.title = `${currentState.fileCount || 0} 个文件`;
  status.textContent = currentState.status || (currentState.available ? '拖入文件' : '保险箱已锁定');
  box.classList.toggle('busy', currentState.busy === true);
  box.classList.toggle('error', currentState.error === true);
  progress.style.setProperty('--progress', `${currentState.percent || 0}%`);
  box.setAttribute('aria-label', `${currentState.vaultName || '文件保险箱'}，${currentState.fileCount || 0} 个文件；点击打开，按住拖动位置`);
}

function showTemporaryStatus(message, error = false) {
  clearTimeout(statusTimer);
  render({ status: message, error });
  statusTimer = setTimeout(() => render({ status: '拖入文件', error: false, percent: 0 }), 3200);
}

box.addEventListener('pointerdown', (event) => {
  if (event.button !== 0 || currentState.busy) return;
  pointer = {
    id: event.pointerId,
    offsetX: event.clientX,
    offsetY: event.clientY,
    startX: event.screenX,
    startY: event.screenY,
    moved: false
  };
  box.setPointerCapture(event.pointerId);
  box.classList.add('pointer-down');
});

box.addEventListener('pointermove', (event) => {
  if (!pointer || event.pointerId !== pointer.id) return;
  const distance = Math.hypot(event.screenX - pointer.startX, event.screenY - pointer.startY);
  if (distance >= 4) pointer.moved = true;
  if (pointer.moved) window.miniVault.move(event.screenX - pointer.offsetX, event.screenY - pointer.offsetY);
});

box.addEventListener('pointerup', (event) => {
  if (!pointer || event.pointerId !== pointer.id) return;
  const moved = pointer.moved;
  pointer = null;
  box.classList.remove('pointer-down');
  if (!moved) window.miniVault.restore();
});

box.addEventListener('pointercancel', () => {
  pointer = null;
  box.classList.remove('pointer-down');
});

for (const eventName of ['dragenter', 'dragover']) {
  window.addEventListener(eventName, (event) => {
    event.preventDefault();
    if (currentState.busy) return;
    event.dataTransfer.dropEffect = 'move';
    box.classList.add('dragging-file');
    status.textContent = '松开即可移入';
  });
}

window.addEventListener('dragleave', (event) => {
  if (event.clientX <= 0 || event.clientY <= 0 || event.clientX >= window.innerWidth || event.clientY >= window.innerHeight) {
    box.classList.remove('dragging-file');
    status.textContent = '拖入文件';
  }
});

window.addEventListener('drop', async (event) => {
  event.preventDefault();
  box.classList.remove('dragging-file');
  if (currentState.busy) return;
  const seen = new Set();
  const paths = [...event.dataTransfer.files]
    .map((file) => window.miniVault.getPathForFile(file))
    .filter((filePath) => {
      const comparablePath = filePath?.toLocaleLowerCase();
      if (!comparablePath || seen.has(comparablePath)) return false;
      seen.add(comparablePath);
      return true;
    });
  if (paths.length === 0) return showTemporaryStatus('未读取到文件', true);
  let response;
  try {
    response = await window.miniVault.addFiles(paths);
  } catch {
    return showTemporaryStatus('移入失败，请重试', true);
  }
  if (response.canceled) return render({ status: '拖入文件', error: false, percent: 0 });
  if (!response.ok) return showTemporaryStatus(response.error?.message || '移入失败', true);
  render({ fileCount: response.result.fileCount });
  showTemporaryStatus(response.result.failedCount > 0 ? `${response.result.failedCount} 个源文件未销毁` : `已移入 ${response.result.addedCount} 个文件`, response.result.failedCount > 0);
});

window.miniVault.onState(render);
window.miniVault.getState().then((response) => {
  if (response.ok) render(response.state);
});
