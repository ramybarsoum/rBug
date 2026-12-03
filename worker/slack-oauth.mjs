const origin = 'https://rbug.rbrain.ai';
const callbackURL = origin + '/slack/callback';
const repository = 'https://github.com/ramybarsoum/rBug';
const download = repository + '/releases/latest/download/rbug.tgz';
const setupInstructions = `<h2>Connect your app</h2>
<p>In your app’s project directory, install the package and run setup. The setup command opens its own Slack authorization to connect your workspace and prompts for your Linear team.</p>
<pre><code>npm install ${download}
npx rbug setup --slack-oauth</code></pre>
<p><a href="${repository}#run-onboarding">Read the install guide</a></p>`;
const cookieName = '__Host-rbug-slack-state';
const scopes = ['chat:write', 'files:write', 'reactions:write', 'users:read.email', 'users:read', 'channels:read', 'groups:read', 'channels:history', 'groups:history'];
const hex64 = /^[a-f0-9]{64}$/;
const encoded = /^[A-Za-z0-9_-]{1,4096}$/;
const botToken = /^xoxb-[A-Za-z0-9-]+$/;
const utf8 = new TextEncoder();
const text = new TextDecoder();
const responseHeaders = {
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; style-src 'unsafe-inline'",
};

function reply(body, status = 200, headers = {}) {
  return new Response(body, { status, headers: { ...responseHeaders, ...headers } });
}

function page(title, content, status = 200, headers = {}) {
  return reply(`<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} · rBug</title>
<style>body{font:16px/1.5 system-ui;color:#202124;background:#fafafa;max-width:42rem;margin:12vh auto;padding:0 1rem}
a{color:#4338ca}.actions{display:flex;flex-wrap:wrap;gap:.75rem}
.action{padding:.65rem 1rem;border:1px solid #4338ca;border-radius:.5rem;font-weight:600;text-decoration:none}
.primary{background:#4338ca;color:white}pre{white-space:pre-wrap;overflow-wrap:anywhere}
textarea{box-sizing:border-box;width:100%;padding:.65rem;border-radius:.4rem;overflow-wrap:anywhere}</style>
<main><h1>${title}</h1>${content}</main></html>`, status, {
    'content-type': 'text/html; charset=utf-8',
    ...headers,
  });
}

function cookie(value, maxAge) {
  return `${cookieName}=${value}; Max-Age=${maxAge}; Path=/; Secure; HttpOnly; SameSite=Lax`;
}

function bytesFromHex(value) {
  return Uint8Array.from(value.match(/../g), pair => Number.parseInt(pair, 16));
}

function base64(bytes) {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function unbase64(value) {
  return Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), item => item.charCodeAt(0));
}

async function seal(key, purpose, value) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: utf8.encode(purpose) }, key, utf8.encode(JSON.stringify(value)),
  ));
  return base64(Uint8Array.from([...iv, ...encrypted]));
}

async function unseal(key, purpose, value) {
  if (typeof value !== 'string' || !encoded.test(value)) return null;
  try {
    const bytes = unbase64(value);
    const clear = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: bytes.slice(0, 12), additionalData: utf8.encode(purpose) }, key, bytes.slice(12),
    );
    return JSON.parse(text.decode(clear));
  } catch {
    return null;
  }
}

async function readClaim(request) {
  if (!request.headers.get('content-type')?.startsWith('application/json') || !request.body) return null;
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let body = '';
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > 4600) { await reader.cancel(); return null; }
    body += decoder.decode(value, { stream: true });
  }
  body += decoder.decode();
  try { return JSON.parse(body); } catch { return null; }
}

