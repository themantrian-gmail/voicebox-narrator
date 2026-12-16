// Sign-in-gated launchpad for Voicebox Narrator.
// The editor itself runs on the owner's machine so videos and voices stay local.
import { createFreebuffAuth } from '@freebuff/auth';

// Only this account may open the studio. Change this line and redeploy to use
// another Freebuff email. The value is not a secret.
const OWNER_EMAILS = ['themantrian@gmail.com'];

let auth;
let app;

function allowedEmails(env) {
  const configured = env.OWNER_EMAILS
    ? String(env.OWNER_EMAILS).split(',')
    : OWNER_EMAILS;
  return configured.map((email) => email.trim().toLowerCase()).filter(Boolean);
}

function isOwner(user, env) {
  if (!user || !user.email) return false;
  if (user.email_verified === false) return false;
  return allowedEmails(env).includes(String(user.email).trim().toLowerCase());
}

function json(body, status = 200) {
  return Response.json(body, {
    status,
    headers: {
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

function setup(env) {
  if (!auth) {
    auth = createFreebuffAuth({
      clientId: env.FREEBUFF_CLIENT_ID,
      issuer: env.FREEBUFF_ISSUER,
      baseUrl: env.APP_ORIGIN,
      scopes: ['openid', 'email', 'profile'],
    });
  }
  if (!app) {
    app = auth.wrap(async (request) => {
      const url = new URL(request.url);

      if (url.pathname === '/api/me') {
        const user = await auth.getUser(request);
        if (!user) return json({ error: 'Sign in required.' }, 401);
        if (!isOwner(user, env)) {
          return json(
            {
              error: 'This private studio belongs to its owner only.',
              owner: false,
              signedInAs: user.email || user.name || 'another Freebuff account',
            },
            403,
          );
        }
        return json({
          owner: true,
          user: {
            name: user.name || null,
            picture: user.picture || null,
            email: user.email || null,
          },
        });
      }

      if (url.pathname.startsWith('/api/')) return json({ error: 'Not found.' }, 404);

      return env.ASSETS.fetch(request);
    });
  }
  return app;
}

export default {
  fetch(request, env) {
    if (!env.FREEBUFF_CLIENT_ID || !env.APP_ORIGIN) {
      return new Response('This site is missing its sign-in configuration.', {
        status: 503,
        headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
      });
    }
    try {
      return setup(env)(request, env);
    } catch (err) {
      console.error('[portal] request failed:', err?.message || err);
      return new Response('Sign-in could not start. Try again shortly.', {
        status: 503,
        headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
      });
    }
  },
};
