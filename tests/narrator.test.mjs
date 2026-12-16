import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMockVoicebox } from './helpers/mock-voicebox.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ACCESS_CODE = 'TEST-CODE-1234';

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

function startNarrator({ port, voiceboxUrl, env = {}, configDir } = {}) {
  const configPath = configDir || fs.mkdtempSync(path.join(os.tmpdir(), 'narrator-test-'));
  const childEnv = {
    ...process.env,
    PORT: String(port),
    HOST: '127.0.0.1',
    ACCESS_CODE,
    NARRATOR_CONFIG_DIR: configPath,
    ...env,
  };
  if (voiceboxUrl !== undefined) childEnv.VOICEBOX_URL = voiceboxUrl;
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: ROOT,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => {
    output += chunk.toString();
  });
  child.stderr.on('data', (chunk) => {
    output += chunk.toString();
  });
  const ready = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Narrator did not start:\n${output}`)), 8000);
    const check = () => {
      if (output.includes('Voicebox Narrator is running')) {
        clearTimeout(timeout);
        resolve();
      }
    };
    child.stdout.on('data', check);
    child.once('exit', (code) => {
      clearTimeout(timeout);
      reject(new Error(`Narrator exited with ${code}:\n${output}`));
    });
  });
  return { child, ready, configDir: configPath, getOutput: () => output };
}

async function login(base, code = ACCESS_CODE) {
  const response = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  assert.equal(response.status, 200);
  return (response.headers.getSetCookie?.()[0] || response.headers.get('set-cookie') || '').split(';')[0];
}

function removeConfigDir(configDir) {
  fs.rmSync(configDir, { recursive: true, force: true });
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('Narrator local server: gate, proxy, voice sample, full video workflow', async (t) => {
  const mock = await startMockVoicebox();
  const port = await freePort();
  const narrator = startNarrator({ port, voiceboxUrl: mock.url });
  const base = `http://127.0.0.1:${port}`;
  let cookie = '';

  const api = (pathname, options = {}) =>
    fetch(`${base}${pathname}`, {
      ...options,
      headers: { ...(options.headers || {}), ...(cookie ? { cookie } : {}) },
    });

  try {
    await narrator.ready;

    await t.test('static app is served without a session and asks for an access code', async () => {
      const page = await fetch(`${base}/`);
      assert.equal(page.status, 200);
      assert.match(page.headers.get('content-type'), /text\/html/);
      const html = await page.text();
      assert.match(html, /Narrator for Voicebox/);

      const session = await api('/api/session');
      assert.deepEqual(await session.json(), { authenticated: false });
    });

    await t.test('private APIs reject a signed-out caller', async () => {
      for (const pathname of ['/api/health', '/api/diagnostics', '/api/vb/profiles']) {
        const response = await api(pathname);
        assert.equal(response.status, 401, pathname);
      }
    });

    await t.test('login rejects a wrong code and accepts the right one', async () => {
      const wrong = await api('/api/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: 'WRONG-CODE-0000' }),
      });
      assert.equal(wrong.status, 401);

      const right = await api('/api/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: ACCESS_CODE }),
      });
      assert.equal(right.status, 200);
      const setCookie = right.headers.getSetCookie?.()[0] || right.headers.get('set-cookie') || '';
      assert.match(setCookie, /narrator_session=/);
      assert.match(setCookie, /HttpOnly/);
      cookie = setCookie.split(';')[0];

      const session = await api('/api/session');
      assert.deepEqual(await session.json(), { authenticated: true });
    });

    await t.test('health reports the Voicebox connection', async () => {
      const response = await api('/api/health');
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { ok: true, voicebox: true });
    });

    await t.test('diagnostics checks real readiness endpoints and hides the backend address', async () => {
      const response = await api('/api/diagnostics?lang=en');
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      const text = await response.text();
      const diag = JSON.parse(text);
      assert.equal(diag.ok, true);
      for (const key of ['backend', 'engine', 'models', 'tts', 'rendering']) {
        assert.equal(diag.checks[key].ok, true, key);
        assert.equal(diag.checks[key].state, 'ready', key);
      }
      assert.deepEqual(diag.config, { source: 'env', editable: false });
      assert.ok(!text.includes(mock.url));
      assert.ok(!text.includes(`:${mock.port}`));

      const pinned = await api('/api/settings/voicebox', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'http://100.64.1.20:17493' }),
      });
      assert.equal(pinned.status, 409);
      const pinnedBody = await pinned.json();
      assert.match(pinnedBody.error, /VOICEBOX_URL/);
      assert.ok(!JSON.stringify(pinnedBody).includes('100.64.1.20'));
    });

    await t.test('voices are listed through the local proxy', async () => {
      const response = await api('/api/vb/profiles');
      assert.equal(response.status, 200);
      const profiles = await response.json();
      assert.equal(profiles[0].id, 'voice-1');
      assert.equal(profiles[0].voice_type, 'cloned');
    });

    await t.test('a new voice can be created, transcribed, and given a sample through the proxy', async () => {
      const created = await api('/api/vb/profiles', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Studio voice', language: 'en', voice_type: 'cloned' }),
      });
      assert.equal(created.status, 200);
      const profile = await created.json();
      assert.equal(profile.name, 'Studio voice');
      assert.equal(profile.sample_count, 0);

      const transcriptionForm = new FormData();
      transcriptionForm.append('file', new Blob([Buffer.from('fake-audio')], { type: 'audio/webm' }), 'sample.webm');
      transcriptionForm.append('model', 'base');
      transcriptionForm.append('language', 'en');
      const transcription = await api('/api/vb/transcribe', { method: 'POST', body: transcriptionForm });
      assert.equal(transcription.status, 200);
      assert.match((await transcription.json()).text, /This is my voice/);

      const sampleForm = new FormData();
      sampleForm.append('file', new Blob([Buffer.from('fake-audio')], { type: 'audio/webm' }), 'sample.webm');
      sampleForm.append('reference_text', 'This is my voice.');
      const sample = await api(`/api/vb/profiles/${profile.id}/samples`, { method: 'POST', body: sampleForm });
      assert.equal(sample.status, 200);
      assert.equal((await sample.json()).profile_id, profile.id);

      const listed = await (await api('/api/vb/profiles')).json();
      assert.equal(listed.find((item) => item.id === profile.id).sample_count, 1);
    });

    let projectId;
    let language = 'en';
    let reviewLines;

    await t.test('uploading a video starts analysis and returns an editable script', async () => {
      const payload = {
        name: 'work-clip',
        source_language: language,
        target_languages: [language],
        options: {
          voice: 'library',
          voice_profile_id: 'voice-1',
          background: 'voice_over',
          fit_auto: false,
          phrase_pace: true,
        },
        consent: true,
        auto_generate: false,
      };
      const form = new FormData();
      form.append('file', new Blob([Buffer.from('fake-video-data')], { type: 'video/mp4' }), 'work-clip.mp4');
      form.append('payload', JSON.stringify(payload));
      const response = await api('/api/vb/dub/projects', { method: 'POST', body: form });
      assert.equal(response.status, 200);
      const created = await response.json();
      projectId = created.project.id;
      assert.ok(projectId);
      assert.ok(created.job.id);
      assert.equal(mock.state.lastProjectPayload.options.voice_profile_id, 'voice-1');
      assert.equal(mock.state.lastProjectPayload.options.background, 'voice_over');

      let job;
      for (let attempt = 0; attempt < 10; attempt += 1) {
        job = await (await api(`/api/vb/dub/jobs/${created.job.id}`)).json();
        if (job.status === 'done') break;
        await wait(10);
      }
      assert.equal(job.status, 'done');

      const linesResponse = await api(`/api/vb/dub/projects/${projectId}/lines?lang=${language}`);
      assert.equal(linesResponse.status, 200);
      const data = await linesResponse.json();
      reviewLines = data.lines;
      assert.equal(reviewLines.length, 3);
      assert.match(reviewLines[0].source_text, /wooden frame/);
    });

    await t.test('reviewed lines are saved, voiced, exported, and downloadable as inline MP4', async () => {
      const edits = reviewLines.map((line, index) => ({
        id: line.id,
        translation: index === 1 ? 'First, measure every piece two times.' : line.source_text,
      }));
      const saved = await api(`/api/vb/dub/projects/${projectId}/lines`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ language, edits }),
      });
      assert.equal(saved.status, 200);

      const generation = await api(`/api/vb/dub/projects/${projectId}/generate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ language, scope: 'all' }),
      });
      assert.equal(generation.status, 200);
      const generationJob = await generation.json();
      let genState;
      for (let attempt = 0; attempt < 10; attempt += 1) {
        genState = await (await api(`/api/vb/dub/jobs/${generationJob.id}`)).json();
        if (genState.status === 'done') break;
        await wait(10);
      }
      assert.equal(genState.status, 'done');

      const exportStart = await api(`/api/vb/dub/projects/${projectId}/export`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ format: 'mp4', language, include_original: false, overwrite: true }),
      });
      assert.equal(exportStart.status, 200);
      const exportJob = (await exportStart.json()).job;

      let exportState;
      for (let attempt = 0; attempt < 10; attempt += 1) {
        exportState = await (await api(`/api/vb/dub/jobs/${exportJob.id}`)).json();
        if (exportState.status === 'done') break;
        await wait(10);
      }
      assert.equal(exportState.status, 'done');
      const exportId = exportState.result.export_id;
      assert.ok(exportId);

      const record = await (await api(`/api/vb/dub/exports/${exportId}`)).json();
      assert.equal(record.format, 'mp4');
      assert.ok(record.size > 1000);

      const inline = await api(`/api/vb/dub/exports/${exportId}/file?inline=1`);
      assert.equal(inline.status, 200);
      assert.equal(inline.headers.get('content-type'), 'video/mp4');
      assert.equal(inline.headers.get('content-disposition'), 'inline');
      assert.ok((await inline.arrayBuffer()).byteLength > 1000);

      const download = await api(`/api/vb/dub/exports/${exportId}/file?download=1`);
      assert.equal(download.status, 200);
      assert.match(download.headers.get('content-disposition'), /attachment/);
    });

    await t.test('proxy refuses paths that try to leave the configured Voicebox origin', async () => {
      const response = await api('/api/vb//evil.example/health');
      assert.equal(response.status, 400);
    });

    await t.test('signing out closes the session', async () => {
      const logout = await api('/api/logout', { method: 'POST' });
      assert.equal(logout.status, 200);
      const after = await api('/api/vb/profiles');
      assert.equal(after.status, 401);
    });
  } finally {
    narrator.child.kill('SIGTERM');
    await new Promise((resolve) => mock.server.close(resolve));
    removeConfigDir(narrator.configDir);
  }
});

test('Narrator reports a clear error when Voicebox is down', async (t) => {
  const deadPort = await freePort();
  const port = await freePort();
  const narrator = startNarrator({ port, voiceboxUrl: `http://127.0.0.1:${deadPort}` });
  const base = `http://127.0.0.1:${port}`;
  try {
    await narrator.ready;
    const login = await fetch(`${base}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: ACCESS_CODE }),
    });
    const cookie = (login.headers.getSetCookie?.()[0] || login.headers.get('set-cookie') || '').split(';')[0];
    const health = await (await fetch(`${base}/api/health`, { headers: { cookie } })).json();
    assert.equal(health.voicebox, false);

    const proxied = await fetch(`${base}/api/vb/profiles`, { headers: { cookie } });
    assert.equal(proxied.status, 502);
    const body = await proxied.json();
    assert.match(body.error, /Voicebox is not reachable/);
    assert.ok(!JSON.stringify(body).includes(`127.0.0.1:${deadPort}`));

    const diag = await (await fetch(`${base}/api/diagnostics`, { headers: { cookie } })).json();
    assert.equal(diag.checks.backend.ok, false);
    assert.equal(diag.checks.engine.state, 'unknown');
    assert.match(diag.checks.backend.detail, /refused the connection|not reachable/);
    assert.ok(!JSON.stringify(diag).includes(`127.0.0.1:${deadPort}`));
  } finally {
    narrator.child.kill('SIGTERM');
    removeConfigDir(narrator.configDir);
  }
});

test('Narrator returns 504 when Voicebox accepts a request but never answers', async () => {
  const hanging = http.createServer(() => {
    // Never answer.
  });
  await new Promise((resolve) => hanging.listen(0, '127.0.0.1', resolve));
  const voiceboxPort = hanging.address().port;
  const port = await freePort();
  const narrator = startNarrator({
    port,
    voiceboxUrl: `http://127.0.0.1:${voiceboxPort}`,
    env: { VOICEBOX_RESPONSE_TIMEOUT_MS: '150' },
  });
  const base = `http://127.0.0.1:${port}`;
  try {
    await narrator.ready;
    const cookie = await login(base);
    const started = Date.now();
    const response = await fetch(`${base}/api/vb/profiles`, { headers: { cookie } });
    const elapsed = Date.now() - started;
    assert.equal(response.status, 504);
    assert.ok(elapsed < 2500, `proxy timeout took too long: ${elapsed} ms`);
    const body = await response.json();
    assert.equal(body.code, 'voicebox_timeout');
    assert.match(body.error, /did not answer in time/);
    assert.ok(!JSON.stringify(body).includes(`127.0.0.1:${voiceboxPort}`));
  } finally {
    narrator.child.kill('SIGTERM');
    hanging.closeAllConnections?.();
    await new Promise((resolve) => hanging.close(resolve));
    removeConfigDir(narrator.configDir);
  }
});

