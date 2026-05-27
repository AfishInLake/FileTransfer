const namePage = document.getElementById('namePage');
const mainPage = document.getElementById('mainPage');
const nameInput = document.getElementById('nameInput');
const nameBtn = document.getElementById('nameBtn');
const uploadZone = document.getElementById('uploadZone');
const fileInput = document.getElementById('fileInput');
const progressBar = document.getElementById('progressBar');
const progressFill = document.getElementById('progressFill');
const progressLabel = document.getElementById('progressLabel');
const fileList = document.getElementById('fileList');
const deviceList = document.getElementById('deviceList');
const deviceCount = document.getElementById('deviceCount');
const refreshBtn = document.getElementById('refreshBtn');
const toast = document.getElementById('toast');
const uploadText = document.getElementById('uploadText');
const uploadHint = document.getElementById('uploadHint');

// ---- Device Identity ----
let myDeviceId = localStorage.getItem('deviceId');
if (!myDeviceId) {
  myDeviceId = crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  localStorage.setItem('deviceId', myDeviceId);
}

let myName = localStorage.getItem('deviceName') || '';
let currentMode = 'shared';
let targetDevice = null;
let devices = [];
let eventSource = null;

// ---- Name Setup ----
if (myName) {
  namePage.classList.add('hidden');
  mainPage.classList.remove('hidden');
  startApp();
} else {
  namePage.classList.remove('hidden');
  mainPage.classList.add('hidden');
}

nameBtn.addEventListener('click', () => {
  const name = nameInput.value.trim();
  if (!name) return;
  myName = name;
  localStorage.setItem('deviceName', name);
  namePage.classList.add('hidden');
  mainPage.classList.remove('hidden');
  startApp();
});

nameInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') nameBtn.click();
});

// ---- Start ----
function startApp() {
  connectSSE();
  loadFileList();
  updateUploadUI();
}

// ---- SSE ----
function connectSSE() {
  if (eventSource) eventSource.close();
  eventSource = new EventSource('/api/events?device=' + encodeURIComponent(myDeviceId) + '&name=' + encodeURIComponent(myName));

  eventSource.addEventListener('connected', (e) => {
    const data = JSON.parse(e.data);
    if (data.deviceId) myDeviceId = data.deviceId;
  });

  eventSource.addEventListener('devices', (e) => {
    try {
      const data = JSON.parse(e.data);
      devices = data.devices || [];
      renderDeviceList();
    } catch {}
  });

  eventSource.onmessage = (e) => {
    try {
      const msg = JSON.parse(e.data);
      if (msg.type === 'incoming') {
        receiveFile(msg.id, msg.name);
      } else if (msg.type === 'devices') {
        devices = msg.devices || [];
        renderDeviceList();
      }
    } catch {}
  };

  eventSource.onerror = () => {
    setTimeout(connectSSE, 3000);
  };
}

// ---- Modes ----
document.querySelectorAll('.mode-tab').forEach(tab => {
  tab.addEventListener('click', () => {
    currentMode = tab.dataset.mode;
    document.querySelectorAll('.mode-tab').forEach(t => t.classList.remove('active'));
    tab.classList.add('active');

    document.getElementById('sharedMode').classList.toggle('hidden', currentMode !== 'shared');
    document.getElementById('directMode').classList.toggle('hidden', currentMode !== 'direct');

    targetDevice = null;
    updateUploadUI();
    if (currentMode === 'shared') loadFileList();
    else renderDeviceList();
  });
});

// ---- Upload Zone ----
uploadZone.addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', () => {
  if (currentMode === 'direct' && targetDevice) {
    sendToDevice(fileInput.files);
  } else if (currentMode === 'shared') {
    uploadFiles(fileInput.files);
  }
});

uploadZone.addEventListener('dragover', (e) => {
  e.preventDefault();
  uploadZone.classList.add('dragover');
});
uploadZone.addEventListener('dragleave', () => uploadZone.classList.remove('dragover'));
uploadZone.addEventListener('drop', (e) => {
  e.preventDefault();
  uploadZone.classList.remove('dragover');
  if (!e.dataTransfer.files.length) return;
  if (currentMode === 'direct' && targetDevice) {
    sendToDevice(e.dataTransfer.files);
  } else if (currentMode === 'shared') {
    uploadFiles(e.dataTransfer.files);
  }
});

