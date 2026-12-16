/* Voicebox Narrator - browser app. No build step, no external libraries. */

const NARRATION_LANGUAGES = [
  ['en', 'English'],
  ['hi', 'Hindi'],
  ['es', 'Spanish'],
  ['fr', 'French'],
  ['de', 'German'],
  ['pt-BR', 'Portuguese (Brazil)'],
  ['pt', 'Portuguese'],
  ['ar', 'Arabic'],
  ['it', 'Italian'],
  ['ja', 'Japanese'],
  ['ko', 'Korean'],
  ['zh', 'Chinese'],
  ['ru', 'Russian'],
  ['nl', 'Dutch'],
  ['pl', 'Polish'],
  ['tr', 'Turkish'],
  ['id', 'Indonesian'],
  ['ms', 'Malay'],
  ['sv', 'Swedish'],
  ['da', 'Danish'],
  ['fi', 'Finnish'],
  ['no', 'Norwegian'],
  ['el', 'Greek'],
  ['he', 'Hebrew'],
  ['hu', 'Hungarian'],
  ['ro', 'Romanian'],
  ['cs', 'Czech'],
  ['uk', 'Ukrainian'],
  ['vi', 'Vietnamese'],
  ['th', 'Thai'],
  ['sw', 'Swahili'],
];

const VOICE_LANGUAGES = [
  ['en', 'English'],
  ['hi', 'Hindi'],
  ['es', 'Spanish'],
  ['fr', 'French'],
  ['de', 'German'],
  ['pt', 'Portuguese'],
  ['it', 'Italian'],
  ['ru', 'Russian'],
  ['ar', 'Arabic'],
  ['ja', 'Japanese'],
  ['ko', 'Korean'],
  ['zh', 'Chinese'],
  ['nl', 'Dutch'],
  ['pl', 'Polish'],
  ['tr', 'Turkish'],
  ['ms', 'Malay'],
  ['sv', 'Swedish'],
  ['da', 'Danish'],
  ['fi', 'Finnish'],
  ['no', 'Norwegian'],
  ['el', 'Greek'],
  ['he', 'Hebrew'],
];

const VIDEO_EXTENSIONS = ['mp4', 'mov', 'mkv', 'webm', 'm4v'];
const MAX_VIDEO_BYTES = 8 * 1024 ** 3;
const LS_VOICE = 'narrator.voiceId';
const LS_LANGUAGE = 'narrator.language';

const state = {
  profiles: [],
  voiceId: '',
  file: null,
  objectUrl: null,
  lines: [],
  projectId: null,
  exportId: null,
  language: 'en',
  activeJobId: null,
  cancelled: false,
  busy: false,
  view: 'idle',
  voiceboxOnline: null,
  sampleFile: null,
  sampleObjectUrl: null,
  sampleDuration: null,
};

const $ = (id) => document.getElementById(id);

let recorder = null;
let recStream = null;
let recChunks = [];
let recTimer = null;
let recTick = null;
let recStartAt = 0;
let recAutoStop = false;
let toastTimer = null;

class ApiError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = options.status ?? 0;
    this.code = options.code ?? null;
    this.payload = options.payload ?? null;
    this.title = options.title ?? null;
  }
}

class JobError extends Error {
  constructor(job) {
    super(job?.error || job?.message || 'Voicebox stopped the job.');
    this.name = 'JobError';
    this.job = job;
    this.code = job?.error_code || null;
    this.action = job?.result?.action || null;
  }
}

class CancelledError extends Error {
  constructor() {
    super('Cancelled');
    this.name = 'CancelledError';
  }
}

/* ---------- Small helpers ---------- */

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value.toFixed(value >= 10 || index === 0 ? 0 : 1)} ${units[index]}`;
}

function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.round(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) return `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  return `${minutes}:${String(secs).padStart(2, '0')}`;
}

function formatRange(start, end) {
  return `${formatTime(start)} – ${formatTime(end)}`;
}

function languageLabel(code) {
  return NARRATION_LANGUAGES.find(([value]) => value === code)?.[1] || code;
}

function extOf(name) {
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : '';
}

function selectedVoice() {
  return state.profiles.find((profile) => profile.id === state.voiceId) || null;
}

function showToast(message) {
  const node = $('toast');
  node.textContent = message;
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    node.hidden = true;
  }, 2800);
}

function setButtonBusy(button, busy, busyText) {
  const label = button.querySelector('.btn-label');
  if (label && !button.dataset.idleLabel) button.dataset.idleLabel = label.textContent;
  button.classList.toggle('is-busy', busy);
  if (label) label.textContent = busy ? busyText : button.dataset.idleLabel || label.textContent;
  button.disabled = busy;
}

function jsonRequest(method, body) {
  return {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  };
}

/* ---------- API helpers ---------- */

async function responseError(response) {
  let data = null;
  try {
    data = await response.json();
  } catch {
    // not JSON
  }
  const detail = data?.detail ?? data;
  let message = '';
  let code = null;
  if (typeof detail === 'string') {
    message = detail;
  } else if (detail && typeof detail === 'object') {
    message = detail.message || detail.error || '';
    code = detail.code || null;
    if (!message && Array.isArray(detail.loc)) message = 'The request was not valid for Voicebox.';
  }
  if (!message) message = data?.error || `Request failed (${response.status}).`;
  if (response.status === 401) message = 'Your session ended. Enter the access code again.';
  if (response.status === 502) message = 'Voicebox is not reachable. Start Voicebox on this computer, then try again.';
  return new ApiError(message, { status: response.status, code, payload: data });
}

