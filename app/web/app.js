'use strict';

// Room this page is locked to: '' (free choice), 'all', or a room id (from /r/{room}).
const LOCKED = document.querySelector('meta[name="announcer-room"]').content;

const $ = (sel) => document.querySelector(sel);
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};

const store = {
  get(key) { try { return localStorage.getItem(key); } catch { return null; } },
  set(key, value) { try { localStorage.setItem(key, value); } catch { /* private mode */ } },
};

const state = {
  token: store.get('announcer.token') || '',
  rooms: [],
  selected: new Set((store.get('announcer.selected') || '').split(',').filter(Boolean)),
  mode: 'now',
  clips: [],
  boards: { boards: [] },
  live: null,
  recording: null,
  recorded: null,
};

// --- helpers -------------------------------------------------------------------

let toastTimer;
function toast(text, ms = 3500) {
  const t = $('#toast');
  t.textContent = text;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}

async function api(path, { method = 'GET', json, form } = {}) {
  const headers = {};
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  let body;
  if (json !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
  if (form) body = form;
  const res = await fetch(path, { method, headers, body });
  if (res.status === 401) { openSettings(); throw new Error('Token required'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(typeof data.detail === 'string' ? data.detail : res.statusText);
  return data;
}

function roomName(id) {
  const room = state.rooms.find((r) => r.id === id);
  return room ? room.name : id;
}

// What the current action targets: 'all' or a list of room ids.
function targets() {
  if (LOCKED) return LOCKED === 'all' ? 'all' : [LOCKED];
  const ids = state.rooms.map((r) => r.id).filter((id) => state.selected.has(id));
  if (!ids.length) return null;
  return ids.length === state.rooms.length ? 'all' : ids;
}

function targetsParam(t) { return t === 'all' ? 'all' : t.join(','); }

function targetNames(t) {
  return t === 'all' ? state.rooms.map((r) => r.name).join(', ') || 'All rooms' : t.map(roomName).join(', ');
}

function requireTargets() {
  const t = targets();
  if (!t) toast('Pick at least one room');
  return t;
}

function report(results, verb = 'Playing') {
  const entries = Object.entries(results || {});
  const failed = entries.filter(([, r]) => !r.ok);
  if (!failed.length) { toast(`${verb} → ${entries.map(([id]) => roomName(id)).join(', ')}`); return; }
  toast(entries.map(([id, r]) => `${roomName(id)} ${r.ok ? '✓' : `✗ ${r.error}`}`).join(' · '), 6000);
}

function label(clipId) { return clipId.replace(/-/g, ' '); }

function askText(labelText, value = '') {
  const dlg = $('#prompt');
  $('#prompt-label').textContent = labelText;
  $('#prompt-input').value = value;
  return new Promise((resolve) => {
    dlg.addEventListener('close', () => {
      resolve(dlg.returnValue === 'ok' ? $('#prompt-input').value.trim() || null : null);
    }, { once: true });
    dlg.showModal();
  });
}

// --- rooms ---------------------------------------------------------------------

async function loadRooms() {
  try {
    state.rooms = await api('/api/rooms');
  } catch (e) {
    toast(`Rooms: ${e.message}`);
    return;
  }
  if (!state.selected.size) state.rooms.forEach((r) => state.selected.add(r.id));
  renderRooms();
  fillUrlRoomSelect();
  renderClips();
  const t = targets();
  const first = state.rooms.find((r) => r.ok && (t === 'all' || (t && t.includes(r.id))));
  if (first && typeof first.volume === 'number') setVolumeUi(first.volume);
}

function renderRooms() {
  const box = $('#rooms');
  box.replaceChildren();
  const locked = Boolean(state.live);
  if (LOCKED) {
    box.append(el('span', { className: 'locked', textContent: `→ ${LOCKED === 'all' ? 'All rooms' : roomName(LOCKED)}` }));
    return;
  }
  const allOn = state.rooms.length > 0 && state.rooms.every((r) => state.selected.has(r.id));
  const all = el('button', { textContent: 'All', disabled: locked });
  all.setAttribute('aria-pressed', String(allOn));
  all.onclick = () => {
    state.rooms.forEach((r) => (allOn ? state.selected.delete(r.id) : state.selected.add(r.id)));
    saveSelection();
  };
  box.append(all);
  for (const room of state.rooms) {
    const dot = el('span', { className: `dot ${room.ok ? 'ok' : 'err'}`, title: room.ok ? room.state : room.error });
    const chip = el('button', { disabled: locked }, dot, room.name);
    chip.setAttribute('aria-pressed', String(state.selected.has(room.id)));
    chip.onclick = () => {
      if (state.selected.has(room.id)) state.selected.delete(room.id); else state.selected.add(room.id);
      saveSelection();
    };
    box.append(chip);
  }
}

function saveSelection() {
  store.set('announcer.selected', [...state.selected].join(','));
  renderRooms();
}

// --- clips and boards ------------------------------------------------------------

const EMOJI_PICKS = ['🔔', '📢', '🍽️', '🚗', '🛏️', '🎉', '⚠️', '🐶', '🧺', '📦', '🚿', '👋'];

async function loadLibrary() {
  try {
    [state.clips, state.boards] = await Promise.all([api('/api/clips'), api('/api/boards')]);
  } catch (e) {
    toast(`Library: ${e.message}`);
    return;
  }
  renderBoards();
  renderClips();
  fillBoardSelect();
}

async function saveBoards() {
  try {
    state.boards = await api('/api/boards', { method: 'PUT', json: state.boards });
  } catch (e) { toast(e.message); }
  renderBoards();
  fillBoardSelect();
}

function renderBoards() {
  const box = $('#boards');
  box.replaceChildren();
  const known = new Set(state.clips.map((c) => c.id));
  state.boards.boards.forEach((board, boardIndex) => {
    const head = el('h2', {},
      el('span', { textContent: board.name }),
      el('span', { className: 'row edit-only' },
        el('button', { className: 'small', textContent: '+ Clips', onclick: () => openPicker(boardIndex) }),
        el('button', { className: 'icon', textContent: '✎', title: 'Rename board', onclick: () => renameBoard(boardIndex) }),
        el('button', { className: 'icon', textContent: '🗑', title: 'Delete board (clips are kept)', onclick: (e) => deleteBoard(boardIndex, e.currentTarget) })));
    const grid = el('div', { className: 'grid' });
    board.clips.forEach((button, buttonIndex) => {
      if (known.has(button.clip)) grid.append(padButton(button, boardIndex, buttonIndex));
    });
    if (!grid.children.length) {
      grid.append(el('span', { className: 'empty', textContent: 'No buttons yet. Tap ✏️ Edit, then + Clips.' }));
    }
    box.append(el('section', {}, head, grid));
  });
  if (!state.boards.boards.length) {
    box.append(el('section', {}, el('span', { className: 'empty', textContent: 'No boards yet. Tap ✏️ Edit, then + New board.' })));
  }
}

function padButton(button, boardIndex, buttonIndex) {
  const pad = el('button', { className: 'pad' });
  if (button.emoji) pad.append(el('span', { className: 'emoji', textContent: button.emoji }));
  pad.append(el('span', { className: 'text', textContent: button.label || label(button.clip) }));
  pad.onclick = () => {
    if (document.body.classList.contains('editing')) editButton(boardIndex, buttonIndex);
    else playClip(button.clip);
  };
  return pad;
}

function openPicker(boardIndex) {
  const board = state.boards.boards[boardIndex];
  const onBoard = new Set(board.clips.map((b) => b.clip));
  $('#picker-board').textContent = board.name;
  const list = $('#picker-list');
  list.replaceChildren(...state.clips.map((clip) => el('label', {},
    el('input', { type: 'checkbox', value: clip.id, checked: false }),
    el('span', { textContent: label(clip.id) }),
    onBoard.has(clip.id) ? el('span', { className: 'muted', textContent: '(on board)' }) : '')));
  if (!state.clips.length) list.append(el('p', { className: 'empty', textContent: 'No clips yet. Record or upload one first.' }));
  const dlg = $('#picker');
  dlg.addEventListener('close', () => {
    if (dlg.returnValue !== 'ok') return;
    const picked = [...list.querySelectorAll('input:checked')].map((i) => ({ clip: i.value }));
    if (!picked.length) return;
    board.clips.push(...picked);
    saveBoards();
  }, { once: true });
  dlg.showModal();
}

function editButton(boardIndex, buttonIndex) {
  const board = state.boards.boards[boardIndex];
  const button = board.clips[buttonIndex];
  $('#be-clip').textContent = button.clip;
  $('#be-emoji').value = button.emoji || '';
  $('#be-label').value = button.label || '';
  $('#be-picks').replaceChildren(...EMOJI_PICKS.map((emoji) => el('button', {
    type: 'button', textContent: emoji, onclick: () => { $('#be-emoji').value = emoji; },
  })));
  const dlg = $('#button-editor');
  dlg.addEventListener('close', () => {
    const action = dlg.returnValue;
    if (action === 'cancel' || !action) return;
    if (action === 'remove') board.clips.splice(buttonIndex, 1);
    else {
      button.emoji = $('#be-emoji').value.trim() || undefined;
      button.label = $('#be-label').value.trim() || undefined;
      const to = buttonIndex + (action === 'left' ? -1 : action === 'right' ? 1 : 0);
      if (to !== buttonIndex && to >= 0 && to < board.clips.length) {
        board.clips.splice(buttonIndex, 1);
        board.clips.splice(to, 0, button);
      }
    }
    saveBoards();
  }, { once: true });
  dlg.showModal();
}

async function playClip(clip) {
  const t = requireTargets();
  if (!t) return;
  try {
    const res = await api('/api/play', { method: 'POST', json: { clip, rooms: t, mode: state.mode } });
    report(res.rooms, state.mode === 'queue' ? 'Queued' : 'Playing');
  } catch (e) { toast(e.message); }
}

async function renameBoard(index) {
  const name = await askText('Board name', state.boards.boards[index].name);
  if (!name) return;
  state.boards.boards[index].name = name;
  await saveBoards();
}

function armed(button, run) {
  // Two taps to confirm a destructive action, without a blocking dialog.
  if (button.dataset.armed) { run(); return; }
  const original = button.textContent;
  button.dataset.armed = '1';
  button.textContent = 'Sure?';
  setTimeout(() => { delete button.dataset.armed; button.textContent = original; }, 3000);
}

function deleteBoard(index, button) {
  armed(button, () => { state.boards.boards.splice(index, 1); saveBoards(); });
}

async function newBoard() {
  const name = await askText('New board name');
  if (!name) return;
  state.boards.boards.push({ name, clips: [] });
  await saveBoards();
}

// --- all clips page --------------------------------------------------------------

function urlRoom() {
  if (LOCKED) return LOCKED;
  return $('#url-room').value || 'all';
}

function triggerUrl(clipId) {
  const params = new URLSearchParams();
  if ($('#url-token').checked && state.token) params.set('token', state.token);
  const query = params.toString();
  return `${location.origin}/t/${urlRoom()}/${encodeURIComponent(clipId)}${query ? `?${query}` : ''}`;
}

function fillUrlRoomSelect() {
  const sel = $('#url-room');
  const current = sel.value || (LOCKED || 'all');
  const options = [['all', 'All rooms'], ...state.rooms.map((r) => [r.id, r.name])];
  sel.replaceChildren(...options.map(([value, text]) => el('option', { value, textContent: text })));
  sel.value = options.some(([v]) => v === current) ? current : 'all';
  sel.disabled = Boolean(LOCKED);
}

function renderClips() {
  const list = $('#clip-list');
  list.replaceChildren();
  const onBoards = {};
  state.boards.boards.forEach((b) => b.clips.forEach((btn) => { (onBoards[btn.clip] ||= new Set()).add(b.name); }));
  for (const clip of state.clips) {
    const url = triggerUrl(clip.id);
    const urlInput = el('input', { value: url, readOnly: true, onfocus: (e) => e.target.select() });
    const boards = onBoards[clip.id] ? [...onBoards[clip.id]].join(', ') : 'not on a board';
    const del = el('button', { className: 'small danger', textContent: '🗑', title: 'Delete clip' });
    del.onclick = () => armed(del, () => deleteClip(clip.id));
    list.append(el('div', { className: 'clip-row' },
      el('div', {},
        el('div', { className: 'name', textContent: label(clip.id) }),
        el('div', { className: 'meta', textContent: `${clip.file} · ${formatSize(clip.size)} · ${boards}` })),
      el('div', { className: 'row' },
        el('button', { className: 'small', textContent: '▶', title: 'Play to the selected rooms', onclick: () => playClip(clip.id) }),
        del),
      el('div', { className: 'url' }, urlInput,
        el('button', { className: 'small', textContent: 'Copy', onclick: () => copyText(url) }))));
  }
  if (!state.clips.length) list.append(el('p', { className: 'empty', textContent: 'No clips yet. Record one on the Talk page or upload one.' }));
  renderHaExample();
}

function renderHaExample() {
  const sample = state.clips[0] ? state.clips[0].id : 'doorbell';
  const token = $('#url-token').checked && state.token ? `?token=${encodeURIComponent(state.token)}` : '';
  $('#ha-example').textContent = `# configuration.yaml
rest_command:
  announce:
    url: "${location.origin}/t/{{ rooms | default('all') }}/{{ clip }}${token}"

# in an automation or script:
action: rest_command.announce
data:
  clip: ${sample}
  rooms: ${urlRoom()}`;
}

function formatSize(bytes) {
  return bytes > 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('Copied');
  } catch {
    toast('Copy failed: select the URL and copy it by hand');
  }
}

async function deleteClip(clipId) {
  try {
    await api(`/api/clips/${encodeURIComponent(clipId)}`, { method: 'DELETE' });
    await loadLibrary();
  } catch (e) { toast(e.message); }
}

async function uploadFile(file) {
  const form = new FormData();
  form.append('file', file, file.name);
  try {
    const clip = await api('/api/clips', { method: 'POST', form });
    toast(`Saved “${label(clip.id)}”`);
    await loadLibrary();
  } catch (e) { toast(e.message); }
}

function fillBoardSelect() {
  const sel = $('#rec-board');
  const current = sel.value;
  sel.replaceChildren(el('option', { value: '', textContent: 'No board' }),
    ...state.boards.boards.map((b) => el('option', { value: b.name, textContent: b.name })));
  sel.value = current;
}

// --- pages -----------------------------------------------------------------------

const PAGES = { '#/': 'main', '': 'main', '#/boards': 'boards', '#/clips': 'clips' };

function showPage() {
  const page = PAGES[location.hash] || 'main';
  document.body.dataset.page = page;
  document.querySelectorAll('nav a').forEach((a) => {
    if (a.dataset.nav === page) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });
  if (page !== 'boards') setEditing(false);
  window.scrollTo(0, 0);
}

function setEditing(on) {
  document.body.classList.toggle('editing', on);
  $('#edit-toggle').setAttribute('aria-pressed', String(on));
}

// --- stop and volume -----------------------------------------------------------

async function stopAll() {
  const t = requireTargets();
  if (!t) return;
  try { report((await api('/api/stop', { method: 'POST', json: { rooms: t } })).rooms, 'Stopped'); } catch (e) { toast(e.message); }
}

function setVolumeUi(level) {
  $('#volume').value = level;
  $('#volume-val').textContent = level;
}

async function setVolume(level) {
  const t = requireTargets();
  if (!t) return;
  try { report((await api('/api/volume', { method: 'POST', json: { rooms: t, level } })).rooms, `Volume ${level}`); } catch (e) { toast(e.message); }
}

// --- hold buttons ----------------------------------------------------------------

function holdButton(button, onStart, onEnd) {
  let held = false;
  const end = () => { if (!held) return; held = false; button.classList.remove('active'); onEnd(); };
  button.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || held) return;
    e.preventDefault();
    held = true;
    try { button.setPointerCapture(e.pointerId); } catch { /* older Safari */ }
    button.classList.add('active');
    onStart();
  });
  button.addEventListener('pointerup', end);
  button.addEventListener('pointercancel', end);
  button.addEventListener('lostpointercapture', end);
  button.addEventListener('contextmenu', (e) => e.preventDefault());
}