export function createSlackInstaller(env, { fetcher = fetch, now = Date.now } = {}) {
  const configured = /^[0-9]+\.[0-9]+$/.test(env.SLACK_CLIENT_ID) &&
    typeof env.SLACK_CLIENT_SECRET === 'string' && env.SLACK_CLIENT_SECRET.length > 0 &&
    hex64.test(env.RBUG_OAUTH_KEY);
  const key = configured ? crypto.subtle.importKey('raw', bytesFromHex(env.RBUG_OAUTH_KEY), 'AES-GCM', false, ['encrypt', 'decrypt']) : null;

  function valid(payload) {
    return payload && hex64.test(payload.challenge) && Number.isSafeInteger(payload.expires) && payload.expires > now();
  }

  async function start(url, websiteInstall = false) {
    const challenge = websiteInstall
      ? crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', '')
      : url.searchParams.get('challenge');
    if (!challenge || !hex64.test(challenge)) {
      return page('Connect rBug to Slack', '<p>Run <code>npx rbug setup --slack-oauth</code> to start a Slack install from your app project.</p>', 400);
    }
    const state = await seal(await key, 'slack-state', { challenge, websiteInstall, expires: now() + 600_000 });
    const redirect = new URL('https://slack.com/oauth/v2/authorize');
    redirect.search = new URLSearchParams({
      client_id: env.SLACK_CLIENT_ID, redirect_uri: callbackURL, scope: scopes.join(','), state,
    }).toString();
    return reply(null, 302, { location: redirect.toString(), 'set-cookie': cookie(state, 600) });
  }

  async function callback(request, url) {
    const state = url.searchParams.get('state');
    const original = request.headers.get('cookie')?.split(/;\s*/)
      .find(pair => pair.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
    const headers = { 'set-cookie': cookie('', 0) };
    const verified = state && state === original ? await unseal(await key, 'slack-state', state) : null;
    if (!valid(verified)) return page('Install session expired', '<p>Start again from the URL printed by rBug setup.</p>', 400, headers);
    const code = url.searchParams.get('code');
    if (!code || code.length > 512 || url.searchParams.has('error')) {
      return page('Slack install stopped', '<p>Restart rBug setup when you are ready to connect a workspace.</p>', 400, headers);
    }
    try {
      const response = await fetcher('https://slack.com/api/oauth.v2.access', {
        method: 'POST', body: new URLSearchParams({
          client_id: env.SLACK_CLIENT_ID, client_secret: env.SLACK_CLIENT_SECRET, code, redirect_uri: callbackURL,
        }), redirect: 'manual', signal: AbortSignal.timeout(15_000),
      });
      const result = response.ok ? await response.json() : null;
      const granted = new Set(typeof result?.scope === 'string' ? result.scope.split(',') : []);
      if (!result?.ok || result.token_type !== 'bot' || typeof result.access_token !== 'string' ||
          !botToken.test(result.access_token) || !scopes.every(scope => granted.has(scope))) {
        return page('Slack install failed', '<p>Check workspace install approval and restart rBug setup.</p>', 502, headers);
      }
      if (verified.websiteInstall) return page('rBug added to Slack', setupInstructions, 200, headers);
      const handoff = await seal(await key, 'slack-handoff', {
        challenge: verified.challenge, expires: now() + 300_000, token: result.access_token,
      });
      return page('Slack authorized', `<p>Copy this code into the rBug setup prompt. It expires in five minutes.</p>
<label for="handoff">Setup code</label><textarea id="handoff" readonly rows="5" spellcheck="false">${handoff}</textarea>`, 200, headers);
    } catch {
      return page('Slack install failed', '<p>Restart rBug setup after checking Slack availability.</p>', 502, headers);
    }
  }

  async function claim(request) {
    const body = await readClaim(request);
    const payload = typeof body?.verifier === 'string' && hex64.test(body.verifier)
      ? await unseal(await key, 'slack-handoff', body.handoff) : null;
    if (valid(payload) && typeof payload.token === 'string' && botToken.test(payload.token)) {
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', utf8.encode(body.verifier)));
      const challenge = Array.from(digest, item => item.toString(16).padStart(2, '0')).join('');
      if (challenge === payload.challenge) {
        return reply(JSON.stringify({ botToken: payload.token }), 200, { 'content-type': 'application/json' });
      }
    }
    return reply('Invalid or expired setup code.', 400);
  }

  return {
    async fetch(request) {
      const url = new URL(request.url);
      if (url.origin !== origin) return reply('Not found.', 404);
      if (url.pathname === '/' && request.method === 'GET') {
        return page('rBug', `<p>Turn bug reports with screenshots into Linear issues and Slack threads.</p>
<p class="actions"><a class="action primary" href="/slack/add">Add to Slack</a>
<a class="action" href="${download}">Download npm package</a></p>${setupInstructions}`);
      }
      if (!key) return reply('Slack installation is unavailable.', 503);
      if (url.pathname === '/slack/add' && request.method === 'GET') return start(url, true);
      if (url.pathname === '/slack/install' && request.method === 'GET') return start(url);
      if (url.pathname === '/slack/callback' && request.method === 'GET') return callback(request, url);
      if (url.pathname === '/slack/claim' && request.method === 'POST') return claim(request);
      return reply('Not found.', 404);
    },
  };
}

export default {
  fetch(request, env) { return createSlackInstaller(env).fetch(request); },
};