async function vbFetch(path, options = {}) {
  let response;
  try {
    response = await fetch(`/api/vb${path}`, {
      credentials: 'same-origin',
      cache: 'no-store',
      ...options,
    });
  } catch {
    throw new ApiError('Narrator could not reach its local server. Is the Narrator terminal still running?', { status: 0 });
  }
  if (response.status === 401) {
    showLogin('Your session ended. Enter the access code again.');
  }
  return response;
}

async function vbJson(path, options = {}) {
  const response = await vbFetch(path, options);
  if (!response.ok) throw await responseError(response);
  if (response.status === 204) return null;
  return response.json();
}

/* ---------- Access gate ---------- */

function showLogin(message = '') {
  state.cancelled = true;
  state.busy = false;
  $('appView').hidden = true;
  $('loginView').hidden = false;
  const error = $('loginError');
  error.hidden = !message;
  error.textContent = message;
  $('accessCode').value = '';
  setTimeout(() => $('accessCode').focus(), 40);
}

function showApp() {
  $('loginView').hidden = true;
  $('appView').hidden = false;
  $('loginError').hidden = true;
}

async function checkSession() {
  let response;
  try {
    response = await fetch('/api/session', { credentials: 'same-origin', cache: 'no-store' });
    if (!response.ok) throw new Error('Session check failed');
    const data = await response.json();
    if (!data.authenticated) {
      showLogin();
      return;
    }
    showApp();
    await initApp();
  } catch {
    showLogin('Narrator could not reach its local server. Check the Narrator terminal, then reload this page.');
  }
}