function micConstraints() {
  return { audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } };
}

// --- record and send -------------------------------------------------------------

function pickRecorderType() {
  if (!window.MediaRecorder || !MediaRecorder.isTypeSupported) return '';
  return ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus']
    .find((t) => MediaRecorder.isTypeSupported(t)) || '';
}

function extensionFor(mime) {
  if (mime.includes('mp4')) return 'm4a';
  if (mime.includes('webm')) return 'webm';
  if (mime.includes('ogg')) return 'ogg';
  if (mime.includes('aac')) return 'aac';
  if (mime.includes('wav')) return 'wav';
  return 'm4a';
}

async function startRecording() {
  if (!window.MediaRecorder) { toast('Recording is not supported in this browser'); return; }
  const rec = { stopped: false, chunks: [] };
  state.recording = rec;
  try {
    rec.stream = await navigator.mediaDevices.getUserMedia(micConstraints());
  } catch (e) {
    toast(`Microphone: ${e.message}`);
    state.recording = null;
    return;
  }
  if (rec.stopped) { rec.stream.getTracks().forEach((t) => t.stop()); return; }
  const type = pickRecorderType();
  rec.recorder = new MediaRecorder(rec.stream, type ? { mimeType: type } : undefined);
  rec.recorder.ondataavailable = (e) => { if (e.data.size) rec.chunks.push(e.data); };
  rec.recorder.onstop = () => {
    rec.stream.getTracks().forEach((t) => t.stop());
    const mime = rec.recorder.mimeType || type || 'audio/mp4';
    const blob = new Blob(rec.chunks, { type: mime });
    if (blob.size) showRecorded(blob, mime);
  };
  rec.recorder.start();
  $('#rec-btn').textContent = '⏺ Recording… release to finish';
}