test('a saved backend address can be changed from the studio without reaching the browser', async () => {
  const mock = await startMockVoicebox();
  const deadPort = await freePort();
  const port = await freePort();
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'narrator-test-'));
  fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({ voiceboxUrl: mock.url }));
  const narrator = startNarrator({ port, env: { VOICEBOX_URL: '' }, configDir });
  const base = `http://127.0.0.1:${port}`;
  try {
    await narrator.ready;
    const cookie = await login(base);
    const api = (pathname, options = {}) =>
      fetch(`${base}${pathname}`, { ...options, headers: { ...(options.headers || {}), cookie } });

    const before = await (await api('/api/diagnostics?lang=en')).json();
    assert.equal(before.ok, true);
    assert.deepEqual(before.config, { source: 'file', editable: true });

    const deadUrl = `http://127.0.0.1:${deadPort}`;
    const changed = await api('/api/settings/voicebox', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: deadUrl, lang: 'en' }),
    });
    assert.equal(changed.status, 200);
    const changedText = await changed.text();
    assert.ok(!changedText.includes(deadUrl));
    assert.ok(!changedText.includes(mock.url));
    const changedBody = JSON.parse(changedText);
    assert.equal(changedBody.saved, true);
    assert.equal(changedBody.diagnostics.checks.backend.ok, false);
    assert.equal(changedBody.diagnostics.config.source, 'file');
    const stored = JSON.parse(fs.readFileSync(path.join(configDir, 'config.json'), 'utf8'));
    assert.equal(stored.voiceboxUrl, deadUrl);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(path.join(configDir, 'config.json')).mode & 0o777, 0o600);
    }

    const bad = await api('/api/settings/voicebox', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'http://user:secret@127.0.0.1:17493' }),
    });
    assert.equal(bad.status, 400);
    const badText = await bad.text();
    assert.ok(!badText.includes('secret'));

    const restored = await api('/api/settings/voicebox', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: mock.url, lang: 'en' }),
    });
    assert.equal(restored.status, 200);
    const restoredBody = await restored.json();
    assert.equal(restoredBody.diagnostics.ok, true);
    assert.equal(restoredBody.diagnostics.config.source, 'file');
  } finally {
    narrator.child.kill('SIGTERM');
    await new Promise((resolve) => mock.server.close(resolve));
    removeConfigDir(configDir);
  }
});
