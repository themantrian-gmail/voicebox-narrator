import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {
  DEFAULT_VOICEBOX_URL,
  createBackendConfig,
  normalizeVoiceboxUrl,
  runDiagnostics,
} from '../lib/voicebox.mjs';
import { startMockVoicebox } from './helpers/mock-voicebox.mjs';

const FAST = { health: 700, models: 700, engines: 700, capabilities: 700, filesystem: 700 };
const QUICK = { health: 120, models: 120, engines: 120, capabilities: 120, filesystem: 120 };

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function closeServer(server) {
  server.closeAllConnections?.();
  return new Promise((resolve) => server.close(resolve));
}

test('backend address validation accepts private addresses and rejects credentials and paths', () => {
  assert.equal(normalizeVoiceboxUrl('127.0.0.1:17493'), 'http://127.0.0.1:17493');
  assert.equal(normalizeVoiceboxUrl('  http://127.0.0.1:17493/  '), 'http://127.0.0.1:17493');
  assert.equal(normalizeVoiceboxUrl('http://100.64.1.20:17493'), 'http://100.64.1.20:17493');
  assert.equal(normalizeVoiceboxUrl('https://laptop.tailnet.ts.net'), 'https://laptop.tailnet.ts.net');
  assert.equal(normalizeVoiceboxUrl('http://localhost:17600'), 'http://localhost:17600');

  for (const bad of [
    '',
    '   ',
    'ftp://127.0.0.1:17493',
    'http://user:secret@127.0.0.1:17493',
    'http://127.0.0.1:17493/some/path',
    'http://127.0.0.1:17493/?token=secret',
    'http://127.0.0.1:17493/#fragment',
  ]) {
    assert.throws(() => normalizeVoiceboxUrl(bad), `expected rejection: ${bad || '(empty)'}`);
  }

  assert.throws(
    () => normalizeVoiceboxUrl('http://user:secret@127.0.0.1:17493'),
    (err) => /user name or password/.test(err.message) && !err.message.includes('secret'),
  );
});

