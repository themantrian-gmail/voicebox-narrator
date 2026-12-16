#!/usr/bin/env node
/**
 * Voicebox Narrator - local server.
 *
 * Serves the Narrator web app and forwards its API calls to the Voicebox
 * backend. By default Voicebox runs on the same computer
 * (http://127.0.0.1:17493). Configure another address with VOICEBOX_URL or
 * with the connection dialog in the studio. The address stays on this server.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { checkVoicebox, createBackendConfig, runDiagnostics } from './lib/voicebox.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');
const CONFIG_DIR = process.env.NARRATOR_CONFIG_DIR
  ? path.resolve(process.env.NARRATOR_CONFIG_DIR)
  : path.join(ROOT, '.narrator');
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '0.0.0.0';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 60 * 1000;
const LOGIN_MAX_FAILURES = 10;

function positiveMs(raw, fallback) {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

const backend = createBackendConfig({ configDir: CONFIG_DIR, env: process.env });

// Time allowed for Voicebox to start answering. Uploads get much longer than
// small API calls. Downloads have no total limit, only an idle watchdog.
const RESPONSE_TIMEOUT_MS = positiveMs(process.env.VOICEBOX_RESPONSE_TIMEOUT_MS, 60_000);
const UPLOAD_TIMEOUT_MS = positiveMs(process.env.VOICEBOX_UPLOAD_TIMEOUT_MS, 30 * 60_000);
const STREAM_IDLE_TIMEOUT_MS = positiveMs(process.env.VOICEBOX_STREAM_IDLE_TIMEOUT_MS, 120_000);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

function loadOrCreateAccessCode() {
  const fromEnv = (process.env.ACCESS_CODE || '').trim();
  if (fromEnv) return fromEnv;
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  const codeFile = path.join(CONFIG_DIR, 'access-code.txt');
  if (fs.existsSync(codeFile)) {
    const existing = fs.readFileSync(codeFile, 'utf8').trim();
    if (existing) return existing;
  }
  const raw = crypto.randomBytes(6).toString('hex').toUpperCase();
  const code = `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
  fs.writeFileSync(codeFile, `${code}\n`, { mode: 0o600 });
  return code;
}

const ACCESS_CODE = loadOrCreateAccessCode();
const ACCESS_CODE_HASH = crypto.createHash('sha256').update(ACCESS_CODE).digest();

function accessCodeMatches(candidate) {
  if (typeof candidate !== 'string') return false;
  const hash = crypto.createHash('sha256').update(candidate.trim()).digest();
  return crypto.timingSafeEqual(hash, ACCESS_CODE_HASH);
}

const sessions = new Map();
const loginFailures = new Map();

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key) out[key] = decodeURIComponent(value);
  }
  return out;
}

function isAuthenticated(req) {
  const token = parseCookies(req.headers.cookie).narrator_session;
  if (!token) return false;
  const expires = sessions.get(token);
  if (!expires) return false;
  if (expires < Date.now()) {
    sessions.delete(token);
    return false;
  }
  return true;
}

function isHttps(req) {
  return req.socket.encrypted === true || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
}

function sessionCookie(req, token) {
  const parts = [
    `narrator_session=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
  ];
  if (isHttps(req)) parts.push('Secure');
  return parts.join('; ');
}

function clearedCookie(req) {
  const parts = ['narrator_session=', 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (isHttps(req)) parts.push('Secure');
  return parts.join('; ');
}

function json(res, status, body, headers = {}) {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': data.length,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...headers,
  });
  res.end(data);
}

async function readJsonBody(req, limit = 4096) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('Request body is too large.');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  return text ? JSON.parse(text) : {};
}

function clientIp(req) {
  return String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || 'unknown';
}

function loginAllowed(req) {
  const entry = loginFailures.get(clientIp(req));
  if (!entry) return true;
  if (entry.resetAt < Date.now()) {
    loginFailures.delete(clientIp(req));
    return true;
  }
  return entry.count < LOGIN_MAX_FAILURES;
}

function recordLoginFailure(req) {
  const ip = clientIp(req);
  const entry = loginFailures.get(ip);
  if (!entry || entry.resetAt < Date.now()) {
    loginFailures.set(ip, { count: 1, resetAt: Date.now() + LOGIN_WINDOW_MS });
  } else {
    entry.count += 1;
  }
}

function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD' });
    res.end();
    return;
  }
  let rel;
  try {
    rel = decodeURIComponent(pathname === '/' ? '/index.html' : pathname);
  } catch {
    res.writeHead(400);
    res.end('Bad request');
    return;
  }
  if (rel.includes('\0')) {
    res.writeHead(400);
    res.end('Bad request');
    return;
  }
  const filePath = path.resolve(PUBLIC_DIR, `.${rel}`);
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }
  if (!stat.isFile()) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }
  const ext = path.extname(filePath).toLowerCase();
  const isHtml = ext === '.html';
  res.writeHead(200, {
    'content-type': MIME[ext] || 'application/octet-stream',
    'content-length': stat.size,
    'cache-control': isHtml ? 'no-store' : 'no-cache',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(filePath).pipe(res);
}

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

async function proxyToVoicebox(req, res, vbPath) {
  let vbBase;
  let target;
  try {
    vbBase = new URL(`${backend.getUrl()}/`);
    // A path that starts with "//" or a scheme could escape the configured origin.
    if (vbPath.startsWith('//') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(vbPath)) {
      json(res, 400, { error: 'Invalid Voicebox path.' });
      return;
    }
    target = new URL(vbPath, vbBase);
  } catch {
    json(res, 400, { error: 'Invalid Voicebox URL.' });
    return;
  }
  if (target.origin !== vbBase.origin) {
    json(res, 400, { error: 'Invalid Voicebox path.' });
    return;
  }

  const wantsInline =
    target.pathname.startsWith('/dub/exports/') &&
    target.pathname.endsWith('/file') &&
    target.searchParams.get('inline') === '1';

  const headers = {
    accept: req.headers.accept || '*/*',
    'accept-encoding': 'identity',
    'user-agent': 'Voicebox-Narrator/1.0',
  };
  for (const name of ['content-type', 'range', 'if-range']) {
    if (req.headers[name]) headers[name] = req.headers[name];
  }

  const method = req.method || 'GET';
  const hasBody = !['GET', 'HEAD'].includes(method);
  const contentType = String(req.headers['content-type'] || '');
  const contentLength = Number(req.headers['content-length'] || 0);
  const isUpload = hasBody && (contentType.startsWith('multipart/form-data') || contentLength > 1_000_000);
  const headerTimeoutMs = isUpload ? UPLOAD_TIMEOUT_MS : RESPONSE_TIMEOUT_MS;

  const controller = new AbortController();
  let timedOut = false;
  let responseFinished = false;
  const abort = () => {
    if (!responseFinished) controller.abort();
  };
  req.on('aborted', abort);
  res.on('close', abort);

  const headerTimer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, headerTimeoutMs);

  let upstream;
  try {
    upstream = await fetch(target, {
      method,
      headers,
      body: hasBody ? Readable.toWeb(req) : undefined,
      duplex: hasBody ? 'half' : undefined,
      redirect: 'manual',
      signal: controller.signal,
    });
  } catch {
    clearTimeout(headerTimer);
    if (res.destroyed || res.writableEnded) return;
    if (controller.signal.aborted) {
      if (timedOut) {
        json(res, 504, {
          error: isUpload
            ? 'Voicebox did not finish receiving the upload in time. Check that the laptop is awake and Tailscale is connected, then try again.'
            : 'Voicebox did not answer in time. Check that the laptop is awake, Voicebox is running, and Tailscale is connected, then try again.',
          code: 'voicebox_timeout',
        });
      }
      return;
    }
    json(res, 502, {
      error:
        'Voicebox is not reachable at its configured address. Check that Voicebox is running on the laptop and Tailscale is connected, then try again.',
      code: 'voicebox_unreachable',
    });
    return;
  }
  clearTimeout(headerTimer);

  const responseHeaders = {};
  upstream.headers.forEach((value, key) => {
    if (HOP_BY_HOP.has(key) || key === 'content-encoding') return;
    responseHeaders[key] = value;
  });
  if (wantsInline) {
    responseHeaders['content-type'] = 'video/mp4';
    responseHeaders['content-disposition'] = 'inline';
  }
  res.writeHead(upstream.status, responseHeaders);

  if (!upstream.body || method === 'HEAD') {
    responseFinished = true;
    res.end();
    return;
  }

  // Stream the body with backpressure. There is no total time limit (a long MP4
  // can download on a slow phone link), but a stalled upstream is cut off.
  const stream = Readable.fromWeb(upstream.body);
  let idleTimer = null;
  const clearIdle = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };
  const armIdle = () => {
    clearIdle();
    idleTimer = setTimeout(() => {
      controller.abort();
      if (!res.destroyed) res.destroy();
    }, STREAM_IDLE_TIMEOUT_MS);
  };

  try {
    armIdle();
    for await (const chunk of stream) {
      if (res.destroyed) {
        controller.abort();
        break;
      }
      armIdle();
      if (!res.write(chunk)) {
        clearIdle();
        await new Promise((resolve) => {
          const done = () => {
            res.off('drain', done);
            res.off('close', done);
            resolve();
          };
          res.once('drain', done);
          res.once('close', done);
        });
        if (res.destroyed) {
          controller.abort();
          break;
        }
      }
    }
    clearIdle();
    if (!res.writableEnded && !res.destroyed) res.end();
  } catch {
    clearIdle();
    if (!res.destroyed) res.destroy();
  } finally {
    clearIdle();
    responseFinished = true;
  }
}

