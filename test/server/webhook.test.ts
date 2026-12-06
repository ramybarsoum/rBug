import { createHmac } from 'node:crypto';
import { expect, test } from 'vitest';
import {
  baseUrl, channelId, issue, linear, rbugDescription, setup, slackApi, slackStore, threadTs, webhookSecret,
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

const description = rbugDescription();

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

const slackCalls = (calls: ReturnType<typeof setup>['calls'], method: string) =>
  calls.filter((c) => c.url.href === `${slackApi}/${method}`);

test.each([
  { name: 'In progress', type: 'started', line: '*Status:*', reactions: [] },
  { name: 'Done', type: 'completed', line: '*Fixed:*', reactions: ['white_check_mark'] },
])('rewrites only the status line on the report message when the state is $name', async ({ name, type, line, reactions }) => {
  const { app, calls, store } = setup({}, { description, state: { name, type } });
  const original = structuredClone(store.message);
  const response = await app.handleLinearWebhook(webhook());
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true });

  expect(calls[0]).toMatchObject({ operation: 'Issue', body: { variables: { id: issue.id } } });
  expect(calls.filter((c) => c.operation)).toHaveLength(1);
  // Only a close posts in the thread.
  expect(slackCalls(calls, 'chat.postMessage')).toHaveLength(type === 'completed' ? 1 : 0);
  const [update] = slackCalls(calls, 'chat.update');
  expect(update?.body).toEqual({
    channel: channelId,
    ts: threadTs,
    text: original.text,
    blocks: [
      original.blocks[0],
      { type: 'section', block_id: 'rbug_status', text: { type: 'mrkdwn', text: `${line} <${issue.url}|BUG-1> is *${name}* · Assignee: <@U123ABC>` } },
      original.blocks[1],
    ],
  });
  expect([...store.reactions]).toEqual(reactions);
});

test('two concurrent deliveries on two separate apps write identical chat.update bodies and post one close reply', async () => {
  const store = slackStore();
  const options = { description, state: { name: 'Done', type: 'completed' }, slack: store };
  const one = setup({}, options);
  const two = setup({}, options);
  const request = webhook();
  const [a, b] = await Promise.all([one.app.handleLinearWebhook(request.clone()), two.app.handleLinearWebhook(request.clone())]);
  expect([a.status, b.status]).toEqual([200, 200]);

  const updates = [...slackCalls(one.calls, 'chat.update'), ...slackCalls(two.calls, 'chat.update')];
  expect(updates).toHaveLength(2);
  expect(JSON.stringify(updates[0]!.body)).toBe(JSON.stringify(updates[1]!.body));
  expect([...slackCalls(one.calls, 'chat.postMessage'), ...slackCalls(two.calls, 'chat.postMessage')]).toHaveLength(1);
  expect(store.message.blocks.filter((b) => (b as { block_id?: string }).block_id === 'rbug_status')).toHaveLength(1);
  expect([...store.reactions]).toEqual(['white_check_mark']);
});

test('out-of-order deliveries end at the current Linear state, whatever the events say', async () => {
  const store = slackStore();
  const options = { description, state: { name: 'Done', type: 'completed' }, slack: store };
  const { app, calls } = setup({}, options);
  const older = webhook({ webhookTimestamp: Date.now() - 2_000, data: { id: issue.id, state: { name: 'In progress', type: 'started' } } });
  const newer = webhook({ webhookTimestamp: Date.now() - 1_000, data: { id: issue.id, state: { name: 'Done', type: 'completed' } } });
  // The newer event arrives first, then the stale one. Linear says Done throughout.
  expect((await app.handleLinearWebhook(newer)).status).toBe(200);
  expect((await app.handleLinearWebhook(older)).status).toBe(200);
  const updates = slackCalls(calls, 'chat.update');
  expect(updates).toHaveLength(2);
  expect(JSON.stringify(updates[1]!.body)).toBe(JSON.stringify(updates[0]!.body));
  expect(JSON.stringify(store.message)).toContain('is *Done*');
  expect(JSON.stringify(store.message)).not.toContain('In progress');
  expect([...store.reactions]).toEqual(['white_check_mark']);
});

test('already_reacted counts as success, and moving back removes the stale reaction (no_reaction is success)', async () => {
  const store = slackStore();
  store.reactions.add('white_check_mark');
  const options = { description, state: { name: 'Done', type: 'completed' }, slack: store };
  const done = setup({}, options);
  const response = await done.app.handleLinearWebhook(webhook());
  expect(response.status).toBe(200);
  expect(slackCalls(done.calls, 'reactions.add')).toHaveLength(1);
  expect([...store.reactions]).toEqual(['white_check_mark']);

  options.state = { name: 'In progress', type: 'started' };
  const reopened = setup({}, options);
  expect((await reopened.app.handleLinearWebhook(webhook({ webhookTimestamp: Date.now() + 1 }))).status).toBe(200);
  expect(slackCalls(reopened.calls, 'reactions.remove').map((c) => (c.body as { name: string }).name)).toEqual(['white_check_mark', 'no_entry_sign']);
  expect([...store.reactions]).toEqual([]);
  expect(JSON.stringify(store.message)).toContain('*Status:*');
});