function stopRecording() {
  $('#rec-btn').textContent = '⏺ Hold to record';
  const rec = state.recording;
  state.recording = null;
  if (!rec) return;
  rec.stopped = true;
  if (rec.recorder && rec.recorder.state !== 'inactive') rec.recorder.stop();
}

function showRecorded(blob, mime) {
  if (state.recorded) URL.revokeObjectURL(state.recorded.url);
  state.recorded = { blob, mime, url: URL.createObjectURL(blob) };
  $('#rec-preview').src = state.recorded.url;
  $('#recorded').classList.add('show');
}

function discardRecorded() {
  if (state.recorded) URL.revokeObjectURL(state.recorded.url);
  state.recorded = null;
  $('#rec-preview').removeAttribute('src');
  $('#rec-name').value = '';
  $('#recorded').classList.remove('show');
}

function recordedFile(name) {
  const { blob, mime } = state.recorded;
  return new File([blob], `${name}.${extensionFor(mime)}`, { type: mime.split(';')[0] });
}

async function playRecorded() {
  const t = requireTargets();
  if (!t || !state.recorded) return;
  const form = new FormData();
  const file = recordedFile('recording');
  form.append('file', file, file.name);
  form.append('rooms', targetsParam(t));
  form.append('mode', state.mode);
  try { report((await api('/api/announce', { method: 'POST', form })).rooms); } catch (e) { toast(e.message); }
}