async function onLoginSubmit(event) {
  event.preventDefault();
  const code = $('accessCode').value.trim();
  const error = $('loginError');
  error.hidden = true;
  if (!code) {
    error.textContent = 'Enter the access code first.';
    error.hidden = false;
    return;
  }
  const button = $('loginBtn');
  setButtonBusy(button, true, 'Unlocking…');
  try {
    const response = await fetch('/api/login', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    if (!response.ok) throw await responseError(response);
    showApp();
    await initApp();
  } catch (err) {
    error.textContent = err?.message || 'Could not unlock Narrator.';
    error.hidden = false;
  } finally {
    setButtonBusy(button, false);
  }
}

async function onLogout() {
  try {
    await fetch('/api/logout', { method: 'POST', credentials: 'same-origin' });
  } catch {
    // ignore
  }
  showLogin();
}

/* ---------- App boot ---------- */

async function initApp() {
  state.voiceboxOnline = null;
  setEnginePill('checking', 'Connecting');
  await refreshEngine();
  updateStartButton();
}

function setEnginePill(kind, text) {
  const pill = $('enginePill');
  pill.classList.remove('status-ok', 'status-bad', 'status-checking');
  pill.classList.add(`status-${kind}`);
  $('engineText').textContent = text;
}

async function refreshEngine() {
  setEnginePill('checking', 'Connecting');
  const button = $('retryEngineBtn');
  if (button) button.disabled = true;
  try {
    const response = await fetch('/api/health', { credentials: 'same-origin', cache: 'no-store' });
    if (response.status === 401) {
      showLogin('Your session ended. Enter the access code again.');
      return;
    }
    if (!response.ok) throw new Error('Health check failed');
    const data = await response.json();
    state.voiceboxOnline = Boolean(data.voicebox);
  } catch {
    state.voiceboxOnline = false;
  } finally {
    if (button) button.disabled = false;
  }

  const online = state.voiceboxOnline === true;
  setEnginePill(online ? 'ok' : 'bad', online ? 'Voicebox connected' : 'Voicebox offline');
  $('engineBanner').hidden = online;
  if (!online) {
    $('engineBannerText').textContent =
      'Start the Voicebox app on this computer (or its Docker server), then retry. Narrator uses its local API on port 17493.';
  }
  if (online) await loadProfiles();
  else {
    state.profiles = [];
    state.voiceId = '';
    voiceSelectEmpty('Start Voicebox to load your voices');
  }
  updateStartButton();
}

/* ---------- Voices ---------- */

function voiceSelectEmpty(label) {
  const select = $('voiceSelect');
  select.innerHTML = '';
  const option = document.createElement('option');
  option.value = '';
  option.textContent = label;
  select.appendChild(option);
  select.disabled = true;
  $('voiceEmpty').hidden = false;
  $('voiceMeta').textContent = '';
}

async function loadProfiles() {
  let list;
  try {
    list = await vbJson('/profiles');
  } catch (err) {
    if (err?.status === 401) return;
    if (err?.status === 0 || err?.status === 502) return;
    showToast(err?.message || 'Could not load voices.');
    state.profiles = [];
    renderVoiceOptions();
    return;
  }
  state.profiles = (Array.isArray(list) ? list : list?.profiles || []).filter(
    (profile) => (profile.voice_type || 'cloned') === 'cloned' && Number(profile.sample_count || 0) > 0,
  );
  renderVoiceOptions();
}

function renderVoiceOptions() {
  const select = $('voiceSelect');
  select.innerHTML = '';
  if (!state.profiles.length) {
    voiceSelectEmpty('No cloned voices yet');
    return;
  }
  const placeholder = document.createElement('option');
  placeholder.value = '';
  placeholder.textContent = 'Choose a voice…';
  select.appendChild(placeholder);
  for (const profile of state.profiles) {
    const option = document.createElement('option');
    option.value = profile.id;
    option.textContent = profile.name;
    select.appendChild(option);
  }
  select.disabled = false;
  const saved = localStorage.getItem(LS_VOICE);
  const preferred = state.voiceId || saved;
  state.voiceId = state.profiles.some((profile) => profile.id === preferred) ? preferred : state.profiles[0].id;
  select.value = state.voiceId;
  $('voiceEmpty').hidden = true;
  updateVoiceMeta();
  updateStartButton();
}

function updateVoiceMeta() {
  const voice = selectedVoice();
  const meta = $('voiceMeta');
  if (!voice) {
    meta.textContent = '';
    return;
  }
  const samples = Number(voice.sample_count || 0);
  const lang = VOICE_LANGUAGES.find(([code]) => code === voice.language)?.[1] || voice.language || '';
  const parts = [`Cloned voice`, `${samples} sample${samples === 1 ? '' : 's'}`];
  if (lang) parts.push(lang);
  meta.textContent = parts.join(' · ');
}

function onVoiceChange() {
  state.voiceId = $('voiceSelect').value;
  if (state.voiceId) localStorage.setItem(LS_VOICE, state.voiceId);
  updateVoiceMeta();
  updateStartButton();
}

/* ---------- Voice dialog ---------- */

function populateVoiceLanguages() {
  const select = $('voiceLanguage');
  for (const [code, label] of VOICE_LANGUAGES) {
    const option = document.createElement('option');
    option.value = code;
    option.textContent = label;
    select.appendChild(option);
  }
}

function populateNarrationLanguages() {
  const select = $('languageSelect');
  for (const [code, label] of NARRATION_LANGUAGES) {
    const option = document.createElement('option');
    option.value = code;
    option.textContent = label;
    select.appendChild(option);
  }
  const saved = localStorage.getItem(LS_LANGUAGE);
  state.language = NARRATION_LANGUAGES.some(([code]) => code === saved) ? saved : 'en';
  select.value = state.language;
}

function clearVoiceFormError() {
  const error = $('voiceFormError');
  error.hidden = true;
  error.textContent = '';
}

function showVoiceFormError(message) {
  const error = $('voiceFormError');
  error.textContent = message;
  error.hidden = false;
}

function setRecordingUi(recording) {
  const button = $('recordBtn');
  button.classList.toggle('is-recording', recording);
  button.setAttribute('aria-pressed', String(recording));
  $('recordBtnLabel').textContent = recording ? 'Stop recording' : 'Record sample';
}

function clearSamplePlayback() {
  const player = $('samplePlayback');
  player.pause();
  player.removeAttribute('src');
  player.load();
  player.hidden = true;
  if (state.sampleObjectUrl) {
    URL.revokeObjectURL(state.sampleObjectUrl);
    state.sampleObjectUrl = null;
  }
}

function resetSample() {
  state.sampleFile = null;
  state.sampleDuration = null;
  clearSamplePlayback();
  $('sampleStatus').textContent = 'No sample yet';
  $('voiceSampleInput').value = '';
}

function resetVoiceForm() {
  stopRecording(true);
  $('voiceForm').reset();
  resetSample();
  clearVoiceFormError();
  $('voiceName').value = 'My voice';
  $('voiceLanguage').value = 'en';
  if (VOICE_LANGUAGES.some(([code]) => code === state.language)) $('voiceLanguage').value = state.language;
}

function openVoiceDialog() {
  resetVoiceForm();
  const dialog = $('voiceDialog');
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
  setTimeout(() => $('voiceName').focus(), 50);
}

function closeVoiceDialog() {
  stopRecording(true);
  const dialog = $('voiceDialog');
  if (typeof dialog.close === 'function' && dialog.open) dialog.close();
  else dialog.removeAttribute('open');
}

function probeAudioDuration(file) {
  return new Promise((resolve, reject) => {
    const audio = new Audio();
    const url = URL.createObjectURL(file);
    const cleanup = () => {
      audio.removeAttribute('src');
      URL.revokeObjectURL(url);
    };
    audio.preload = 'metadata';
    audio.onloadedmetadata = () => {
      const value = audio.duration;
      cleanup();
      resolve(Number.isFinite(value) ? value : null);
    };
    audio.onerror = () => {
      cleanup();
      reject(new Error('This audio file could not be read. Try WAV, MP3, M4A, OGG, or WEBM.'));
    };
    audio.src = url;
  });
}

async function applySample(file, knownSeconds = null) {
  clearVoiceFormError();
  let seconds = knownSeconds;
  if (seconds == null) {
    try {
      seconds = await probeAudioDuration(file);
    } catch (err) {
      state.sampleFile = null;
      showVoiceFormError(err.message);
      return;
    }
  }
  if (seconds != null && (seconds < 2 || seconds > 30.5)) {
    state.sampleFile = null;
    showVoiceFormError(`The sample is ${seconds.toFixed(1)} seconds. Use a clip between 2 and 30 seconds.`);
    return;
  }
  state.sampleFile = file;
  state.sampleDuration = seconds;
  clearSamplePlayback();
  state.sampleObjectUrl = URL.createObjectURL(file);
  const player = $('samplePlayback');
  player.src = state.sampleObjectUrl;
  player.hidden = false;
  $('sampleStatus').textContent = seconds != null ? `${file.name} · ${seconds.toFixed(1)}s` : file.name;
}

function setRecStopTimer() {
  clearTimeout(recTimer);
  recTimer = setTimeout(() => {
    if (recorder && recorder.state === 'recording') {
      recAutoStop = true;
      recorder.stop();
    }
  }, 28000);
}

async function startRecording() {
  clearVoiceFormError();
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
    showVoiceFormError('This browser cannot record audio here. Choose an audio file instead.');
    return;
  }
  try {
    recStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true },
    });
    const mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].find(
      (type) => typeof MediaRecorder.isTypeSupported === 'function' && MediaRecorder.isTypeSupported(type),
    );
    recorder = mime ? new MediaRecorder(recStream, { mimeType: mime }) : new MediaRecorder(recStream);
    recChunks = [];
    recAutoStop = false;
    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) recChunks.push(event.data);
    };
    recorder.onstop = () => {
      clearInterval(recTick);
      clearTimeout(recTimer);
      recTimer = null;
      recTick = null;
      if (recStream) recStream.getTracks().forEach((track) => track.stop());
      recStream = null;
      const seconds = (Date.now() - recStartAt) / 1000;
      const type = recorder?.mimeType || 'audio/webm';
      const extension = type.includes('mp4') ? 'm4a' : 'webm';
      const blob = new Blob(recChunks, { type });
      recChunks = [];
      recorder = null;
      setRecordingUi(false);
      if (!blob.size) {
        showVoiceFormError('The recording was empty. Try again.');
        return;
      }
      const file = new File([blob], `my-voice-sample.${extension}`, { type });
      applySample(file, seconds);
      if (recAutoStop) showToast('Recording stopped at 28 seconds.');
      recAutoStop = false;
    };
    recorder.start(250);
    recStartAt = Date.now();
    setRecordingUi(true);
    clearSamplePlayback();
    state.sampleFile = null;
    $('sampleStatus').textContent = 'Recording… speak naturally.';
    recTick = setInterval(() => {
      if (recorder) {
        const seconds = (Date.now() - recStartAt) / 1000;
        $('sampleStatus').textContent = `Recording… ${seconds.toFixed(1)}s`;
      }
    }, 150);
    setRecStopTimer();
  } catch (err) {
    if (recStream) recStream.getTracks().forEach((track) => track.stop());
    recStream = null;
    recorder = null;
    setRecordingUi(false);
    showVoiceFormError('Microphone access was blocked. Allow the microphone or choose an audio file.');
  }
}

