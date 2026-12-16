// Server-side Voicebox connection settings and diagnostics.
//
// The backend address is private to the Narrator server. It is never sent to
// the browser and is never part of the public portal configuration.
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_VOICEBOX_URL = 'http://127.0.0.1:17493';

// Voicebox's automatic voice choice for cloned voices, in its own preference order.
// See backend/services/dub/voice.py (CLONE_ENGINES).
const CLONE_TTS_NAMES = ['chatterbox-tts', 'qwen-tts-1.7B', 'qwen-tts-0.6B'];

const FALLBACK_TTS_LANGUAGES = {
  'chatterbox-tts': [
    'zh', 'en', 'ja', 'ko', 'de', 'fr', 'ru', 'pt', 'es', 'it', 'he', 'ar',
    'da', 'el', 'fi', 'hi', 'ms', 'nl', 'no', 'pl', 'sv', 'sw', 'tr',
  ],
  'qwen-tts-1.7B': ['zh', 'en', 'ja', 'ko', 'de', 'fr', 'ru', 'pt', 'es', 'it'],
  'qwen-tts-0.6B': ['zh', 'en', 'ja', 'ko', 'de', 'fr', 'ru', 'pt', 'es', 'it'],
};

const FALLBACK_TTS_LABELS = {
  'chatterbox-tts': 'Chatterbox (many languages)',
  'qwen-tts-1.7B': 'Qwen3-TTS 1.7B',
  'qwen-tts-0.6B': 'Qwen3-TTS 0.6B',
};

const STT_LABELS = {
  'whisper-turbo': 'Whisper turbo',
  'whisper-large': 'Whisper large',
  'whisper-medium': 'Whisper medium',
  'whisper-small': 'Whisper small',
  'whisper-base': 'Whisper base',
};

export const DEFAULT_DIAGNOSTICS_TIMEOUTS = {
  health: 4000,
  models: 8000,
  engines: 8000,
  capabilities: 8000,
  filesystem: 8000,
};

const URL_ERROR =
  'Enter the Voicebox address as http://host:port or https://host. Do not include a user name, password, path, query, or fragment.';

/**
 * Validate a backend address and return its origin without a trailing slash.
 * Throws an Error with a short message the user can act on.
 */
export function normalizeVoiceboxUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('Enter the Voicebox address.');
  }
  let input = raw.trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(input)) input = `http://${input}`;
  let url;
  try {
    url = new URL(input);
  } catch {
    throw new Error(URL_ERROR);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('The Voicebox address must start with http:// or https://.');
  }
  if (url.username || url.password) {
    throw new Error('Do not put a user name or password in the Voicebox address. Keep credentials on the server.');
  }
  if (url.search || url.hash) {
    throw new Error('Do not add a query or fragment to the Voicebox address.');
  }
  if ((url.pathname && url.pathname !== '/') || !url.hostname) {
    throw new Error(URL_ERROR);
  }
  return url.origin;
}

function readSavedConfig(configFile) {
  try {
    const data = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) return {};
    return data;
  } catch {
    return {};
  }
}

/**
 * Backend settings live on the server only:
 *   - VOICEBOX_URL (environment) wins and is read-only in the studio.
 *   - Otherwise .narrator/config.json (voiceboxUrl) is used.
 *   - Otherwise the local default http://127.0.0.1:17493 is used.
 * getInfo() never includes the address.
 */
export function createBackendConfig({ configDir, env = process.env }) {
  const configFile = path.join(configDir, 'config.json');
  let current;

  const fromEnv = typeof env.VOICEBOX_URL === 'string' ? env.VOICEBOX_URL.trim() : '';
  if (fromEnv) {
    current = { url: normalizeVoiceboxUrl(fromEnv), source: 'env' };
  } else {
    const saved = readSavedConfig(configFile);
    let savedUrl = null;
    if (typeof saved.voiceboxUrl === 'string' && saved.voiceboxUrl.trim()) {
      try {
        savedUrl = normalizeVoiceboxUrl(saved.voiceboxUrl);
      } catch {
        savedUrl = null;
      }
    }
    current = savedUrl
      ? { url: savedUrl, source: 'file' }
      : { url: DEFAULT_VOICEBOX_URL, source: 'default' };
  }

  return {
    configFile,
    getUrl() {
      return current.url;
    },
    getInfo() {
      return { source: current.source, editable: current.source !== 'env' };
    },
    setUrl(raw) {
      if (current.source === 'env') {
        const error = new Error(
          'The Voicebox address is set with VOICEBOX_URL on the Narrator server. Change it there, then restart Narrator.',
        );
        error.code = 'voicebox_url_pinned';
        throw error;
      }
      const url = normalizeVoiceboxUrl(raw);
      const existing = readSavedConfig(configFile);
      const next = { ...existing, voiceboxUrl: url };
      fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
      const temp = `${configFile}.${process.pid}.tmp`;
      fs.writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(temp, configFile);
      current = { url, source: 'file' };
      return { source: current.source, editable: true };
    },
  };
}