async function saveRecorded() {
  if (!state.recorded) return null;
  const name = $('#rec-name').value.trim() || `recording ${new Date().toLocaleString()}`;
  const form = new FormData();
  const file = recordedFile('recording');
  form.append('file', file, file.name);
  form.append('name', name);
  if ($('#rec-board').value) form.append('board', $('#rec-board').value);
  try {
    const clip = await api('/api/clips', { method: 'POST', form });
    await loadLibrary();
    return clip;
  } catch (e) { toast(e.message); return null; }
}

// --- live push-to-talk -------------------------------------------------------------

function setLiveUi(text) {
  $('#live-indicator').textContent = text || '';
  renderRooms();
}

async function startLive() {
  if (state.live) return;
  const t = requireTargets();
  if (!t) return;
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC || !window.AudioWorkletNode) { toast('Live talk needs AudioWorklet (iOS 14.5+ / current Chrome)'); return; }
  const live = { targets: t, stopped: false, started: false, pending: [] };
  state.live = live;
  setLiveUi('Connecting…');
  // Create the AudioContext inside the gesture so iOS lets it run.
  live.ctx = new AC();

  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const params = new URLSearchParams({ rooms: targetsParam(t) });
  if (state.token) params.set('token', state.token);
  live.ws = new WebSocket(`${proto}//${location.host}/ws/live?${params}`);
  live.ws.binaryType = 'arraybuffer';
  live.ws.onopen = () => live.ws.send(JSON.stringify({ type: 'start', sampleRate: 16000, channels: 1 }));
  live.ws.onmessage = (e) => onLiveMessage(live, JSON.parse(e.data));
  live.ws.onclose = (e) => {
    if (e.code === 4401 || e.code === 1008) { toast('Token required'); openSettings(); }
    endLive(live);
  };

  try {
    await live.ctx.resume();
    live.stream = await navigator.mediaDevices.getUserMedia(micConstraints());
    if (live.stopped) { endLive(live); return; }
    await live.ctx.audioWorklet.addModule('/live-worklet.js');
    if (live.stopped) { endLive(live); return; }
    const source = live.ctx.createMediaStreamSource(live.stream);
    const node = new AudioWorkletNode(live.ctx, 'pcm-downsampler', { processorOptions: { targetRate: 16000, frameMs: 40 } });
    const mute = live.ctx.createGain();
    mute.gain.value = 0; // keep the graph pulled without playing the mic back
    source.connect(node).connect(mute).connect(live.ctx.destination);
    node.port.onmessage = (e) => sendFrame(live, e.data);
    live.node = node;
  } catch (e) {
    toast(`Microphone: ${e.message}`);
    stopLive();
  }
}

