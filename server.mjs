#!/usr/bin/env node
/**
 * Voicebox Narrator - local server.
 *
 * Serves the Narrator web app and forwards its API calls to a Voicebox server
 * on the same machine (default http://127.0.0.1:17493). No build step and no
 * dependencies are needed for local use.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');
const CONFIG_DIR = path.join(ROOT, '.narrator');
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '0.0.0.0';
const VOICEBOX_URL = (process.env.VOICEBOX_URL || 'http://127.0.0.1:17493').replace(/\/+$/, '');
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 60 * 1000;
const LOGIN_MAX_FAILURES = 10;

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
    vbBase = new URL(`${VOICEBOX_URL}/`);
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

  const wantsInline = target.pathname.startsWith('/dub/exports/') && target.pathname.endsWith('/file')
    && target.searchParams.get('inline') === '1';

  const headers = {
    accept: req.headers.accept || '*/*',
    'accept-encoding': 'identity',
    'user-agent': 'Voicebox-Narrator/1.0',
  };
  for (const name of ['content-type', 'range', 'if-range']) {
    if (req.headers[name]) headers[name] = req.headers[name];
  }

  const controller = new AbortController();
  const abort = () => controller.abort();
  req.on('aborted', abort);
  res.on('close', () => {
    if (!res.writableFinished) abort();
  });

  let upstream;
  try {
    const hasBody = !['GET', 'HEAD'].includes(req.method || 'GET');
    upstream = await fetch(target, {
      method: req.method,
      headers,
      body: hasBody ? Readable.toWeb(req) : undefined,
      duplex: hasBody ? 'half' : undefined,
      redirect: 'manual',
      signal: controller.signal,
    });
  } catch (err) {
    if (controller.signal.aborted) return;
    json(res, 502, {
      error: `Voicebox is not reachable at ${VOICEBOX_URL}. Start Voicebox, then try again.`,
      detail: String(err?.message || err),
    });
    return;
  }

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
  if (!upstream.body || req.method === 'HEAD') {
    res.end();
    return;
  }
  const stream = Readable.fromWeb(upstream.body);
  stream.on('error', () => res.destroy());
  stream.pipe(res);
}

async function checkVoicebox() {
  try {
    const res = await fetch(`${VOICEBOX_URL}/health`, { signal: AbortSignal.timeout(2500) });
    return res.ok;
  } catch {
    return false;
  }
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
    const reachable = await checkVoicebox();
    json(res, 200, { ok: true, voicebox: reachable });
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
  const lan = lanAddresses();
  console.log('');
  console.log('  Voicebox Narrator is running.');
  console.log(`  On this computer:  http://localhost:${PORT}`);
  if (lan.length) {
    for (const ip of lan) console.log(`  On your phone:     http://${ip}:${PORT}  (same Wi-Fi)`);
  }
  console.log(`  Voicebox engine:   ${VOICEBOX_URL}`);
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
