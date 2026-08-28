'use strict';

const image = document.querySelector('#image');
const canvas = document.querySelector('.canvas');
const status = document.querySelector('#status');
const previous = document.querySelector('#previous');
const next = document.querySelector('#next');
const name = document.querySelector('#name');
const count = document.querySelector('#count');
const zoomReset = document.querySelector('#zoom-reset');
let busy = false;
let requestToken = 0;
let zoom = 1;
let panX = 0;
let panY = 0;
let panGesture = null;
const MIN_ZOOM = 1;
const MAX_ZOOM = 8;

function clamp(value, minimum, maximum) {
  return Math.max(minimum, Math.min(maximum, value));
}

function clampPan() {
  if (zoom <= MIN_ZOOM || image.classList.contains('hidden')) {
    panX = 0;
    panY = 0;
    return;
  }
  const maxX = Math.max(0, ((image.clientWidth * zoom) - canvas.clientWidth) / 2);
  const maxY = Math.max(0, ((image.clientHeight * zoom) - canvas.clientHeight) / 2);
  panX = clamp(panX, -maxX, maxX);
  panY = clamp(panY, -maxY, maxY);
}

function renderTransform() {
  clampPan();
  image.style.setProperty('--zoom', zoom.toFixed(4));
  image.style.setProperty('--pan-x', `${panX.toFixed(2)}px`);
  image.style.setProperty('--pan-y', `${panY.toFixed(2)}px`);
  zoomReset.textContent = `${Math.round(zoom * 100)}%`;
  canvas.classList.toggle('zoomed', zoom > MIN_ZOOM);
  if (zoom <= MIN_ZOOM) canvas.classList.remove('panning');
}

function resetTransform() {
  zoom = MIN_ZOOM;
  panX = 0;
  panY = 0;
  panGesture = null;
  renderTransform();
}

function setZoom(nextZoom, clientX, clientY) {
  const boundedZoom = clamp(nextZoom, MIN_ZOOM, MAX_ZOOM);
  if (boundedZoom === zoom) return;
  const rect = canvas.getBoundingClientRect();
  const pointerX = clientX - rect.left - (rect.width / 2);
  const pointerY = clientY - rect.top - (rect.height / 2);
  const imageX = (pointerX - panX) / zoom;
  const imageY = (pointerY - panY) / zoom;
  panX = pointerX - (imageX * boundedZoom);
  panY = pointerY - (imageY * boundedZoom);
  zoom = boundedZoom;
  renderTransform();
}

function zoomAtCenter(factor) {
  const rect = canvas.getBoundingClientRect();
  setZoom(zoom * factor, rect.left + (rect.width / 2), rect.top + (rect.height / 2));
}

async function display(request) {
  if (busy) return;
  busy = true;
  const token = ++requestToken;
  previous.disabled = true;
  next.disabled = true;
  resetTransform();
  image.src = '';
  image.classList.add('hidden');
  status.textContent = '正在安全读取图片…';
  status.classList.remove('hidden');
  try {
    const response = await request();
    if (token !== requestToken) return;
    if (!response.ok) {
      status.textContent = response.error.message;
      return;
    }
    const item = response.result;
    name.textContent = item.name;
    count.textContent = `${item.position + 1} / ${item.count}`;
    previous.disabled = !item.hasPrevious;
    next.disabled = !item.hasNext;
    image.onload = () => {
      if (token !== requestToken) return;
      status.classList.add('hidden');
      image.classList.remove('hidden');
      resetTransform();
    };
    image.onerror = () => {
      if (token !== requestToken) return;
      status.textContent = '图片解码失败，请保存后使用系统查看器打开';
      status.classList.remove('hidden');
      image.classList.add('hidden');
    };
    image.src = `data:${item.mimeType};base64,${item.data}`;
  } finally {
    busy = false;
  }
}

previous.addEventListener('click', () => display(() => window.vaultViewer.navigate(-1)));
next.addEventListener('click', () => display(() => window.vaultViewer.navigate(1)));
document.querySelector('#close').addEventListener('click', () => window.vaultViewer.close());
zoomReset.addEventListener('click', resetTransform);

canvas.addEventListener('wheel', (event) => {
  if (image.classList.contains('hidden')) return;
  event.preventDefault();
  const factor = Math.exp(-event.deltaY * 0.0015);
  setZoom(zoom * factor, event.clientX, event.clientY);
}, { passive: false });

canvas.addEventListener('dblclick', (event) => {
  if (image.classList.contains('hidden')) return;
  event.preventDefault();
  resetTransform();
});

canvas.addEventListener('pointerdown', (event) => {
  if (event.button !== 0 || zoom <= MIN_ZOOM || image.classList.contains('hidden')) return;
  panGesture = { id: event.pointerId, startX: event.clientX, startY: event.clientY, panX, panY };
  canvas.setPointerCapture(event.pointerId);
  canvas.classList.add('panning');
  event.preventDefault();
});

canvas.addEventListener('pointermove', (event) => {
  if (!panGesture || event.pointerId !== panGesture.id) return;
  panX = panGesture.panX + event.clientX - panGesture.startX;
  panY = panGesture.panY + event.clientY - panGesture.startY;
  renderTransform();
});

function finishPan(event) {
  if (!panGesture || event.pointerId !== panGesture.id) return;
  panGesture = null;
  canvas.classList.remove('panning');
}

canvas.addEventListener('pointerup', finishPan);
canvas.addEventListener('pointercancel', finishPan);
window.addEventListener('resize', renderTransform);

window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    event.preventDefault();
    window.vaultViewer.close();
  } else if (event.key === 'ArrowLeft' && !previous.disabled) {
    event.preventDefault();
    display(() => window.vaultViewer.navigate(-1));
  } else if (event.key === 'ArrowRight' && !next.disabled) {
    event.preventDefault();
    display(() => window.vaultViewer.navigate(1));
  } else if (event.key === '0') {
    event.preventDefault();
    resetTransform();
  } else if (event.key === '+' || event.key === '=') {
    event.preventDefault();
    zoomAtCenter(1.25);
  } else if (event.key === '-') {
    event.preventDefault();
    zoomAtCenter(0.8);
  }
});

display(() => window.vaultViewer.getCurrent());