function parseLanguage(raw) {
  const value = String(raw || '').trim();
  return /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})?$/.test(value) ? value : 'en';
}

async function diagnosticsResponse(language) {
  const result = await runDiagnostics(backend.getUrl(), { language });
  // Config info says only how the address is set. The address itself stays here.
  result.config = backend.getInfo();
  return result;
}

async function handleApi(req, res, url) {
  const { pathname } = url;

  if (pathname === '/api/session' && req.method === 'GET') {
    json(res, 200, { authenticated: isAuthenticated(req) });
    return true;
  }

  if (pathname === '/api/login' && req.method === 'POST') {
    if (!loginAllowed(req)) {
      json(res, 429, { error: 'Too many attempts. Wait a minute and try again.' });
      return true;
    }
    let body;
    try {
      body = await readJsonBody(req);
    } catch {
      json(res, 400, { error: 'Send the access code as JSON.' });
      return true;
    }
    if (!accessCodeMatches(body.code)) {
      recordLoginFailure(req);
      json(res, 401, { error: 'That access code is not correct.' });
      return true;
    }
    loginFailures.delete(clientIp(req));
    const token = crypto.randomBytes(32).toString('base64url');
    sessions.set(token, Date.now() + SESSION_TTL_MS);
    json(res, 200, { ok: true }, { 'set-cookie': sessionCookie(req, token) });
    return true;
  }

  if (pathname === '/api/logout' && req.method === 'POST') {
    const token = parseCookies(req.headers.cookie).narrator_session;
    if (token) sessions.delete(token);
    json(res, 200, { ok: true }, { 'set-cookie': clearedCookie(req) });
    return true;
  }

  if (pathname.startsWith('/api/')) {
    if (!isAuthenticated(req)) {
      json(res, 401, { error: 'Sign in with your access code first.' });
      return true;
    }
  }

  if (pathname === '/api/health' && req.method === 'GET') {
    const reachable = await checkVoicebox(backend.getUrl());
    json(res, 200, { ok: true, voicebox: reachable });
    return true;
  }

  if (pathname === '/api/diagnostics' && req.method === 'GET') {
    json(res, 200, await diagnosticsResponse(parseLanguage(url.searchParams.get('lang'))));
    return true;
  }

  if (pathname === '/api/settings/voicebox' && req.method === 'POST') {
    let body;
    try {
      body = await readJsonBody(req);
    } catch {
      json(res, 400, { error: 'Send the Voicebox address as JSON.' });
      return true;
    }
    try {
      backend.setUrl(body.url);
    } catch (err) {
      if (err?.code === 'voicebox_url_pinned') {
        json(res, 409, { error: err.message, code: err.code });
      } else if (err?.code && !String(err.code).startsWith('voicebox_')) {
        console.error('[narrator] could not save Voicebox address:', err?.code);
        json(res, 500, { error: 'Could not save the Voicebox address on the Narrator server.' });
      } else {
        json(res, 400, { error: err?.message || 'Enter a valid Voicebox address.', code: 'voicebox_bad_url' });
      }
      return true;
    }
    const language = parseLanguage(body.lang || url.searchParams.get('lang'));
    console.log('[narrator] Voicebox address updated.');
    json(res, 200, { saved: true, diagnostics: await diagnosticsResponse(language) });
    return true;
  }

  if (pathname === '/api/vb' || pathname.startsWith('/api/vb/')) {
    let rest = req.url.slice('/api/vb'.length);
    if (!rest) rest = '/';
    else if (!rest.startsWith('/') && !rest.startsWith('?')) rest = `/${rest}`;
    else if (rest.startsWith('?')) rest = `/${rest}`;
    await proxyToVoicebox(req, res, rest);
    return true;
  }

  return false;
}

