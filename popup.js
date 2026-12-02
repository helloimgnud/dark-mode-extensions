const $ = (id) => document.getElementById(id);
const DEFAULTS = { enabled: true, pureWhite: false, oled: false, canvasAll: false };

let tab = null;
let status = null;
let settings = { ...DEFAULTS };
let sites = {};

async function init() {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const data = await chrome.storage.local.get(['settings', 'sites']);
  settings = { ...DEFAULTS, ...(data.settings || {}) };
  sites = data.sites || {};

  $('enabled').checked = settings.enabled;
  $('pureWhite').checked = settings.pureWhite;
  $('oled').checked = settings.oled;
  $('canvasAll').checked = settings.canvasAll;

  for (const id of ['enabled', 'pureWhite', 'oled', 'canvasAll']) {
    $(id).addEventListener('change', async () => {
      settings[id] = $(id).checked;
      await chrome.storage.local.set({ settings });
      refreshSoon();
    });
  }

  $('mode').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-mode]');
    if (!btn || !status) return;
    const mode = btn.dataset.mode;
    if (mode === 'auto') delete sites[status.site];
    else sites[status.site] = mode;
    await chrome.storage.local.set({ sites });
    refreshSoon();
  });

  $('inject').addEventListener('click', async () => {
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, files: ['content.js'] });
      setTimeout(refresh, 900);
    } catch (err) {
      $('status').textContent = 'Không chạy được trên trang này: ' + err.message;
    }
  });

  await refresh();
}

function refreshSoon() {
  setTimeout(refresh, 300);
}

async function refresh() {
  status = null;
  try {
    status = await chrome.tabs.sendMessage(tab.id, { type: 'smart-dark:status' }, { frameId: 0 });
  } catch { /* content script chưa chạy */ }
  render();
}

function render() {
  const seg = $('mode');
  const url = (tab && tab.url) || '';

  if (!status) {
    $('host').textContent = url ? safeHost(url) : '—';
    $('score').textContent = '';
    seg.classList.add('disabled');
    const injectable = /^(https?|file):/.test(url);
    $('inject').hidden = !injectable;
    $('status').textContent = injectable
      ? 'Extension chưa chạy trên tab này (tab mở trước khi cài). Bấm nút dưới hoặc tải lại trang.'
      : 'Chrome không cho phép extension chạy trên trang này.';
    return;
  }

  $('inject').hidden = true;
  seg.classList.remove('disabled');
  $('host').textContent = status.site;

  const mode = sites[status.site] || 'auto';
  for (const b of seg.querySelectorAll('button')) b.classList.toggle('active', b.dataset.mode === mode);

  let text;
  switch (status.state) {
    case 'applied':
      text = status.mode === 'on' ? '● Đang ép nền tối (chế độ Luôn tối)' : '● Trang nền sáng → đã chuyển sang nền tối';
      break;
    case 'native-dark':
      text = '○ Trang vốn đã tối → giữ nguyên, không chỉnh sửa';
      break;
    case 'off':
      text = !status.enabled ? '○ Extension đang tắt' : '○ Đã tắt cho trang này';
      break;
    default:
      text = 'Đang nhận diện…';
  }
  $('status').textContent = text;
  $('score').textContent = typeof status.score === 'number'
    ? `Độ chói nền gốc đo được: ${Math.round(status.score * 100)}%`
    : '';
}

function safeHost(url) {
  try { return new URL(url).hostname || url; } catch { return url; }
}

init();
