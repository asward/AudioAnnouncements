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

async function loadLibrary() {
  try {
    [state.clips, state.boards] = await Promise.all([api('/api/clips'), api('/api/boards')]);
  } catch (e) {
    toast(`Library: ${e.message}`);
    return;
  }
  renderBoards();
}

async function saveBoards() {
  state.boards = await api('/api/boards', { method: 'PUT', json: state.boards });
  renderBoards();
}

function renderBoards() {
  const box = $('#boards');
  box.replaceChildren();
  const known = new Set(state.clips.map((c) => c.id));
  state.boards.boards.forEach((board, index) => {
    const clipIds = board.clips.filter((id) => known.has(id));
    const actions = el('span', { className: 'board-actions row' },
      el('button', { className: 'icon', textContent: '✎', title: 'Rename', onclick: () => renameBoard(index) }),
      el('button', { className: 'icon', textContent: '🗑', title: 'Delete board', onclick: () => deleteBoard(index) }));
    const grid = el('div', { className: 'grid' }, ...clipIds.map((id) => clipButton(id, index)));
    if (!clipIds.length) grid.append(el('span', { className: 'empty', textContent: 'No clips yet. Use ✏️ to add some.' }));
    box.append(el('section', {}, el('h2', {}, el('span', { textContent: board.name }), actions), grid));
  });
  const all = el('div', { className: 'grid' }, ...state.clips.map((c) => clipButton(c.id, null)));
  if (!state.clips.length) all.append(el('span', { className: 'empty', textContent: 'No clips yet. Record or upload one.' }));
  box.append(el('section', {}, el('h2', { textContent: 'All clips' }), all));
  fillBoardSelect();
}

function clipButton(clipId, boardIndex) {
  const play = el('button', { className: 'play', textContent: label(clipId), onclick: () => playClip(clipId) });
  const edit = el('span', { className: 'edit' });
  if (boardIndex !== null) {
    edit.append(el('button', { textContent: '✕', title: 'Remove from board', onclick: () => removeFromBoard(boardIndex, clipId) }));
  } else {
    const pick = el('select', { title: 'Add to board' }, el('option', { value: '', textContent: '+ board' }),
      ...state.boards.boards.map((b, i) => el('option', { value: String(i), textContent: b.name })));
    pick.onchange = () => { if (pick.value !== '') addToBoard(Number(pick.value), clipId); };
    const del = el('button', { textContent: '🗑', title: 'Delete clip' });
    del.onclick = () => {
      if (del.dataset.armed) { deleteClip(clipId); return; }
      del.dataset.armed = '1';
      del.textContent = 'Sure?';
      setTimeout(() => { delete del.dataset.armed; del.textContent = '🗑'; }, 3000);
    };
    edit.append(pick, del);
  }
  return el('div', { className: 'clip' }, play, edit);
}

async function playClip(clip) {
  const t = requireTargets();
  if (!t) return;
  try {
    const res = await api('/api/play', { method: 'POST', json: { clip, rooms: t, mode: state.mode } });
    report(res.rooms, state.mode === 'queue' ? 'Queued' : 'Playing');
  } catch (e) { toast(e.message); }
}

async function addToBoard(index, clipId) {
  const board = state.boards.boards[index];
  if (!board.clips.includes(clipId)) board.clips.push(clipId);
  await saveBoards().catch((e) => toast(e.message));
}

async function removeFromBoard(index, clipId) {
  const board = state.boards.boards[index];
  board.clips = board.clips.filter((c) => c !== clipId);
  await saveBoards().catch((e) => toast(e.message));
}

async function renameBoard(index) {
  const name = await askText('Board name', state.boards.boards[index].name);
  if (!name) return;
  state.boards.boards[index].name = name;
  await saveBoards().catch((e) => toast(e.message));
}

async function deleteBoard(index) {
  state.boards.boards.splice(index, 1);
  await saveBoards().catch((e) => toast(e.message));
}

async function newBoard() {
  const name = await askText('New board name');
  if (!name) return;
  state.boards.boards.push({ name, clips: [] });
  await saveBoards().catch((e) => toast(e.message));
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
$('#edit-toggle').onclick = (e) => {
  const on = document.body.classList.toggle('editing');
  e.currentTarget.setAttribute('aria-pressed', String(on));
};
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

if (LOCKED) document.title = `Announcer · ${LOCKED === 'all' ? 'All rooms' : LOCKED}`;

async function init() {
  await Promise.all([loadRooms(), loadLibrary()]);
  if (LOCKED && LOCKED !== 'all') document.title = `Announcer · ${roomName(LOCKED)}`;
}

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
init();