test('a message without blocks gets one status line in its text, rewritten in place', async () => {
  const store = slackStore();
  store.message = { ts: threadTs, text: 'Old report\nrBug status: Status: BUG-1 is Todo · Assignee: unassigned', blocks: [] };
  const { app } = setup({}, { description, state: { name: 'Done', type: 'completed' }, slack: store, assignee: null });
  expect((await app.handleLinearWebhook(webhook())).status).toBe(200);
  expect(store.message).toEqual({ ts: threadTs, text: 'Old report\nrBug status: Fixed: BUG-1 is Done · Assignee: unassigned', blocks: [] });
});

test('a Slack failure is a 502 so Linear retries', async () => {
  for (const method of ['conversations.history', 'chat.update', 'reactions.add']) {
    const { app } = setup({}, { description, state: { name: 'Done', type: 'completed' }, slackErrors: { [method]: 'internal_error' } });
    expect((await app.handleLinearWebhook(webhook())).status).toBe(502);
  }
});

test('a tampered body under a once-valid signature is refused with no Linear or Slack call', async () => {
  const { app, calls } = setup({}, { description });
  const genuine = webhook();
  const tampered = new Request(genuine.url, {
    method: 'POST',
    headers: genuine.headers,
    body: (await genuine.text()).replace(issue.id, '22222222-2222-2222-2222-222222222222'),
  });
  expect((await app.handleLinearWebhook(tampered)).status).toBe(401);
  expect(calls).toEqual([]);
});

test('skips a state change when the issue has no thread reference', async () => {
  const { app, calls } = setup();
  const response = await app.handleLinearWebhook(webhook());
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ skipped: true });
  expect(calls.map(({ operation }) => operation)).toEqual(['Issue']);
});

// ---- close replies ----

const replies = (calls: ReturnType<typeof setup>['calls']) =>
  slackCalls(calls, 'chat.postMessage').map((c) => c.body as { channel: string; thread_ts: string; text: string; blocks: Array<{ text: { text: string } }> });

test('a completed issue gets one thread reply that names the state, who closed it and mentions the reporter', async () => {
  const { app, calls } = setup({}, { description, state: { name: 'Done', type: 'completed' } });
  const response = await app.handleLinearWebhook(webhook({ data: { id: issue.id, state: { type: 'completed' } }, actor: { type: 'user', name: 'Dev Example' } }));
  expect(response.status).toBe(200);
  const [reply] = replies(calls);
  expect(reply).toMatchObject({ channel: channelId, thread_ts: threadTs });
  expect(reply!.text).toBe('Fixed: BUG-1 is Done by Dev Example. Please check it on your side and reply here if it still happens.');
  expect(reply!.blocks[0]!.text.text).toMatch(/^<@U[A-Z0-9]+> \*Fixed:\* <https:\/\/linear\.app\/[^|]+\|BUG-1> is \*Done\* by Dev Example\./);
});

test('a canceled issue gets a Closed reply, and no actor means no "by"', async () => {
  const { app, calls } = setup({}, { description, state: { name: 'Canceled', type: 'canceled' } });
  expect((await app.handleLinearWebhook(webhook())).status).toBe(200);
  expect(replies(calls).map((r) => r.text)).toEqual(['Closed: BUG-1 is Canceled. Reply here if it still happens.']);
});

test('a retry, an assignee change on a closed issue, or a second delivery posts no second reply', async () => {
  const store = slackStore();
  const options = { description, state: { name: 'Done', type: 'completed' }, slack: store };
  const first = setup({}, options);
  expect((await first.app.handleLinearWebhook(webhook())).status).toBe(200);
  expect(replies(first.calls)).toHaveLength(1);
  const again = setup({}, options);
  expect((await again.app.handleLinearWebhook(webhook({ webhookTimestamp: Date.now() + 1 }))).status).toBe(200);
  const reassigned = setup({}, options);
  expect((await reassigned.app.handleLinearWebhook(webhook({ webhookTimestamp: Date.now() + 2, updatedFrom: { assigneeId: null } }))).status).toBe(200);
  expect([...replies(again.calls), ...replies(reassigned.calls)]).toEqual([]);
});