function networkCode(error) {
  return error?.cause?.code || error?.code || null;
}

/** One JSON request to Voicebox with a hard timeout for the whole reply. */
export async function fetchVoiceboxJson(baseUrl, apiPath, { timeoutMs = 6000 } = {}) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const startedAt = Date.now();
  try {
    const response = await fetch(`${baseUrl}${apiPath}`, {
      headers: { accept: 'application/json', 'user-agent': 'Voicebox-Narrator/1.0' },
      redirect: 'manual',
      signal: controller.signal,
    });
    const text = await response.text();
    const elapsedMs = Date.now() - startedAt;
    if (!response.ok) {
      return { ok: false, error: 'http', status: response.status, elapsedMs };
    }
    let data;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      return { ok: false, error: 'invalid', status: response.status, elapsedMs };
    }
    if (data === null || typeof data !== 'object') {
      return { ok: false, error: 'invalid', status: response.status, elapsedMs };
    }
    return { ok: true, status: response.status, data, elapsedMs };
  } catch (error) {
    const elapsedMs = Date.now() - startedAt;
    if (timedOut) return { ok: false, error: 'timeout', elapsedMs };
    return { ok: false, error: 'network', code: networkCode(error), elapsedMs };
  } finally {
    clearTimeout(timer);
  }
}

function describeFailure(result) {
  if (!result) return 'no answer';
  if (result.error === 'timeout') return 'no answer in time';
  if (result.error === 'http') return `HTTP ${result.status}`;
  if (result.error === 'invalid') return 'a reply that was not Voicebox data';
  if (result.error === 'network') {
    const code = result.code ? ` (${result.code})` : '';
    return `a network error${code}`;
  }
  return 'an unknown error';
}

function healthFailureDetail(result) {
  if (result.error === 'timeout') {
    return 'Voicebox did not answer in time. Check that the laptop is awake, Voicebox is running, and Tailscale is connected on both devices.';
  }
  if (result.error === 'http') {
    if (result.status === 403) {
      return 'Voicebox refused the connection (HTTP 403). Check that its address and allowed hosts match this Narrator server.';
    }
    return `Voicebox answered with HTTP ${result.status}. Check that Voicebox is ready and the backend address is correct.`;
  }
  if (result.error === 'invalid') {
    return 'The backend answered, but not with Voicebox health data. Check that the address and port point to the Voicebox API.';
  }
  if (result.error === 'network') {
    const code = result.code || '';
    if (code === 'ECONNREFUSED') {
      return 'The Voicebox backend refused the connection. Start Voicebox on the laptop, then check again.';
    }
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
      return 'The backend address could not be found. Check the address and your Tailscale connection.';
    }
    return 'Narrator could not reach Voicebox. Check that Voicebox is running, the backend address is correct, and Tailscale is connected.';
  }
  return 'Narrator could not reach Voicebox.';
}

function makeCheck(label, state, detail, extra = {}) {
  return { label, ok: state === 'ready', state, detail, ...extra };
}

function unknownCheck(label, detail) {
  return makeCheck(label, 'unknown', detail);
}

function modelLabel(model, engineInfo) {
  return (
    engineInfo.get(model.model_name)?.display_name ||
    model.display_name ||
    STT_LABELS[model.model_name] ||
    FALLBACK_TTS_LABELS[model.model_name] ||
    model.model_name
  );
}

function languagesFor(modelName, engineInfo) {
  const languages = engineInfo.get(modelName)?.languages;
  if (Array.isArray(languages) && languages.length) return languages.map(String);
  return FALLBACK_TTS_LANGUAGES[modelName] || [];
}

/**
 * Check the real Voicebox endpoints and return five plain results:
 * backend, engine, models, tts, rendering.
 * baseUrl and the private backend address are never included in the reply.
 */
