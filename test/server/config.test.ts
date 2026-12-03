import { expect, test } from 'vitest';
import { configFromEnv } from '../../src/server/config.js';
import { baseUrl, channelId, linear, setup } from './fixtures.js';

const env = {
  BUG_APP_LINEAR_API_KEY: linear.apiKey,
  BUG_APP_LINEAR_TEAM_ID: linear.teamId,
  BUG_APP_SLACK_BOT_TOKEN: 'xoxb-example',
  BUG_APP_SLACK_CHANNEL_ID: channelId,
};

test('builds Linear and Slack configs and splits configured areas', () => {
  const config = configFromEnv({ ...env, BUG_APP_AREAS: ' Settings, ,Editor, Reports ' });
  expect(config.linear).toMatchObject({ apiKey: linear.apiKey, teamId: linear.teamId });
  expect(config.slack).toMatchObject({ botToken: env.BUG_APP_SLACK_BOT_TOKEN, channelId });
  expect(config.areas).toEqual(['Settings', 'Editor', 'Reports']);
});

test.each([
  ['BUG_APP_LINEAR_API_KEY', 'linear', 'slack'],
  ['BUG_APP_LINEAR_TEAM_ID', 'linear', 'slack'],
  ['BUG_APP_SLACK_BOT_TOKEN', 'slack', 'linear'],
  ['BUG_APP_SLACK_CHANNEL_ID', 'slack', 'linear'],
] as const)('omits the incomplete destination when %s is absent', (key, missing, other) => {
  const config = configFromEnv({ ...env, [key]: undefined });
  expect(config[missing]).toBeUndefined();
  expect(config[other]).toBeDefined();
});

test('routes signed-out GET /config to the authentication gate', async () => {
  const { app, calls } = setup({ getReporter: () => null });
  expect((await app.fetch(new Request(baseUrl + '/config'))).status).toBe(401);
  expect(calls).toEqual([]);
});

test('routes signed-in GET /config to the widget configuration; only linearSync is on, because the secret is set', async () => {
  const { app, calls } = setup();
  const response = await app.fetch(new Request(baseUrl + '/config'));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    tiers: ['P0', 'P1', 'P2', 'P3'],
    areas: [],
    draft: false,
    features: { steps: false, duplicates: false, followUps: false, linearSync: true },
  });
  expect(calls).toEqual([]);
});

test('returns 405 on a GET to the base path', async () => {
  const { app, calls } = setup();
  expect((await app.fetch(new Request(baseUrl))).status).toBe(405);
  expect(calls).toEqual([]);
});

test('RBUG_FEATURES turns modules on by name and rejects unknown names', () => {
  const config = configFromEnv({ ...env, RBUG_FEATURES: 'steps, duplicates ,followUps' });
  expect(config.features).toEqual({ steps: true, duplicates: true, followUps: true });
  expect(configFromEnv(env).features).toBeUndefined();
  expect(() => configFromEnv({ ...env, RBUG_FEATURES: 'steps,bogus' })).toThrow('unknown feature "bogus"');
});