test('reopening and closing again posts a new reply', async () => {
  const store = slackStore();
  const options = { description, state: { name: 'Done', type: 'completed' }, slack: store };
  const closed = setup({}, options);
  await closed.app.handleLinearWebhook(webhook());
  options.state = { name: 'In progress', type: 'started' };
  const reopened = setup({}, options);
  await reopened.app.handleLinearWebhook(webhook({ webhookTimestamp: Date.now() + 1 }));
  expect(replies(reopened.calls)).toEqual([]);
  options.state = { name: 'Done', type: 'completed' };
  const closedAgain = setup({}, options);
  await closedAgain.app.handleLinearWebhook(webhook({ webhookTimestamp: Date.now() + 2 }));
  expect(replies(closedAgain.calls)).toHaveLength(1);
});

test('a failed reply is a 502 and takes the close reaction back, so the retry posts it', async () => {
  const store = slackStore();
  const options = { description, state: { name: 'Done', type: 'completed' }, slack: store };
  const failing = setup({}, { ...options, slackErrors: { 'chat.postMessage': 'internal_error' } });
  expect((await failing.app.handleLinearWebhook(webhook())).status).toBe(502);
  expect([...store.reactions]).toEqual([]);
  const retry = setup({}, options);
  expect((await retry.app.handleLinearWebhook(webhook({ webhookTimestamp: Date.now() + 1 }))).status).toBe(200);
  expect(replies(retry.calls)).toHaveLength(1);
  expect([...store.reactions]).toEqual(['white_check_mark']);
});

test('an assignee change on a just-closed issue claims nothing, so the close event still posts', async () => {
  const store = slackStore();
  const options = { description, state: { name: 'Done', type: 'completed' }, slack: store };
  const assigned = setup({}, options);
  await assigned.app.handleLinearWebhook(webhook({ updatedFrom: { assigneeId: null }, actor: { type: 'user', name: 'Assigner' } }));
  expect(replies(assigned.calls)).toEqual([]);
  expect([...store.reactions]).toEqual([]);
  const closed = setup({}, options);
  await closed.app.handleLinearWebhook(webhook({ webhookTimestamp: Date.now() + 1, data: { id: issue.id, state: { type: 'completed' } }, actor: { type: 'user', name: 'Closer' } }));
  expect(replies(closed.calls).map((r) => r.text)).toEqual([expect.stringContaining('by Closer')]);
});

test('a failure removing a stale reaction happens before the close reaction, so the retry still posts', async () => {
  const store = slackStore();
  store.reactions.add('no_entry_sign');
  const options = { description, state: { name: 'Done', type: 'completed' }, slack: store };
  const failing = setup({}, { ...options, slackErrors: { 'reactions.remove': 'internal_error' } });
  expect((await failing.app.handleLinearWebhook(webhook())).status).toBe(502);
  expect(store.reactions.has('white_check_mark')).toBe(false);
  const retry = setup({}, options);
  expect((await retry.app.handleLinearWebhook(webhook({ webhookTimestamp: Date.now() + 1 }))).status).toBe(200);
  expect(replies(retry.calls)).toHaveLength(1);
});

test('completed then canceled posts Fixed, then Closed', async () => {
  const store = slackStore();
  const options = { description, state: { name: 'Done', type: 'completed' }, slack: store };
  const fixed = setup({}, options);
  await fixed.app.handleLinearWebhook(webhook());
  options.state = { name: 'Duplicate', type: 'canceled' };
  const canceled = setup({}, options);
  await canceled.app.handleLinearWebhook(webhook({ webhookTimestamp: Date.now() + 1 }));
  expect([...replies(fixed.calls), ...replies(canceled.calls)].map((r) => r.text.split(':')[0])).toEqual(['Fixed', 'Closed']);
  expect([...store.reactions]).toEqual(['no_entry_sign']);
});

test('the closer\'s name is plain text in Slack', async () => {
  const { app, calls } = setup({}, { description, state: { name: 'Done', type: 'completed' } });
  await app.handleLinearWebhook(webhook({ data: { id: issue.id, state: { type: 'completed' } }, actor: { type: 'user', name: '*Dev*\n<!channel> `x`' } }));
  const [reply] = replies(calls);
  expect(reply!.blocks[0]!.text.text).toContain('by Dev !channel x.');
  expect(reply!.blocks[0]!.text.text).not.toMatch(/<!channel>|\n/);
});

test('a late delivery of an older change posts the reply without crediting its actor', async () => {
  // Linear now says Canceled; this event was the earlier completion.
  const { app, calls } = setup({}, { description, state: { name: 'Canceled', type: 'canceled' } });
  await app.handleLinearWebhook(webhook({ data: { id: issue.id, state: { type: 'completed' } }, actor: { type: 'user', name: 'Old Closer' } }));
  expect(replies(calls).map((r) => r.text)).toEqual(['Closed: BUG-1 is Canceled. Reply here if it still happens.']);
});