function sendFrame(live, buffer) {
  if (live.started && live.ws.readyState === WebSocket.OPEN) live.ws.send(buffer);
  else if (!live.stopped) live.pending.push(buffer);
}

function onLiveMessage(live, msg) {
  if (msg.type === 'started') {
    live.started = true;
    live.pending.forEach((b) => live.ws.send(b));
    live.pending = [];
    if (live.stopped) live.ws.send(JSON.stringify({ type: 'stop' }));
    else setLiveUi(`LIVE → ${targetNames(live.targets)}`);
  } else if (msg.type === 'playing') {
    const failed = Object.entries(msg.rooms).filter(([, r]) => !r.ok);
    if (failed.length) report(msg.rooms);
  } else if (msg.type === 'error') {
    toast(msg.busy ? 'Someone else is live right now' : msg.error, 5000);
  } else if (msg.type === 'stopped' && msg.reason !== 'stopped') {
    toast(`Live ended: ${msg.reason}`);
  }
}

function stopLive() {
  const live = state.live;
  if (!live) return;
  live.stopped = true;
  releaseMic(live);
  // If 'started' hasn't arrived yet, onLiveMessage sends stop after flushing.
  if (live.ws.readyState === WebSocket.OPEN && live.started) live.ws.send(JSON.stringify({ type: 'stop' }));
  setTimeout(() => endLive(live), 4000); // the server closes first in the normal case
  state.live = null;
  setLiveUi('');
}

