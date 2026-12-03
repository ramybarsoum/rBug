import assert from 'node:assert/strict';
import test from 'node:test';
import { createSlackInstaller } from '../../worker/slack-oauth.mjs';

const origin = 'https://rbug.rbrain.ai';
const config = {
  SLACK_CLIENT_ID: '12345.67890',
  SLACK_CLIENT_SECRET: 'fixture-client-secret',
  RBUG_OAUTH_KEY: 'ab'.repeat(32),
};
const verifier = 'a'.repeat(64);
const challenge = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))).toString('hex');

function setup() {
  let now = 1_800_000_000_000;
  const requests = [];
  const fetcher = async (url, options) => {
    requests.push({ url, options });
    return Response.json({ ok: true, access_token: 'xoxb-fixture-bot-token', token_type: 'bot',
      scope: 'chat:write,files:write,reactions:write,users:read.email,users:read,channels:read,groups:read,channels:history,groups:history' });
  };
  const installer = createSlackInstaller(config, { fetcher, now: () => now });
  const call = (path, options) => installer.fetch(new Request(origin + path, options));
  const begin = async () => {
    const started = await call('/slack/install?challenge=' + challenge);
    assert.equal(started.status, 302);
    const redirect = new URL(started.headers.get('location'));
    assert.equal(redirect.origin, 'https://slack.com');
    assert.equal(redirect.searchParams.get('redirect_uri'), origin + '/slack/callback');
    const scopes = redirect.searchParams.get('scope').split(',');
    assert.deepEqual(new Set(scopes), new Set(['chat:write', 'files:write', 'reactions:write', 'users:read.email', 'users:read', 'channels:read', 'groups:read', 'channels:history', 'groups:history']));
    const cookie = started.headers.get('set-cookie');
    assert.match(cookie, /Secure; HttpOnly; SameSite=Lax/);
    const state = redirect.searchParams.get('state');
    return { cookie: cookie.split(';')[0], returnPath: '/slack/callback?code=fixture-code&state=' + state };
  };
  const claim = (handoff, input = verifier) => call('/slack/claim', { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ handoff, verifier: input }) });
  return { call, begin, claim, requests, advance: (seconds) => { now += seconds * 1000; } };
}

test('OAuth callback requires the original browser state and hands off the token only to the setup process', async () => {
  const { begin, call, claim, requests } = setup();
  const { cookie, returnPath } = await begin();
  assert.equal((await call(returnPath)).status, 400);
  assert.equal((await call(returnPath + 'x', { headers: { cookie } })).status, 400);
  assert.equal(requests.length, 0);

  const response = await call(returnPath, { headers: { cookie } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.match(response.headers.get('set-cookie'), /Max-Age=0/);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].options.redirect, 'manual');
  assert.equal(requests[0].url, 'https://slack.com/api/oauth.v2.access');
  assert.equal(requests[0].options.body.get('client_secret'), config.SLACK_CLIENT_SECRET);
  const body = await response.text();
  assert.doesNotMatch(body, /xoxb-fixture-bot-token|fixture-client-secret/);
  const [, handoff] = body.match(/<textarea[^>]*>([A-Za-z0-9_-]+)<\/textarea>/);
  assert.equal((await claim(handoff, 'b'.repeat(64))).status, 400);
  assert.equal((await claim(handoff.slice(1))).status, 400);
  const claimed = await claim(handoff);
  assert.equal(claimed.status, 200);
  assert.deepEqual(await claimed.json(), { botToken: 'xoxb-fixture-bot-token' });
});

test('expired OAuth state and encrypted handoffs fail closed', async () => {
  const { begin, call, claim, requests, advance } = setup();
  let request = await begin();
  advance(601);
  assert.equal((await call(request.returnPath, { headers: { cookie: request.cookie } })).status, 400);
  assert.equal(requests.length, 0);
  request = await begin();
  const response = await call(request.returnPath, { headers: { cookie: request.cookie } });
  const [, handoff] = (await response.text()).match(/<textarea[^>]*>([A-Za-z0-9_-]+)<\/textarea>/);
  advance(301);
  assert.equal((await claim(handoff)).status, 400);
});

test('missing or invalid service credentials cannot start an installation', async () => {
  const installer = createSlackInstaller({ ...config, RBUG_OAUTH_KEY: '' });
  const response = await installer.fetch(new Request(origin + '/slack/install?challenge=' + challenge));
  assert.equal(response.status, 503);
});

test('the website offers a package download and an Add to Slack flow without disclosing its token', async () => {
  const { call, requests } = setup();
  const home = await call('/');
  assert.equal(home.status, 200);
  assert.match(await home.text(), /href="\/slack\/add">Add to Slack.*releases\/latest\/download\/rbug\.tgz/s);
  const started = await call('/slack/add');
  assert.equal(started.status, 302);
  const redirect = new URL(started.headers.get('location'));
  assert.equal(redirect.origin, 'https://slack.com');
  const state = redirect.searchParams.get('state');
  const cookie = started.headers.get('set-cookie').split(';')[0];
  const callback = '/slack/callback?code=fixture-code&state=' + state;
  assert.equal((await call(callback)).status, 400);
  const result = await call(callback, { headers: { cookie } });
  assert.equal(result.status, 200);
  assert.equal(requests.length, 1);
  const page = await result.text();
  assert.match(page, /rBug added to Slack/);
  assert.doesNotMatch(page, /xoxb-|<textarea/);
});