function lanAddresses() {
  const out = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.family === 'IPv4' && !entry.internal) out.push(entry.address);
    }
  }
  return out;
}

function isTailscaleIp(ip) {
  return /^100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\./.test(ip);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', 'http://narrator.local');
    if (await handleApi(req, res, url)) return;
    if (url.pathname.startsWith('/api/')) {
      json(res, 404, { error: 'API route not found.' });
      return;
    }
    serveStatic(req, res, url.pathname);
  } catch (err) {
    if (!res.headersSent) json(res, 500, { error: 'Unexpected server error.' });
    else res.destroy();
    console.error('[narrator] request failed:', err?.message || err);
  }
});

// Large videos and long generations must not hit Node's default 5 minute limit.
server.requestTimeout = 0;
server.timeout = 0;
server.headersTimeout = 65_000;
server.keepAliveTimeout = 65_000;

server.listen(PORT, HOST, () => {
  const all = lanAddresses();
  const tailnet = all.filter(isTailscaleIp);
  const lan = all.filter((ip) => !isTailscaleIp(ip));
  const exposed = HOST === '0.0.0.0' || HOST === '::';
  console.log('');
  console.log('  Voicebox Narrator is running.');
  console.log(`  On this computer:  http://localhost:${PORT}`);
  if (exposed && lan.length) {
    for (const ip of lan) console.log(`  On your phone:     http://${ip}:${PORT}  (same Wi-Fi)`);
  }
  if (exposed && tailnet.length) {
    for (const ip of tailnet) console.log(`  On Tailscale:      http://${ip}:${PORT}  (private network)`);
  }
  console.log(`  Phone with HTTPS:  run "tailscale serve --bg ${PORT}" on this laptop, then open the https://…ts.net link it prints.`);
  console.log(`  Voicebox engine:   ${backend.getUrl()}  (${backend.getInfo().source === 'env' ? 'VOICEBOX_URL' : backend.getInfo().source === 'file' ? 'saved setting' : 'default'})`);
  console.log('');
  if (process.env.ACCESS_CODE) {
    console.log('  Access code:       set with ACCESS_CODE');
  } else {
    console.log(`  Access code:       ${ACCESS_CODE}`);
    console.log('                     (saved in .narrator/access-code.txt)');
  }
  console.log('');
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