function releaseMic(live) {
  if (live.node) live.node.port.onmessage = null;
  if (live.stream) live.stream.getTracks().forEach((t) => t.stop());
  if (live.ctx && live.ctx.state !== 'closed') live.ctx.close().catch(() => {});
}

function endLive(live) {
  releaseMic(live);
  if (live.ws.readyState <= WebSocket.OPEN) live.ws.close();
  if (state.live === live) { state.live = null; setLiveUi(''); }
}

// --- settings ------------------------------------------------------------------

function openSettings() {
  const dlg = $('#settings');
  if (dlg.open) return;
  $('#token-input').value = state.token;
  const links = $('#room-links');
  links.replaceChildren(...['all', ...state.rooms.map((r) => r.id)].flatMap((id, i) => [
    i ? ', ' : '', el('a', { href: `/r/${id}`, textContent: id === 'all' ? 'All' : roomName(id) }),
  ]));
  dlg.showModal();
}

$('#settings').addEventListener('close', () => {
  if ($('#settings').returnValue !== 'save') return;
  state.token = $('#token-input').value.trim();
  store.set('announcer.token', state.token);
  init();
});

// --- wiring ------------------------------------------------------------------------

function setMode(mode) {
  state.mode = mode;
  $('#mode-now').setAttribute('aria-pressed', String(mode === 'now'));
  $('#mode-queue').setAttribute('aria-pressed', String(mode === 'queue'));
}

