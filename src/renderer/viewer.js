'use strict';

const image = document.querySelector('#image');
const status = document.querySelector('#status');
const previous = document.querySelector('#previous');
const next = document.querySelector('#next');
const name = document.querySelector('#name');
const count = document.querySelector('#count');
let busy = false;
let requestToken = 0;

async function display(request) {
  if (busy) return;
  busy = true;
  const token = ++requestToken;
  previous.disabled = true;
  next.disabled = true;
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
  }
});

display(() => window.vaultViewer.getCurrent());