function updateUploadUI() {
  if (currentMode === 'direct') {
    if (targetDevice) {
      const d = devices.find(x => x.id === targetDevice);
      uploadText.innerHTML = '拖拽文件到此处<br>或 <span class="browse">点击浏览</span>';
      uploadHint.textContent = '发送给 ' + (d ? d.name : targetDevice);
      uploadZone.classList.add('send-target');
    } else {
      uploadText.innerHTML = '请先在左侧选择一个<br><span class="browse">在线设备</span>';
      uploadHint.textContent = '选择目标设备后可发送';
      uploadZone.classList.remove('send-target');
    }
  } else {
    uploadText.innerHTML = '拖拽文件到此处<br>或 <span class="browse">点击浏览</span>';
    uploadHint.textContent = '单文件最大 500MB';
    uploadZone.classList.remove('send-target');
  }
}

// ---- Shared Upload ----
function uploadFiles(files) {
  if (!files.length) return;
  const form = new FormData();
  for (const f of files) form.append('files', f);

  const xhr = new XMLHttpRequest();
  xhr.open('POST', '/api/upload');

  progressBar.classList.remove('hidden');
  progressFill.style.width = '0%';

  xhr.upload.onprogress = (e) => {
    if (!e.lengthComputable) return;
    const pct = Math.round((e.loaded / e.total) * 100);
    progressFill.style.width = pct + '%';
    progressLabel.textContent = '上传中 ' + pct + '%';
  };

  xhr.onload = () => {
    progressBar.classList.add('hidden');
    try {
      const res = JSON.parse(xhr.responseText);
      if (res.ok) {
        showToast('已上传 ' + res.files.length + ' 个文件', 'success');
        loadFileList();
      } else {
        showToast('上传失败', 'error');
      }
    } catch {
      if (xhr.status === 413) showToast('文件过大，单文件最大 500MB', 'error');
      else showToast('上传失败', 'error');
    }
  };

  xhr.onerror = () => {
    progressBar.classList.add('hidden');
    showToast('网络错误', 'error');
  };

  xhr.send(form);
  fileInput.value = '';
}

// ---- Direct Send ----
function sendToDevice(files) {
  if (!files.length || !targetDevice) return;
  const form = new FormData();
  for (const f of files) form.append('files', f);

  const xhr = new XMLHttpRequest();
  const url = '/api/send?target=' + encodeURIComponent(targetDevice) +
    '&from=' + encodeURIComponent(myDeviceId) +
    '&fromName=' + encodeURIComponent(myName);
  xhr.open('POST', url);

  progressBar.classList.remove('hidden');
  progressFill.style.width = '0%';

  xhr.upload.onprogress = (e) => {
    if (!e.lengthComputable) return;
    const pct = Math.round((e.loaded / e.total) * 100);
    progressFill.style.width = pct + '%';
    progressLabel.textContent = '发送中 ' + pct + '%';
  };

  xhr.onload = () => {
    progressBar.classList.add('hidden');
    try {
      const res = JSON.parse(xhr.responseText);
      if (res.ok) {
        showToast('已发送 ' + res.results.length + ' 个文件', 'success');
        targetDevice = null;
        updateUploadUI();
        renderDeviceList();
      } else {
        showToast('发送失败', 'error');
      }
    } catch {
      if (xhr.status === 404) showToast('目标设备不在线', 'error');
      else showToast('发送失败', 'error');
    }
  };

  xhr.onerror = () => {
    progressBar.classList.add('hidden');
    showToast('网络错误', 'error');
  };

  xhr.send(form);
  fileInput.value = '';
}

// ---- Receive File (auto-download) ----
function receiveFile(id, name) {
  const a = document.createElement('a');
  a.href = '/api/inbox/' + encodeURIComponent(id);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  showToast('已接收 ' + name, 'success');
}

// ---- File List (shared mode) ----
async function loadFileList() {
  try {
    const res = await fetch('/api/files');
    const files = await res.json();
    renderFiles(files);
  } catch {
    fileList.innerHTML = '<div class="empty-state"><p>加载失败</p></div>';
  }
}

