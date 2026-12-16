import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../site/worker.js';

function env(overrides = {}) {
  return {
    FREEBUFF_CLIENT_ID: 'test-client-id',
    FREEBUFF_ISSUER: 'https://freebuff.com/oidc',
    APP_ORIGIN: 'https://studio.example.test',
    ASSETS: {
      async fetch() {
        return new Response('<!doctype html><title>Private Studio</title>', {
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      },
    },
    ...overrides,
  };
}

test('portal serves its page to signed-out visitors', async () => {
  const request = new Request('https://studio.example.test/');
  const response = await worker.fetch(request, env());
  assert.equal(response.status, 200);
  assert.match(await response.text(), /Private Studio/);
});

test('portal API requires sign-in', async () => {
  const response = await worker.fetch(new Request('https://studio.example.test/api/me'), env());
  assert.equal(response.status, 401);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.equal((await response.json()).owner, undefined);
});

test('unknown API routes return JSON 404, not the HTML page', async () => {
  const response = await worker.fetch(new Request('https://studio.example.test/api/anything'), env());
  assert.equal(response.status, 404);
  assert.match(response.headers.get('content-type'), /application\/json/);
});

test('portal returns 503 when sign-in configuration is missing', async () => {
  const response = await worker.fetch(
    new Request('https://studio.example.test/'),
    env({ FREEBUFF_CLIENT_ID: '' }),
  );
  assert.equal(response.status, 503);
});