function stopRecording(silent = false) {
  clearInterval(recTick);
  clearTimeout(recTimer);
  recTick = null;
  recTimer = null;
  if (recorder && recorder.state !== 'inactive') {
    if (silent) {
      recorder.onstop = () => {
        if (recStream) recStream.getTracks().forEach((track) => track.stop());
        recStream = null;
        recChunks = [];
        recorder = null;
        setRecordingUi(false);
      };
      recorder.stop();
    } else {
      recorder.stop();
    }
  } else if (recStream) {
    recStream.getTracks().forEach((track) => track.stop());
    recStream = null;
  }
  if (silent) setRecordingUi(false);
}

function toggleRecording() {
  if (recorder && recorder.state === 'recording') {
    recorder.stop();
  } else {
    startRecording();
  }
}

async function onSampleChosen() {
  const file = $('voiceSampleInput').files?.[0];
  if (!file) return;
  clearVoiceFormError();
  await applySample(file);
}

async function onVoiceSubmit(event) {
  event.preventDefault();
  clearVoiceFormError();
  stopRecording(true);
  const name = $('voiceName').value.trim();
  if (!name) {
    showVoiceFormError('Give this voice a name first.');
    return;
  }
  const file = state.sampleFile;
  if (!file) {
    showVoiceFormError('Add a voice sample: choose an audio file or record one.');
    return;
  }
  if (state.sampleDuration != null && (state.sampleDuration < 2 || state.sampleDuration > 30.5)) {
    showVoiceFormError('Use a sample between 2 and 30 seconds.');
    return;
  }
  const button = $('saveVoiceBtn');
  setButtonBusy(button, true, 'Cloning your voice…');
  let profile = null;
  try {
    profile = await vbJson(
      '/profiles',
      jsonRequest('POST', {
        name,
        description: 'Cloned in Narrator',
        language: $('voiceLanguage').value,
        voice_type: 'cloned',
      }),
    );

    let reference = $('sampleText').value.trim();
    if (!reference) {
      setButtonBusy(button, true, 'Transcribing sample…');
      const transcription = new FormData();
      transcription.append('file', file, file.name || 'voice-sample.webm');
      transcription.append('model', 'base');
      transcription.append('language', $('voiceLanguage').value);
      try {
        const result = await vbJson('/transcribe', { method: 'POST', body: transcription });
        reference = String(result?.text || '').trim();
      } catch (err) {
        throw new ApiError(
          `Voicebox could not transcribe the sample automatically. ${err?.message || ''} Type what you said in the sample box, then try again.`.trim(),
        );
      }
      if (!reference) {
        throw new ApiError('Voicebox did not hear words in that sample. Type what you said, or record a clearer sample.');
      }
      $('sampleText').value = reference;
    }

    setButtonBusy(button, true, 'Cloning your voice…');
    const form = new FormData();
    form.append('file', file, file.name || 'voice-sample.webm');
    form.append('reference_text', reference.slice(0, 1000));
    await vbJson(`/profiles/${encodeURIComponent(profile.id)}/samples`, { method: 'POST', body: form });

    await loadProfiles();
    if (state.profiles.some((item) => item.id === profile.id)) {
      state.voiceId = profile.id;
      $('voiceSelect').value = profile.id;
      localStorage.setItem(LS_VOICE, profile.id);
      updateVoiceMeta();
    }
    closeVoiceDialog();
    updateStartButton();
    showToast(`“${name}” is ready in your voices.`);
  } catch (err) {
    if (profile?.id) {
      vbFetch(`/profiles/${encodeURIComponent(profile.id)}`, { method: 'DELETE' }).catch(() => {});
    }
    showVoiceFormError(err?.message || 'Could not add this voice.');
  } finally {
    setButtonBusy(button, false);
  }
}

/* ---------- Video file ---------- */

function showFileError(message) {
  const error = $('fileError');
  error.textContent = message;
  error.hidden = false;
}

function clearFileError() {
  $('fileError').hidden = true;
  $('fileError').textContent = '';
}