function formatSize(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  return (bytes / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
}

function formatTime(t) {
  const d = new Date(t);
  return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
}

function getDateLabel(dateStr) {
  const now = new Date();
  const d = new Date(dateStr);
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const yesterday = new Date(today.getTime() - 86400000);
  const target = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  if (target.getTime() === today.getTime()) return '今天';
  if (target.getTime() === yesterday.getTime()) return '昨天';
  return d.toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' });
}

function fileIcon(name) {
  const ext = name.split('.').pop().toLowerCase();
  const map = {
    pdf: '📄', doc: '📝', docx: '📝', xls: '📊', xlsx: '📊',
    ppt: '📽️', pptx: '📽️',
    jpg: '🖼️', jpeg: '🖼️', png: '🖼️', gif: '🖼️', svg: '🖼️', webp: '🖼️',
    mp4: '🎬', avi: '🎬', mov: '🎬', mkv: '🎬',
    mp3: '🎵', wav: '🎵', flac: '🎵',
    zip: '📦', rar: '📦', '7z': '📦', tar: '📦', gz: '📦',
    txt: '📃', md: '📃', json: '📃', xml: '📃',
    html: '🌐', css: '🎨', js: '⚡', py: '🐍', go: '🔷',
  };
  return map[ext] || '📎';
}

function renderFiles(files) {
  if (!files.length) {
    fileList.innerHTML = '<div class="empty-state"><svg width="40" height="40" viewBox="0 0 40 40" fill="none" stroke="currentColor" stroke-width="2"><path d="M34 13v18a4 4 0 01-4 4H10a4 4 0 01-4-4V9a4 4 0 014-4h15l9 8z"/></svg><p>还没有上传文件</p></div>';
    return;
  }

  const groups = {};
  files.forEach(f => {
    const key = getDateLabel(f.modTime);
    if (!groups[key]) groups[key] = [];
    groups[key].push(f);
  });

  let html = '';
  for (const [label, items] of Object.entries(groups)) {
    html += '<div class="date-group"><div class="date-label">' + label + '</div><div class="file-list">';
    items.forEach(f => {
      html += '<div class="file-item">'
        + '<div class="file-icon">' + fileIcon(f.name) + '</div>'
        + '<div class="file-info">'
        + '<div class="file-name" title="' + escapeHtml(f.name) + '">' + escapeHtml(f.name) + '</div>'
        + '<div class="file-meta">' + formatSize(f.size) + ' · ' + formatTime(f.modTime) + '</div>'
        + '</div>'
        + '<button class="download-btn" onclick="downloadFile(\'' + escapeAttr(f.name) + '\')" title="下载">'
        + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4M7 10l5 5 5-5M12 15V3"/></svg>'
        + '</button>'
        + '</div>';
    });
    html += '</div></div>';
  }
  fileList.innerHTML = html;
}

// ---- Device List (direct mode) ----
function renderDeviceList() {
  deviceCount.textContent = devices.length + ' 在线';

  if (!devices.length) {
    deviceList.innerHTML = '<div class="empty-state"><svg width="40" height="40" viewBox="0 0 40 40" fill="none" stroke="currentColor" stroke-width="2"><rect x="4" y="8" width="32" height="24" rx="2"/><path d="M12 8V4a2 2 0 012-2h12a2 2 0 012 2v4"/></svg><p>没有在线设备</p></div>';
    return;
  }

  let html = '<div class="device-list">';
  devices.forEach(d => {
    const isSelf = d.id === myDeviceId;
    const isTarget = d.id === targetDevice;
    html += '<div class="device-item' + (isTarget ? ' send-target' : '') + '" onclick="selectDevice(\'' + escapeAttr(d.id) + '\')" style="cursor:pointer">'
      + '<div class="device-icon' + (isSelf ? ' self' : '') + '">' + (isSelf ? '⭐' : '💻') + '</div>'
      + '<div class="device-info">'
      + '<div class="device-name">' + escapeHtml(d.name) + (isSelf ? ' (本机)' : '') + '</div>'
      + '<div class="device-meta">' + (isSelf ? '当前设备' : '点击选择发送目标') + '</div>'
      + '</div>';
    if (!isSelf) {
      html += '<button class="send-btn" title="发送文件"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 2L11 13M22 2l-7 20-4-9-9-4 20-7z"/></svg></button>';
    }
    html += '</div>';
  });
  html += '</div>';
  deviceList.innerHTML = html;
}

function selectDevice(id) {
  if (id === myDeviceId) return;
  targetDevice = id;
  updateUploadUI();
  renderDeviceList();
}

// ---- Utilities ----
function escapeHtml(s) {
  const d = document.createElement('div');
  d.textContent = s;
  return d.innerHTML;
}

function escapeAttr(s) {
  return s.replace(/'/g, "\\'").replace(/"/g, '\\"');
}

function downloadFile(name) {
  const a = document.createElement('a');
  a.href = '/api/download/' + encodeURIComponent(name);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
}

// ---- Toast ----
let toastTimer;
function showToast(msg, type) {
  clearTimeout(toastTimer);
  toast.textContent = msg;
  toast.className = 'toast ' + type + ' show';
  toastTimer = setTimeout(() => { toast.classList.add('hidden'); }, 2500);
}

// ---- Refresh ----
refreshBtn.addEventListener('click', () => {
  if (currentMode === 'shared') loadFileList();
  else renderDeviceList();
});