$('#mode-now').onclick = () => setMode('now');
$('#mode-queue').onclick = () => setMode('queue');
$('#stop-btn').onclick = stopAll;
$('#volume').oninput = (e) => { $('#volume-val').textContent = e.target.value; };
$('#volume').onchange = (e) => setVolume(Number(e.target.value));
$('#settings-btn').onclick = openSettings;
$('#edit-toggle').onclick = () => setEditing(!document.body.classList.contains('editing'));
$('#url-room').onchange = renderClips;
$('#url-token').onchange = renderClips;
window.addEventListener('hashchange', showPage);
$('#new-board').onclick = newBoard;
$('#upload-btn').onclick = () => $('#upload-input').click();
$('#upload-input').onchange = (e) => { const f = e.target.files[0]; if (f) uploadFile(f); e.target.value = ''; };
$('#rec-play').onclick = playRecorded;
$('#rec-save').onclick = async () => {
  const clip = await saveRecorded();
  if (clip) { toast(`Saved “${label(clip.id)}”`); discardRecorded(); }
};
$('#rec-both').onclick = async () => {
  const clip = await saveRecorded();
  if (clip) { discardRecorded(); await playClip(clip.id); }
};
$('#rec-discard').onclick = discardRecorded;

holdButton($('#talk-btn'), startLive, stopLive);
holdButton($('#rec-btn'), startRecording, stopRecording);

document.addEventListener('visibilitychange', () => {
  if (document.hidden) stopLive();
  else loadRooms();
});

showPage();
if (LOCKED) document.title = `Announcer · ${LOCKED === 'all' ? 'All rooms' : LOCKED}`;

async function init() {
  await Promise.all([loadRooms(), loadLibrary()]);
  if (LOCKED && LOCKED !== 'all') document.title = `Announcer · ${roomName(LOCKED)}`;
}

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
init();