function clearFile() {
  if (state.objectUrl) URL.revokeObjectURL(state.objectUrl);
  state.objectUrl = null;
  state.file = null;
  const video = $('fileVideo');
  video.pause();
  video.removeAttribute('src');
  video.load();
  $('videoInput').value = '';
  $('filePreview').hidden = true;
  $('dropzone').hidden = false;
  $('fileName').textContent = '';
  $('fileMeta').textContent = '';
  $('fileDuration').textContent = '';
  clearFileError();
  updateStartButton();
}

function chooseVideoFile(file) {
  clearFileError();
  if (!file) return;
  if (!VIDEO_EXTENSIONS.includes(extOf(file.name))) {
    showFileError('Use a video file: MP4, MOV, MKV, WEBM, or M4V.');
    return;
  }
  if (file.size > MAX_VIDEO_BYTES) {
    showFileError('This video is larger than 8 GB. Trim it or export a smaller version first.');
    return;
  }
  if (state.objectUrl) URL.revokeObjectURL(state.objectUrl);
  state.file = file;
  state.objectUrl = URL.createObjectURL(file);
  const video = $('fileVideo');
  video.src = state.objectUrl;
  video.load();
  $('fileName').textContent = file.name;
  $('fileMeta').textContent = `${formatBytes(file.size)} · reading duration…`;
  $('fileDuration').textContent = '';
  $('dropzone').hidden = true;
  $('filePreview').hidden = false;
  updateStartButton();
}

function onFileMetadata() {
  if (!state.file) return;
  const duration = $('fileVideo').duration;
  if (Number.isFinite(duration)) {
    $('fileDuration').textContent = formatTime(duration);
    $('fileMeta').textContent = `${formatBytes(state.file.size)} · ${formatTime(duration)}`;
  } else {
    $('fileMeta').textContent = formatBytes(state.file.size);
  }
}

function updateStartButton() {
  const locked = ['working', 'review', 'done'].includes(state.view);
  const ready = Boolean(
    state.voiceId && state.file && $('consent').checked && state.voiceboxOnline !== false && !state.busy && !locked,
  );
  $('startBtn').disabled = !ready;
}

/* ---------- View states ---------- */

function setState(name) {
  state.view = name;
  for (const [key, id] of [
    ['idle', 'stateIdle'],
    ['working', 'stateWorking'],
    ['error', 'stateError'],
    ['review', 'stateReview'],
    ['done', 'stateDone'],
  ]) {
    $(id).hidden = key !== name;
  }
}

function setProgress(percent, phase, message, indeterminate = false) {
  const value = clamp(Math.round(percent), 0, 100);
  $('progressPercent').textContent = String(value);
  $('progressPhase').textContent = phase;
  $('progressMessage').textContent = message;
  const track = $('progressBar');
  track.classList.toggle('is-indeterminate', indeterminate);
  track.setAttribute('aria-valuenow', String(value));
  $('progressFill').style.width = `${value}%`;
}

function setWorking(phase, message, indeterminate = false, percent = 0) {
  setState('working');
  setProgress(percent, phase, message, indeterminate);
  const cancel = $('cancelBtn');
  cancel.disabled = false;
  cancel.classList.remove('is-busy');
  cancel.textContent = 'Cancel';
}

function showIdle() {
  state.view = 'idle';
  setState('idle');
  updateStartButton();
}

function scrollStatusIntoView() {
  if (window.matchMedia('(max-width: 960px)').matches) {
    setTimeout(() => $('statusCard').scrollIntoView({ behavior: 'smooth', block: 'start' }), 60);
  }
}

function stageLabel(job) {
  return job?.stage_label || job?.stage || 'Working…';
}

function resetCancelButton() {
  const cancel = $('cancelBtn');
  cancel.disabled = false;
  cancel.classList.remove('is-busy');
  cancel.textContent = 'Cancel';
}

/* ---------- Error helpers ---------- */

function renderErrorHelp(title, items) {
  const help = $('errorHelp');
  help.innerHTML = '';
  if (!items?.length) {
    help.hidden = true;
    return;
  }
  const strong = document.createElement('strong');
  strong.textContent = title;
  help.appendChild(strong);
  const list = document.createElement('ul');
  for (const item of items) {
    const li = document.createElement('li');
    li.textContent = item;
    list.appendChild(li);
  }
  help.appendChild(list);
  help.hidden = false;
}

function showError(err) {
  const message = err?.message || 'Something went wrong.';
  const code = err?.code || '';
  const text = message.toLowerCase();
  let title = 'Something stopped the render';
  let helpTitle = '';
  let helpItems = [];

  if (code === 'model_missing' || text.includes("isn't downloaded") || text.includes('no voice engine')) {
    title = 'A voice model is missing';
    helpTitle = 'Fix it in Voicebox:';
    helpItems = [
      'Open Voicebox on this computer and go to Models.',
      'Download one voice model: Chatterbox (many languages) or Qwen3-TTS 1.7B.',
      'For transcription, make sure Whisper base or turbo is downloaded.',
      'Come back here and press “Try again”.',
    ];
  } else if (code === 'engine_language' || text.includes("can't speak")) {
    title = 'This voice cannot speak that language';
    helpTitle = 'Try one of these:';
    helpItems = [
      'Pick a different narration language, or',
      'Add a voice sample in that language and use the new voice.',
    ];
  } else if (err?.status === 502) {
    title = 'Voicebox is not answering';
    helpTitle = 'Start the engine:';
    helpItems = [
      'Open the Voicebox app on this computer.',
      'Wait until its local server is ready.',
      'Press “Check again” above, then try again.',
    ];
  } else if (text.includes('ffmpeg')) {
    title = 'The video needs a media tool';
    helpTitle = 'Install ffmpeg, then restart Voicebox:';
    helpItems = [
      'On macOS: brew install ffmpeg',
      'On Windows: winget install ffmpeg, or use the Voicebox installer.',
      'On Linux: use your package manager to install ffmpeg.',
    ];
  }

  $('errorTitle').textContent = err?.title || title;
  $('errorMessage').textContent = message;
  renderErrorHelp(helpTitle, helpItems);
  const hasScript = Boolean(state.projectId && state.lines.length);
  $('errorBackBtn').hidden = !hasScript;
  $('retryBtn').hidden = false;
  $('retryBtn').textContent = 'Try again';
  resetCancelButton();
  setState('error');
  updateStartButton();
}

