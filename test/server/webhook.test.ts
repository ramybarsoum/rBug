import { createHmac } from 'node:crypto';
import { expect, test } from 'vitest';
import {
  baseUrl, channelId, issue, linear, reporterSlackId, setup, slackApi, threadTs, webhookSecret,
} from './fixtures.js';

function webhook(change: Record<string, unknown> = {}, signature: 'valid' | 'missing' | 'wrong' = 'valid') {
  const body = JSON.stringify({
    type: 'Issue',
    action: 'update',
    webhookTimestamp: Date.now(),
    data: { id: issue.id },
    updatedFrom: { stateId: 'state-example' },
    ...change,
  }, null, 2) + '\n';
  const request = new Request(baseUrl + '/linear-webhook', { method: 'POST', body });
  if (signature !== 'missing') {
    const secret = signature === 'valid' ? webhookSecret : 'wrong-example';
    request.headers.set('linear-signature', createHmac('sha256', secret).update(body).digest('hex'));
  }
  return request;
}

const description = [
  'Example issue description',
  '',
  '---',
  '## Slack thread sync',
  '**Slack channel:** `' + channelId + '`',
  '**Slack thread ts:** `' + threadTs + '`',
  '**Reporter Slack:** `' + reporterSlackId + '`',
].join('\n');

test('returns 503 when the webhook secret is missing', async () => {
  const { app, calls } = setup({ linear: { ...linear, webhookSecret: undefined } });
  expect((await app.handleLinearWebhook(webhook())).status).toBe(503);
  expect(calls).toEqual([]);
});

test.each(['missing', 'wrong'] as const)('rejects a %s signature', async (signature) => {
  const { app, calls } = setup();
  expect((await app.handleLinearWebhook(webhook({}, signature))).status).toBe(401);
  expect(calls).toEqual([]);
});

test('rejects a signed webhook older than ten minutes', async () => {
  const { app, calls } = setup();
  const response = await app.handleLinearWebhook(webhook({ webhookTimestamp: Date.now() - 601_000 }));
  expect(response.status).toBe(401);
  expect(await response.json()).toEqual({ error: 'Stale webhook' });
  expect(calls).toEqual([]);
});

test('ignores an issue update without a state change', async () => {
  const { app, calls } = setup();
  const response = await app.handleLinearWebhook(webhook({ updatedFrom: { title: 'Old title' } }));
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ ignored: true });
  expect(calls).toEqual([]);
});

test.each([
  { name: 'In progress', type: 'started', message: 'Status update:' },
  { name: 'Done', type: 'completed', message: `<@${reporterSlackId}> Fixed:` },
])('replies in the saved Slack thread when the state is $name', async ({ name, type, message }) => {
  const { app, calls } = setup({}, { description, state: { name, type } });
  const response = await app.handleLinearWebhook(webhook());
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true });

  expect(calls).toHaveLength(2);
  expect(calls[0]).toMatchObject({ operation: 'Issue', body: { variables: { id: issue.id } } });
  expect(calls[1]?.url.href).toBe(slackApi + '/chat.postMessage');
  expect(calls[1]?.body).toMatchObject({
    channel: channelId,
    thread_ts: threadTs,
    blocks: [{ type: 'section', text: { type: 'mrkdwn', text: `${message} <${issue.url}|BUG-1> is now *${name}*.` } }],
  });
});

test('skips a state change when the issue has no thread reference', async () => {
  const { app, calls } = setup();
  const response = await app.handleLinearWebhook(webhook());
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ skipped: true });
  expect(calls.map(({ operation }) => operation)).toEqual(['Issue']);
});