test('backend settings stay on the server and environment wins', () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'narrator-config-'));
  try {
    const fresh = createBackendConfig({ configDir, env: {} });
    assert.equal(fresh.getUrl(), DEFAULT_VOICEBOX_URL);
    assert.deepEqual(fresh.getInfo(), { source: 'default', editable: true });

    fresh.setUrl('100.64.1.20:17493');
    assert.equal(fresh.getUrl(), 'http://100.64.1.20:17493');
    assert.deepEqual(fresh.getInfo(), { source: 'file', editable: true });

    const configFile = path.join(configDir, 'config.json');
    const saved = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    assert.equal(saved.voiceboxUrl, 'http://100.64.1.20:17493');
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(configFile).mode & 0o777, 0o600);
    }

    const reloaded = createBackendConfig({ configDir, env: {} });
    assert.equal(reloaded.getUrl(), 'http://100.64.1.20:17493');
    assert.equal(reloaded.getInfo().source, 'file');

    const pinned = createBackendConfig({ configDir, env: { VOICEBOX_URL: 'http://127.0.0.1:17600' } });
    assert.equal(pinned.getUrl(), 'http://127.0.0.1:17600');
    assert.deepEqual(pinned.getInfo(), { source: 'env', editable: false });
    assert.throws(() => pinned.setUrl('http://127.0.0.1:17493'), (err) => err.code === 'voicebox_url_pinned');

    assert.throws(
      () => createBackendConfig({ configDir, env: { VOICEBOX_URL: 'http://user:secret@127.0.0.1:17493' } }),
      (err) => !err.message.includes('secret'),
    );

    fs.writeFileSync(configFile, '{not json');
    const recovered = createBackendConfig({ configDir, env: {} });
    assert.equal(recovered.getUrl(), DEFAULT_VOICEBOX_URL);
    assert.equal(recovered.getInfo().source, 'default');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('diagnostics maps real Voicebox replies to the five checks', async () => {
  const mock = await startMockVoicebox();
  try {
    const ready = await runDiagnostics(mock.url, { language: 'en', timeouts: FAST });
    assert.equal(ready.ok, true);
    assert.deepEqual(Object.keys(ready.checks), ['backend', 'engine', 'models', 'tts', 'rendering']);
    for (const [name, check] of Object.entries(ready.checks)) {
      assert.equal(check.ok, true, name);
      assert.equal(check.state, 'ready', name);
      assert.ok(check.detail.length > 5, name);
    }
    assert.match(ready.checks.models.detail, /Whisper [Bb]ase/);
    assert.match(ready.checks.models.detail, /Chatterbox/);
    assert.match(ready.checks.tts.detail, /Chatterbox/);
    assert.match(ready.checks.rendering.detail, /FFmpeg/);
    assert.match(ready.checks.rendering.detail, /63 GB/);
    const readyText = JSON.stringify(ready);
    assert.ok(!readyText.includes(mock.url));
    assert.ok(!readyText.includes(`:${mock.port}`));
    assert.ok(!readyText.includes('127.0.0.1'));

    // Only Qwen3-TTS 0.6B and a Whisper model are installed.
    for (const model of mock.state.models) {
      model.downloaded = model.model_name === 'whisper-base' || model.model_name === 'qwen-tts-0.6B';
    }
    const hindi = await runDiagnostics(mock.url, { language: 'hi', timeouts: FAST });
    assert.equal(hindi.checks.models.ok, true);
    assert.equal(hindi.checks.tts.ok, false);
    assert.match(hindi.checks.tts.detail, /cannot speak the selected language \(hi\)/);
    assert.match(hindi.checks.tts.detail, /Install Chatterbox/);
    assert.equal(hindi.ok, false);

    const english = await runDiagnostics(mock.url, { language: 'en', timeouts: FAST });
    assert.equal(english.checks.tts.ok, true);
    assert.match(english.checks.tts.detail, /Qwen/);
    assert.equal(english.ok, true);

    const ukrainian = await runDiagnostics(mock.url, { language: 'uk', timeouts: FAST });
    assert.equal(ukrainian.checks.tts.ok, false);
    assert.match(ukrainian.checks.tts.detail, /Pick another narration language/);
    assert.doesNotMatch(ukrainian.checks.tts.detail, /Install Chatterbox/);

    for (const model of mock.state.models) model.downloaded = false;
    const none = await runDiagnostics(mock.url, { language: 'en', timeouts: FAST });
    assert.equal(none.checks.models.ok, false);
    assert.equal(none.checks.tts.ok, false);
    assert.equal(none.checks.rendering.ok, true);
    assert.deepEqual(none.checks.models.missing, ['Whisper base or turbo', 'Chatterbox or Qwen3-TTS 1.7B']);
    assert.match(none.checks.models.detail, /No speech or voice models/);

    // A model that is installed but unavailable on this backend does not count.
    for (const model of mock.state.models) {
      model.downloaded = model.model_name === 'chatterbox-tts' || model.model_name === 'whisper-base';
    }
    const chatterbox = mock.state.models.find((model) => model.model_name === 'chatterbox-tts');
    chatterbox.available = false;
    const unavailable = await runDiagnostics(mock.url, { language: 'en', timeouts: FAST });
    assert.equal(unavailable.checks.tts.ok, false);
    assert.equal(unavailable.checks.models.ok, false);
    assert.deepEqual(unavailable.checks.models.missing, ['Chatterbox or Qwen3-TTS 1.7B']);
    chatterbox.available = true;
    for (const model of mock.state.models) model.downloaded = true;

    // Rendering needs FFmpeg, the export stage and writable storage.
    mock.state.ffmpeg = false;
    const noFfmpeg = await runDiagnostics(mock.url, { language: 'en', timeouts: FAST });
    assert.equal(noFfmpeg.checks.rendering.ok, false);
    assert.match(noFfmpeg.checks.rendering.detail, /FFmpeg is not available/);
    mock.state.ffmpeg = true;
    mock.state.filesystemHealthy = false;
    const noSpace = await runDiagnostics(mock.url, { language: 'en', timeouts: FAST });
    assert.equal(noSpace.checks.rendering.ok, false);
    assert.match(noSpace.checks.rendering.detail, /500 MB/);
    mock.state.filesystemHealthy = true;

    mock.state.healthStatus = 'degraded';
    const degraded = await runDiagnostics(mock.url, { language: 'en', timeouts: FAST });
    assert.equal(degraded.checks.backend.ok, true);
    assert.equal(degraded.checks.engine.ok, false);
    assert.match(degraded.checks.engine.detail, /degraded/);
  } finally {
    await closeServer(mock.server);
  }
});

test('diagnostics reports a health timeout with no backend address', async () => {
  const hanging = http.createServer(() => {
    // Accept the request and never answer.
  });
  const port = await listen(hanging);
  const started = Date.now();
  try {
    const result = await runDiagnostics(`http://127.0.0.1:${port}`, { language: 'en', timeouts: QUICK });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 2500, `timeout took too long: ${elapsed} ms`);
    assert.equal(result.ok, false);
    assert.equal(result.checks.backend.ok, false);
    assert.match(result.checks.backend.detail, /did not answer in time/);
    for (const key of ['engine', 'models', 'tts', 'rendering']) {
      assert.equal(result.checks[key].state, 'unknown', key);
      assert.equal(result.checks[key].ok, false, key);
    }
    const text = JSON.stringify(result);
    assert.ok(!text.includes(`127.0.0.1:${port}`));
    assert.ok(!text.includes('http://'));
  } finally {
    await closeServer(hanging);
  }
});

test('diagnostics rejects a web page that is not Voicebox', async () => {
  const web = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><title>Some other app</title>');
  });
  const port = await listen(web);
  try {
    const result = await runDiagnostics(`http://127.0.0.1:${port}`, { language: 'en', timeouts: QUICK });
    assert.equal(result.ok, false);
    assert.equal(result.checks.backend.ok, false);
    assert.match(result.checks.backend.detail, /not with Voicebox health data/);
    assert.equal(result.checks.engine.state, 'unknown');
    assert.ok(!JSON.stringify(result).includes(`127.0.0.1:${port}`));
  } finally {
    await closeServer(web);
  }
});