function scheduleProjectCleanup(projectId) {
  if (!projectId) return;
  setTimeout(() => {
    vbFetch(`/dub/projects/${encodeURIComponent(projectId)}`, { method: 'DELETE' }).catch(() => {});
  }, 1600);
}

function handleWorkflowError(err) {
  state.busy = false;
  state.activeJobId = null;
  setButtonBusy($('generateBtn'), false);
  cancelBtnReset();
  const wasCancelled = state.cancelled || err instanceof CancelledError || err?.name === 'CancelledError';
  if (wasCancelled) {
    state.cancelled = false;
    if (state.view === 'working' && state.lines.length && state.projectId) {
      setState('review');
      updateReviewControls();
      showToast('Stopped. Your script is still here.');
    } else {
      const projectId = state.projectId;
      state.projectId = null;
      state.lines = [];
      state.exportId = null;
      scheduleProjectCleanup(projectId);
      showIdle();
      showToast('Narration cancelled.');
    }
    updateStartButton();
    return;
  }
  state.cancelled = false;
  showError(err);
}

function cancelBtnReset() {
  resetCancelButton();
}

/* ---------- Workflow: upload and listen ---------- */

function resetProjectState() {
  state.lines = [];
  state.projectId = null;
  state.exportId = null;
  state.activeJobId = null;
  state.cancelled = false;
  state.busy = false;
  const result = $('resultVideo');
  result.pause();
  result.removeAttribute('src');
  result.load();
  $('downloadBtn').href = '#';
  $('doneMeta').textContent = '';
  $('lineList').innerHTML = '';
}

async function startNarration() {
  if (state.busy) return;
  const voice = selectedVoice();
  if (!voice) {
    showToast('Choose or add a cloned voice first.');
    return;
  }
  if (!state.file) {
    showToast('Upload a video first.');
    return;
  }
  if (!$('consent').checked) {
    showToast('Confirm you have permission to use the video and voice.');
    return;
  }
  if (state.voiceboxOnline === false) {
    showToast('Start Voicebox, then press Check again.');
    return;
  }

  const priorProject = state.projectId;
  scheduleProjectCleanup(priorProject);
  const file = state.file;
  const language = $('languageSelect').value;
  state.language = language;
  localStorage.setItem(LS_LANGUAGE, language);
  state.lines = [];
  state.projectId = null;
  state.exportId = null;
  state.activeJobId = null;
  state.cancelled = false;
  state.busy = true;
  updateStartButton();
  setWorking('Uploading your video', 'Sending the video to Voicebox…', true, 2);

  try {
    const payload = {
      name: file.name.replace(/\.[^.]+$/, '').trim().slice(0, 120) || 'Narrated video',
      source_language: language,
      target_languages: [language],
      options: {
        voice: 'library',
        voice_profile_id: voice.id,
        background: $('keepOriginal').checked ? 'voice_over' : 'voice_only',
        fit_auto: false,
        phrase_pace: true,
        whisper_model: null,
        engine: null,
        model_size: null,
      },
      consent: true,
      auto_generate: false,
    };
    const form = new FormData();
    form.append('file', file, file.name);
    form.append('payload', JSON.stringify(payload));
    const created = await vbJson('/dub/projects', { method: 'POST', body: form });
    if (!created?.project?.id || !created?.job?.id) throw new ApiError('Voicebox did not return a project for this video.');
    state.projectId = created.project.id;
    state.activeJobId = created.job.id;
    if (state.cancelled) throw new CancelledError();

    await waitForJob(created.job.id, (job) => {
      const percent = 4 + clamp(job.progress || 0, 0, 1) * 28;
      const phase =
        job.stage === 'separate'
          ? 'Separating speech from the room sound'
          : job.stage === 'transcribe'
            ? 'Listening and writing the script'
            : job.stage === 'lines'
              ? 'Building the script'
              : job.stage === 'prepare'
                ? 'Preparing your video'
                : 'Listening to your video';
      setProgress(percent, phase, job.message || stageLabel(job), false);
    });

    setProgress(35, 'Reading the transcript', 'Opening the script for you to review…', false);
    const data = await vbJson(`/dub/projects/${encodeURIComponent(state.projectId)}/lines?lang=${encodeURIComponent(language)}`);
    const lines = (Array.isArray(data?.lines) ? data.lines : [])
      .map((line) => ({
        id: line.id,
        start: Number(line.start) || 0,
        end: Number(line.end) || 0,
        source: String(line.source_text || '').trim(),
        text: String(line.translation?.text || line.source_text || '').trim(),
        keep: true,
      }))
      .filter((line) => line.source || line.text);

    if (!lines.length) {
      throw new ApiError(
        'We could not find any speech in this video. Try a clip with clear talking, or use a video that has voices in it.',
        { title: 'No speech found' },
      );
    }

    state.lines = lines;
    state.busy = false;
    state.activeJobId = null;
    state.cancelled = false;
    renderReview();
    setState('review');
    updateStartButton();
    scrollStatusIntoView();
    showToast('Transcript ready. Check the script.');
  } catch (err) {
    handleWorkflowError(err);
  }
}