export async function runDiagnostics(baseUrl, { language = 'en', timeouts = {} } = {}) {
  const limits = { ...DEFAULT_DIAGNOSTICS_TIMEOUTS, ...timeouts };
  const langBase = String(language || 'en').split('-')[0].toLowerCase() || 'en';
  const checkedAt = new Date().toISOString();

  const health = await fetchVoiceboxJson(baseUrl, '/health', { timeoutMs: limits.health });
  if (!health.ok) {
    const detail = healthFailureDetail(health);
    return {
      ok: false,
      checkedAt,
      language: langBase,
      checks: {
        backend: makeCheck('Backend reachable', 'failed', detail),
        engine: unknownCheck('Voicebox engine available', 'Cannot check until the backend is reachable.'),
        models: unknownCheck('Models available', 'Cannot check until the backend is reachable.'),
        tts: unknownCheck('TTS generation available', 'Cannot check until the backend is reachable.'),
        rendering: unknownCheck('Rendering status', 'Cannot check until the backend is reachable.'),
      },
    };
  }
  if (typeof health.data.status !== 'string') {
    return {
      ok: false,
      checkedAt,
      language: langBase,
      checks: {
        backend: makeCheck(
          'Backend reachable',
          'failed',
          'The backend answered, but not with Voicebox data. Check the address and port.',
        ),
        engine: unknownCheck('Voicebox engine available', 'Cannot check until Voicebox answers.'),
        models: unknownCheck('Models available', 'Cannot check until Voicebox answers.'),
        tts: unknownCheck('TTS generation available', 'Cannot check until Voicebox answers.'),
        rendering: unknownCheck('Rendering status', 'Cannot check until Voicebox answers.'),
      },
    };
  }

  const [modelsResult, enginesResult, capabilitiesResult, filesystemResult] = await Promise.all([
    fetchVoiceboxJson(baseUrl, '/models/status', { timeoutMs: limits.models }),
    fetchVoiceboxJson(baseUrl, '/engines', { timeoutMs: limits.engines }),
    fetchVoiceboxJson(baseUrl, '/dub/capabilities', { timeoutMs: limits.capabilities }),
    fetchVoiceboxJson(baseUrl, '/health/filesystem', { timeoutMs: limits.filesystem }),
  ]);

  const backend = makeCheck('Backend reachable', 'ready', 'Narrator reached the Voicebox backend.');
  const healthy = health.data.status === 'healthy';
  const gpuNote =
    health.data.gpu_available === true
      ? ' A GPU is available.'
      : health.data.gpu_available === false
        ? ' No GPU is reported, so speech will be slower.'
        : '';
  const engine = healthy
    ? makeCheck('Voicebox engine available', 'ready', `Voicebox reports that its engine is healthy.${gpuNote}`)
    : makeCheck(
        'Voicebox engine available',
        'failed',
        `Voicebox answered with engine status "${String(health.data.status).slice(0, 60)}". Open Voicebox on the laptop and check its engine.`,
      );

  const engineInfo = new Map();
  if (enginesResult.ok && Array.isArray(enginesResult.data.engines)) {
    for (const item of enginesResult.data.engines) {
      for (const model of Array.isArray(item.models) ? item.models : []) {
        if (!model?.model_name) continue;
        engineInfo.set(model.model_name, {
          display_name: model.display_name || null,
          languages: Array.isArray(model.languages) ? model.languages : [],
        });
      }
    }
  }

  let models;
  let tts;
  let sttModels = [];
  let cloneTtsModels = [];

  if (!modelsResult.ok || !Array.isArray(modelsResult.data.models)) {
    const failedDetail = `Could not read Voicebox's model list: ${describeFailure(modelsResult)}.`;
    models = unknownCheck('Models available', failedDetail);
    tts = unknownCheck('TTS generation available', failedDetail);
  } else {
    const downloaded = modelsResult.data.models.filter((model) => model && model.downloaded === true);
    const usable = downloaded.filter((model) => model.available !== false);
    sttModels = usable.filter(
      (model) => model.engine === 'whisper' || String(model.model_name || '').startsWith('whisper-'),
    );
    cloneTtsModels = usable.filter((model) => CLONE_TTS_NAMES.includes(model.model_name));

    const installed = [
      ...sttModels.map((model) => ({
        name: model.model_name,
        label: modelLabel(model, engineInfo),
        kind: 'speech',
      })),
      ...cloneTtsModels.map((model) => ({
        name: model.model_name,
        label: modelLabel(model, engineInfo),
        kind: 'voice',
      })),
    ];
    const missing = [];
    if (!sttModels.length) missing.push('Whisper base or turbo');
    if (!cloneTtsModels.length) missing.push('Chatterbox or Qwen3-TTS 1.7B');

    let modelsDetail = installed.length
      ? `Installed: ${installed.map((item) => item.label).join(', ')}.`
      : 'No speech or voice models for this studio are installed.';
    if (missing.length) {
      modelsDetail += ` Missing: ${missing.join(', ')}. Download ${missing.length > 1 ? 'them' : 'it'} in Voicebox → Models.`;
    }
    models = makeCheck('Models available', missing.length ? 'failed' : 'ready', modelsDetail, {
      installed,
      missing,
    });

    if (!cloneTtsModels.length) {
      tts = makeCheck(
        'TTS generation available',
        'failed',
        'No cloned-voice model is installed. Download Chatterbox or Qwen3-TTS 1.7B in Voicebox → Models.',
        { supportedLanguage: false },
      );
    } else {
      const supported = cloneTtsModels.filter((model) =>
        languagesFor(model.model_name, engineInfo).includes(langBase),
      );
      if (supported.length) {
        const labels = supported.map((model) => modelLabel(model, engineInfo));
        tts = makeCheck(
          'TTS generation available',
          'ready',
          `Ready: ${labels.join(' or ')} can speak this language. Voicebox picks the voice model automatically.`,
          { supportedLanguage: true },
        );
      } else {
        const chatterbox = languagesFor('chatterbox-tts', engineInfo);
        const qwen = languagesFor('qwen-tts-1.7B', engineInfo);
        const anyAutoModel = [...new Set([...chatterbox, ...qwen])].includes(langBase);
        const chatterboxInstalled = cloneTtsModels.some((model) => model.model_name === 'chatterbox-tts');
        let remedy;
        if (!anyAutoModel) {
          remedy = 'Pick another narration language.';
        } else if (!chatterboxInstalled && chatterbox.includes(langBase)) {
          remedy = 'Install Chatterbox in Voicebox → Models, or pick another narration language.';
        } else {
          remedy = 'Pick another narration language.';
        }
        tts = makeCheck(
          'TTS generation available',
          'failed',
          `The installed voice model cannot speak the selected language (${langBase}). ${remedy}`,
          { supportedLanguage: false },
        );
      }
    }
  }

  let rendering;
  if (!capabilitiesResult.ok || !capabilitiesResult.data) {
    rendering = unknownCheck(
      'Rendering status',
      `Could not read Voicebox's rendering status: ${describeFailure(capabilitiesResult)}.`,
    );
  } else {
    const capabilities = capabilitiesResult.data;
    const ffmpegReady = capabilities.ffmpeg === true;
    const exportReady = Array.isArray(capabilities.stages) && capabilities.stages.includes('export');
    if (!ffmpegReady) {
      rendering = makeCheck(
        'Rendering status',
        'failed',
        'FFmpeg is not available in Voicebox. Install FFmpeg or use the Voicebox desktop installer, then restart Voicebox.',
        { ffmpeg: false },
      );
    } else if (!exportReady) {
      rendering = makeCheck(
        'Rendering status',
        'failed',
        'Voicebox did not list its MP4 export stage. Update Voicebox, then check again.',
        { ffmpeg: true },
      );
    } else if (!filesystemResult.ok || !filesystemResult.data) {
      rendering = unknownCheck(
        'Rendering status',
        `FFmpeg is ready, but Narrator could not check Voicebox's storage: ${describeFailure(filesystemResult)}.`,
      );
    } else if (filesystemResult.data.healthy !== true) {
      rendering = makeCheck(
        'Rendering status',
        'failed',
        "Voicebox's data folder is not writable or the laptop has less than 500 MB free. Free some disk space, then try again.",
        { ffmpeg: true },
      );
    } else {
      const freeMb = Number(filesystemResult.data.disk_free_mb);
      let freeNote = '';
      if (Number.isFinite(freeMb) && freeMb > 0) {
        freeNote =
          freeMb >= 1024
            ? ` Free space: ${(freeMb / 1024).toFixed(freeMb >= 10240 ? 0 : 1)} GB.`
            : ` Free space: ${Math.round(freeMb)} MB.`;
      }
      rendering = makeCheck(
        'Rendering status',
        'ready',
        `FFmpeg and MP4 export are ready.${freeNote}`,
        { ffmpeg: true },
      );
    }
  }

  const checks = { backend, engine, models, tts, rendering };
  return {
    ok: Object.values(checks).every((item) => item.ok),
    checkedAt,
    language: langBase,
    checks,
  };
}

/** Quick health probe for /api/health. Never throws. */
export async function checkVoicebox(baseUrl, timeoutMs = 2500) {
  const result = await fetchVoiceboxJson(baseUrl, '/health', { timeoutMs });
  return Boolean(result.ok && typeof result.data?.status === 'string' && result.data.status === 'healthy');
}