async function waitForJob(jobId, onProgress) {
  // Sequential polling is deliberate: it also works through proxies that buffer SSE.
  let transientFailures = 0;
  for (;;) {
    if (state.cancelled) throw new CancelledError();
    let job;
    try {
      job = await vbJson(`/dub/jobs/${encodeURIComponent(jobId)}`);
      transientFailures = 0;
    } catch (err) {
      if ((err?.status === 0 || err?.status >= 500) && !state.cancelled && transientFailures < 4) {
        transientFailures += 1;
        await delay(1500);
        continue;
      }
      throw err;
    }
    if (state.cancelled) throw new CancelledError();
    onProgress(job);
    if (job.status === 'done') return job;
    if (job.status === 'failed' || job.status === 'cancelled' || job.status === 'interrupted') throw new JobError(job);
    await delay(1400);
  }
}

async function cancelActiveJob() {
  if (state.cancelled) return;
  state.cancelled = true;
  const cancel = $('cancelBtn');
  cancel.disabled = true;
  cancel.classList.add('is-busy');
  cancel.textContent = 'Stopping…';
  if (state.activeJobId) {
    await vbFetch(`/dub/jobs/${encodeURIComponent(state.activeJobId)}/cancel`, { method: 'POST' }).catch(() => {});
  }
}

/* ---------- Workflow: review ---------- */

function autoGrow(textarea) {
  textarea.style.height = 'auto';
  textarea.style.height = `${Math.min(textarea.scrollHeight, 168)}px`;
}

function includedLines() {
  return state.lines.filter((line) => line.keep && line.text.trim());
}

function updateReviewControls() {
  const active = includedLines();
  $('reviewCount').textContent = `${active.length} of ${state.lines.length} lines`;
  const button = $('generateBtn');
  if (!button.classList.contains('is-busy')) button.disabled = active.length === 0 || state.busy;
}

function renderReview() {
  const list = $('lineList');
  list.innerHTML = '';
  state.lines.forEach((line, index) => {
    const row = document.createElement('div');
    row.className = `line-row${line.keep ? '' : ' is-off'}`;

    const toggle = document.createElement('label');
    toggle.className = 'line-toggle';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = line.keep;
    checkbox.setAttribute('aria-label', `Narrate line ${index + 1}`);
    checkbox.addEventListener('change', () => {
      line.keep = checkbox.checked;
      row.classList.toggle('is-off', !line.keep);
      updateReviewControls();
    });
    toggle.appendChild(checkbox);

    const body = document.createElement('div');
    body.className = 'line-body';
    const time = document.createElement('span');
    time.className = 'line-time';
    time.textContent = formatRange(line.start, line.end);
    const textarea = document.createElement('textarea');
    textarea.value = line.text;
    textarea.rows = 1;
    textarea.maxLength = 5000;
    textarea.setAttribute('aria-label', `Narration text for line ${index + 1}`);
    textarea.addEventListener('input', () => {
      line.text = textarea.value;
      autoGrow(textarea);
      updateReviewControls();
    });
    body.appendChild(time);
    body.appendChild(textarea);

    row.appendChild(toggle);
    row.appendChild(body);
    list.appendChild(row);
    requestAnimationFrame(() => autoGrow(textarea));
  });

  updateReviewControls();
}

async function generateNarration() {
  if (state.busy || !state.projectId) return;
  const active = includedLines();
  if (!active.length) {
    showToast('Keep at least one line to narrate.');
    return;
  }
  state.busy = true;
  state.cancelled = false;
  state.activeJobId = null;
  updateReviewControls();
  setWorking('Preparing your script', 'Saving your edits and starting the voice engine…', true, 37);
  setButtonBusy($('generateBtn'), true, 'Preparing script…');

  try {
    const edits = state.lines.map((line) => {
      const text = line.text.trim();
      if (!line.keep || !text) return { id: line.id, delete: true };
      return { id: line.id, translation: text };
    });
    await vbJson(
      `/dub/projects/${encodeURIComponent(state.projectId)}/lines`,
      jsonRequest('PATCH', { language: state.language, edits }),
    );
    if (state.cancelled) throw new CancelledError();

    const generation = await vbJson(
      `/dub/projects/${encodeURIComponent(state.projectId)}/generate`,
      jsonRequest('POST', { language: state.language, scope: 'all' }),
    );
    if (!generation?.id) throw new ApiError('Voicebox did not start the narration job.');
    state.activeJobId = generation.id;

    await waitForJob(generation.id, (job) => {
      const percent = 38 + clamp(job.progress || 0, 0, 1) * 44;
      let phase = 'Recording your narration';
      if (job.stage === 'clone') phase = 'Cloning your voice';
      else if (job.stage === 'fit') phase = 'Fitting your voice to the video';
      else if (job.stage === 'autofit') phase = 'Tightening long lines';
      else if (job.stage === 'mix') phase = 'Mixing the soundtrack';
      setProgress(percent, phase, job.message || stageLabel(job), false);
    });
    if (state.cancelled) throw new CancelledError();

    setProgress(84, 'Building your final video', 'Exporting the narrated MP4…', false);
    const exported = await vbJson(
      `/dub/projects/${encodeURIComponent(state.projectId)}/export`,
      jsonRequest('POST', {
        format: 'mp4',
        language: state.language,
        include_original: false,
        overwrite: true,
      }),
    );
    if (!exported?.job?.id) throw new ApiError('Voicebox did not start the MP4 export.');
    state.activeJobId = exported.job.id;

    const finalJob = await waitForJob(exported.job.id, (job) => {
      const percent = 84 + clamp(job.progress || 0, 0, 1) * 13;
      const phase = job.stage === 'fit' ? 'Fitting the final mix' : 'Exporting your MP4';
      setProgress(percent, phase, job.message || stageLabel(job), false);
    });
    const exportId = finalJob?.result?.export_id;
    if (!exportId) throw new ApiError('Voicebox finished the export, but did not return a file.');
    const record = await vbJson(`/dub/exports/${encodeURIComponent(exportId)}`);

    state.exportId = record.id;
    state.busy = false;
    state.activeJobId = null;
    state.cancelled = false;
    setProgress(100, 'Done', 'Your narrated video is ready.', false);
    showDone(record);
    setButtonBusy($('generateBtn'), false);
    updateStartButton();
    showToast('Narration ready.');
  } catch (err) {
    handleWorkflowError(err);
  }
}

function suggestedFileName() {
  const base = state.file?.name.replace(/\.[^.]+$/, '').trim() || 'video';
  return `${base}-narrated.mp4`;
}

function showDone(record) {
  const id = encodeURIComponent(record.id);
  const video = $('resultVideo');
  video.src = `/api/vb/dub/exports/${id}/file?inline=1`;
  video.load();
  const download = $('downloadBtn');
  download.href = `/api/vb/dub/exports/${id}/file?download=1`;
  download.setAttribute('download', suggestedFileName());
  const parts = [suggestedFileName(), 'MP4'];
  if (Number.isFinite(record.size) && record.size > 0) parts.push(formatBytes(record.size));
  parts.push(languageLabel(state.language));
  $('doneMeta').textContent = parts.join(' · ');
  setState('done');
  scrollStatusIntoView();
}

function backToReviewFromError() {
  if (!state.lines.length || !state.projectId) return;
  state.busy = false;
  state.cancelled = false;
  setButtonBusy($('generateBtn'), false);
  setState('review');
  updateReviewControls();
  updateStartButton();
}

/* ---------- Reset ---------- */

async function resetWholeWorkflow({ keepFile = false } = {}) {
  const projectId = state.projectId;
  resetProjectState();
  if (projectId) scheduleProjectCleanup(projectId);
  if (!keepFile) clearFile();
  showIdle();
  updateStartButton();
}

function resetAfterError() {
  resetWholeWorkflow({ keepFile: true });
  showToast('Ready to try again.');
}

/* ---------- Event wiring ---------- */

function bindEvents() {
  populateNarrationLanguages();
  populateVoiceLanguages();

  $('loginForm').addEventListener('submit', onLoginSubmit);
  $('logoutBtn').addEventListener('click', onLogout);
  $('retryEngineBtn').addEventListener('click', refreshEngine);

  $('voiceSelect').addEventListener('change', onVoiceChange);
  $('addVoiceBtn').addEventListener('click', openVoiceDialog);

  $('dropzone').addEventListener('click', () => $('videoInput').click());
  $('dropzone').addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      $('videoInput').click();
    }
  });
  $('videoInput').addEventListener('change', () => chooseVideoFile($('videoInput').files?.[0]));
  $('replaceFileBtn').addEventListener('click', () => $('videoInput').click());
  $('fileVideo').addEventListener('loadedmetadata', onFileMetadata);
  $('fileVideo').addEventListener('error', () => {
    if (state.file) $('fileMeta').textContent = formatBytes(state.file.size);
  });

  const dropzone = $('dropzone');
  for (const type of ['dragenter', 'dragover']) {
    dropzone.addEventListener(type, (event) => {
      event.preventDefault();
      dropzone.classList.add('is-dragging');
    });
  }
  for (const type of ['dragleave', 'dragend']) {
    dropzone.addEventListener(type, (event) => {
      event.preventDefault();
      dropzone.classList.remove('is-dragging');
    });
  }
  dropzone.addEventListener('drop', (event) => {
    event.preventDefault();
    dropzone.classList.remove('is-dragging');
    const file = Array.from(event.dataTransfer?.files || [])[0];
    if (file) chooseVideoFile(file);
  });

  $('languageSelect').addEventListener('change', () => {
    state.language = $('languageSelect').value;
    localStorage.setItem(LS_LANGUAGE, state.language);
  });
  $('keepOriginal').addEventListener('change', () => {
    $('voiceOnlyNote').hidden = $('keepOriginal').checked;
  });
  $('consent').addEventListener('change', updateStartButton);
  $('startBtn').addEventListener('click', startNarration);
  $('cancelBtn').addEventListener('click', cancelActiveJob);
  $('generateBtn').addEventListener('click', generateNarration);
  $('reviewResetBtn').addEventListener('click', () => resetWholeWorkflow({ keepFile: true }));
  $('newVideoBtn').addEventListener('click', () => resetWholeWorkflow({ keepFile: false }));
  $('retryBtn').addEventListener('click', resetAfterError);
  $('errorBackBtn').addEventListener('click', backToReviewFromError);

  $('voiceForm').addEventListener('submit', onVoiceSubmit);
  $('closeVoiceDialog').addEventListener('click', closeVoiceDialog);
  $('cancelVoiceBtn').addEventListener('click', closeVoiceDialog);
  $('chooseSampleBtn').addEventListener('click', () => $('voiceSampleInput').click());
  $('voiceSampleInput').addEventListener('change', onSampleChosen);
  $('recordBtn').addEventListener('click', toggleRecording);
  $('voiceDialog').addEventListener('click', (event) => {
    if (event.target === $('voiceDialog')) closeVoiceDialog();
  });
  $('voiceDialog').addEventListener('cancel', (event) => {
    event.preventDefault();
    closeVoiceDialog();
  });

  document.addEventListener('visibilitychange', () => {
    // Nothing to do: polling resumes by itself when the tab comes back.
  });
}

document.addEventListener('DOMContentLoaded', () => {
  bindEvents();
  checkSession();
});
