import { createHmac } from 'node:crypto';
import { expect, test } from 'vitest';
import { createBugApp, legacySlackThread } from '../../src/server/index.js';
import { registry } from './registry-fixture.js';
import { isVagueTitle } from '../../src/server/titles.js';
import {
  accountBlock, baseUrl, channelId, issue, linear, post, rbugDescription, reporter, reporterRefFor, reporterSlackId,
  screenshot, setup, signingSecret, slackApi, threadTs, webhookSecret,
} from './fixtures.js';

const report = { tier: 'P2', what_happened: 'The concierge list is cut off on small screens', current_url: 'https://app.example/concierge' };
const slack = { botToken: 'xoxb-example', channelId };
const getReporter = () => reporter;

// ---- startup validation ----

test.each([
  ['linearSync without a webhook secret', { linear: { apiKey: 'k', teamId: 't' }, slack, features: { linearSync: true } }, 'features.linearSync needs linear.webhookSecret'],
  ['linearSync without Slack', { linear: { apiKey: 'k', teamId: 't', webhookSecret: 's' }, features: { linearSync: true } }, 'features.linearSync needs Slack'],
  ['duplicates without Linear', { slack, features: { duplicates: true } }, 'features.duplicates needs Linear'],
  ['followUps without Linear', { slack, features: { followUps: true } }, 'features.followUps needs Linear'],
  ['steps with a bad window', { features: { steps: { windowMs: 5 } } }, 'features.steps.windowMs must be a whole number'],
  ['steps with too many events', { features: { steps: { maxEvents: 5000 } } }, 'features.steps.maxEvents must be a whole number'],
  ['duplicates with a bad lookback', { linear: { apiKey: 'k', teamId: 't' }, features: { duplicates: { lookbackDays: 0 } } }, 'features.duplicates.lookbackDays'],
] as const)('fails fast on %s', (_name, config, message) => {
  expect(() => createBugApp({ getReporter, ...config } as never)).toThrow(message);
});

test('accepts every module with its prerequisites', () => {
  expect(() => createBugApp({
    getReporter,
    linear: { apiKey: 'k', teamId: 't', webhookSecret: 's' },
    slack,
    features: { steps: true, duplicates: { lookbackDays: 7, maxCandidates: 5 }, followUps: true, linearSync: true },
  })).not.toThrow();
});

test('fails fast on an invalid ownership registry', () => {
  expect(() => createBugApp({ getReporter, ownership: { version: 1, roles: {}, triage: { role: 'x' }, components: [] } as never })).toThrow('Invalid ownership registry');
});

test('GET /config reports exactly the enabled set', async () => {
  const { app } = setup({ features: { steps: true, duplicates: true, followUps: true, linearSync: false } });
  const body = await (await app.fetch(new Request(baseUrl + '/config'))).json();
  expect(body.features).toEqual({ steps: { windowMs: 60_000, maxEvents: 200 }, duplicates: true, followUps: true, linearSync: false });
});

// ---- off proves nothing runs ----

test('duplicates off: /matches does not exist and duplicate_of is refused', async () => {
  const { app, calls } = setup();
  const matches = await app.fetch(post({ route: '/concierge', description: 'The list is cut off' }, '/matches'));
  expect(matches.status).toBe(404);
  const join = await app.handleReport(post({ ...report, duplicate_of: 'abc' }));
  expect(join.status).toBe(422);
  expect(await join.json()).toEqual({ error: 'duplicates is not enabled' });
  expect(calls).toEqual([]);
});

test('followUps off: /follow-up does not exist and no reporter reference is stored', async () => {
  const { app, calls } = setup();
  const response = await app.fetch(post({ issue: 'BUG-1', detail: 'More detail' }, '/follow-up'));
  expect(response.status).toBe(404);
  expect(calls).toEqual([]);
  await app.handleReport(post(report));
  expect(JSON.stringify(calls)).not.toContain('reporter ref');
});

test('linearSync off: the webhook answers 503 and touches nothing, even with a secret', async () => {
  const { app, calls } = setup({ features: { linearSync: false } });
  const response = await app.handleLinearWebhook(new Request(baseUrl + '/linear-webhook', { method: 'POST', body: '{}' }));
  expect(response.status).toBe(503);
  expect(calls).toEqual([]);
  expect((await (await app.fetch(new Request(baseUrl + '/config'))).json()).features.linearSync).toBe(false);
});

// ---- duplicates ----

const candidate = (id: string, text: string, extra: Record<string, unknown> = {}) => ({
  id, identifier: `BUG-${id}`, title: `[P2] ${text}`, url: `https://linear.app/acme/issue/BUG-${id}`,
  description: rbugDescription().replace('The concierge list is cut off on small screens', text),
  state: { name: 'Todo', type: 'unstarted' }, team: { id: linear.teamId }, ...extra,
});

test('duplicates on: /matches lists same-page issues first, then text matches, and filters the rest', async () => {
  const { app, calls } = setup({ features: { duplicates: { maxCandidates: 3, canRead: () => true } } }, {
    samePage: [
      candidate('1', 'concierge list cut off narrow screen'),
      candidate('2', 'completely unrelated billing thing'),
      candidate('3', 'concierge list overlaps footer', { state: { name: 'Done', type: 'completed' } }),
    ],
    search: [
      candidate('4', 'concierge list cut off narrow screen again'),
      candidate('5', 'concierge list cut off phone', { team: { id: 'other-team' } }),
      candidate('6', 'concierge list cut off tablet', { description: 'not written by rBug, concierge list cut off tablet' }),
      candidate('7', 'list hidden concierge screen cut'),
    ],
  });
  const response = await app.fetch(post({ route: '/concierge', description: 'The concierge list is cut off on a narrow screen' }, '/matches'));
  expect(response.status).toBe(200);
  const { matches } = await response.json();
  expect(matches.map((m: { identifier: string; same_page: boolean }) => [m.identifier, m.same_page])).toEqual([
    ['BUG-1', true], ['BUG-4', false], ['BUG-7', false],
  ]);
  expect(matches[0]).toMatchObject({ id: '1', state: 'Todo', title: expect.stringContaining('concierge list cut off') });
  expect(matches[0]).not.toHaveProperty('description');
  const filter = (calls.find((c) => c.operation === 'SamePageIssues')?.body as { variables: { filter: unknown } }).variables.filter;
  expect(filter).toMatchObject({
    team: { id: { eq: linear.teamId } },
    state: { type: { nin: ['completed', 'canceled'] } },
    or: [{ description: { contains: '**Page:** `/concierge`' } }],
  });
});

test('duplicates on: max candidates is respected and signed-out callers are refused', async () => {
  const { app } = setup({ features: { duplicates: { maxCandidates: 1, canRead: () => true } } }, {
    samePage: [candidate('1', 'concierge list cut off narrow'), candidate('2', 'concierge list cut off wide')],
  });
  const { matches } = await (await app.fetch(post({ route: '/concierge', description: 'The concierge list is cut off' }, '/matches'))).json();
  expect(matches).toHaveLength(1);
  const { app: anon, calls } = setup({ features: { duplicates: true }, getReporter: () => null });
  expect((await anon.fetch(post({ route: '/concierge', description: 'The concierge list is cut off' }, '/matches'))).status).toBe(401);
  expect(calls).toEqual([]);
});

test.each([
  ['an extra field', { route: '/concierge', description: 'The list is cut off', screenshots: [] }],
  ['a query string in the route', { route: '/concierge?id=1', description: 'The list is cut off' }],
  ['a short description', { route: '/concierge', description: 'short' }],
  ['a missing route', { description: 'The list is cut off' }],
])('duplicates on: /matches rejects %s', async (_name, body) => {
  const { app, calls } = setup({ features: { duplicates: true } });
  expect((await app.fetch(post(body, '/matches'))).status).toBe(422);
  expect(calls).toEqual([]);
});

test('duplicates on: Linear failing answers 503 so the reporter can still send a new report', async () => {
  const failing = createBugApp({
    getReporter, linear, slack, features: { duplicates: true },
    fetch: async () => Response.json({}, { status: 503 }),
    logger: { warn() {}, error() {} },
  });
  expect((await failing.fetch(post({ route: '/concierge', description: 'The list is cut off' }, '/matches'))).status).toBe(503);
});

test('duplicates on: "same problem" comments on the existing issue and posts Also reported in its thread, with no new issue', async () => {
  const { app, calls } = setup({ features: { duplicates: { canRead: () => true }, steps: true } }, { description: rbugDescription() });
  const response = await app.handleReport(post({
    ...report,
    screenshots: [screenshot],
    duplicate_of: issue.id,
    evidence: { version: 1, window_ms: 60_000, events: [{ type: 'navigation', offset_ms: -5, route: '/concierge' }] },
  }));
  expect(response.status).toBe(201);
  expect(await response.json()).toMatchObject({ linear_issue_id: 'BUG-1', slack_posted: true, joined_existing: true, partial_error: null });

  const ops = calls.map((c) => c.operation ?? c.url.origin + c.url.pathname);
  expect(ops).not.toContain('CreateIssue');
  expect(ops).toContain('AddComment');
  const comment = calls.find((c) => c.operation === 'AddComment')?.body as { variables: { input: { issueId: string; body: string } } };
  expect(comment.variables.input.issueId).toBe(issue.id);
  expect(comment.variables.input.body).toContain(`**Also reported by:** ${reporter.name} (${reporter.email})`);
  expect(comment.variables.input.body).toContain('1. Opened /concierge');
  expect(comment.variables.input.body).toContain('![screenshot 1]');
  const posted = calls.find((c) => c.url.href === slackApi + '/chat.postMessage')?.body as { channel: string; thread_ts: string; blocks: unknown[] };
  expect(posted).toMatchObject({ channel: channelId, thread_ts: threadTs });
  expect(JSON.stringify(posted.blocks)).toContain('*Also reported:*');
  expect(ops).toContain(slackApi + '/files.completeUploadExternal');
});

test.each([
  ['a closed issue', { state: { name: 'Done', type: 'completed' } }, rbugDescription()],
  ['an issue rBug did not write', {}, 'Some other issue entirely'],
])('duplicates on: joining %s is refused and nothing is written', async (_name, options, description) => {
  const { app, calls } = setup({ features: { duplicates: true } }, { ...options, description });
  const response = await app.handleReport(post({ ...report, duplicate_of: issue.id }));
  expect(response.status).toBe(403);
  expect(calls.map((c) => c.operation)).toEqual(['Issue']);
});

test('duplicates on: every case that cannot be joined answers the same, so open issues are not revealed', async () => {
  const bodies = new Set<string>();
  for (const [options, description] of [
    [{ state: { name: 'Done', type: 'completed' } }, rbugDescription()],
    [{}, 'Some other issue entirely'],
    [{}, rbugDescription()],
  ] as const) {
    const { app } = setup({ features: { duplicates: { canRead: () => false } } }, { ...options, description });
    const response = await app.handleReport(post({ ...report, duplicate_of: issue.id }));
    bodies.add(`${response.status} ${JSON.stringify(await response.json())}`);
  }
  expect(bodies.size).toBe(1);
});

test('duplicates on: a malformed duplicate_of is refused', async () => {
  const { app, calls } = setup({ features: { duplicates: true } });
  expect((await app.handleReport(post({ ...report, duplicate_of: 'x y' }))).status).toBe(422);
  expect(calls).toEqual([]);
});

// ---- follow-ups ----

const followUp = (body: Record<string, unknown>) => post({ issue: 'BUG-1', detail: 'It also happens on the second tab', ...body }, '/follow-up');
const owned = (id = reporter.id) => rbugDescription([`**rBug reporter ref:** \`${reporterRefFor(issue.id, id)}\``]);

test('followUps on: a new report stores a signed reporter reference that names nobody', async () => {
  const { app, calls } = setup({ features: { followUps: true } });
  await app.handleReport(post(report));
  const update = calls.find((c) => c.operation === 'UpdateIssue')?.body as { variables: { input: { description: string } } };
  expect(update.variables.input.description).toContain(`**rBug reporter ref:** \`${reporterRefFor(issue.id, reporter.id)}\``);
  expect(update.variables.input.description).not.toContain(reporter.id);
});

test('followUps on: still stores the reference when Slack is not configured', async () => {
  const { app, calls } = setup({ features: { followUps: true }, slack: undefined });
  await app.handleReport(post(report));
  const update = calls.find((c) => c.operation === 'UpdateIssue')?.body as { variables: { input: { description: string } } };
  expect(update.variables.input.description).toContain('**rBug reporter ref:**');
});

test('followUps on: the original reporter can add detail and a screenshot, posted to Linear and the thread', async () => {
  const { app, calls } = setup({ features: { followUps: true } }, { description: owned() });
  const response = await app.fetch(followUp({ screenshots: [screenshot] }));
  expect(response.status).toBe(201);
  expect(await response.json()).toMatchObject({ linear_issue_id: 'BUG-1', slack_posted: true, partial_error: null });
  const comment = calls.find((c) => c.operation === 'AddComment')?.body as { variables: { input: { issueId: string; body: string } } };
  expect(comment.variables.input.issueId).toBe(issue.id);
  expect(comment.variables.input.body).toContain('It also happens on the second tab');
  expect(comment.variables.input.body).toContain('![screenshot 1]');
  const posted = calls.find((c) => c.url.href === slackApi + '/chat.postMessage')?.body as { thread_ts: string; blocks: unknown[] };
  expect(posted.thread_ts).toBe(threadTs);
  expect(JSON.stringify(posted.blocks)).toContain('Follow-up from');
});

test('followUps on: a different signed-in user is refused and nothing is written', async () => {
  const { app, calls } = setup({ features: { followUps: true }, getReporter: () => ({ id: 'someone-else', name: 'Someone Else' }) }, { description: owned() });
  const response = await app.fetch(followUp({}));
  expect(response.status).toBe(403);
  expect(calls.map((c) => c.operation)).toEqual(['Issue']);
});

test('followUps on: an issue with no reporter reference, or a forged one, is refused', async () => {
  const none = setup({ features: { followUps: true } }, { description: rbugDescription() });
  expect((await none.app.fetch(followUp({}))).status).toBe(403);
  const forged = setup({ features: { followUps: true } }, {
    description: rbugDescription([`**rBug reporter ref:** \`${createHmac('sha256', 'wrong').update('x').digest('hex')}\``]),
  });
  expect((await forged.app.fetch(followUp({}))).status).toBe(403);
});

test('followUps on: signed-out callers, bad input and fast repeats are refused', async () => {
  const anon = setup({ features: { followUps: true }, getReporter: () => null });
  expect((await anon.app.fetch(followUp({}))).status).toBe(401);
  expect(anon.calls).toEqual([]);

  const { app, calls } = setup({ features: { followUps: true } }, { description: owned() });
  for (const bad of [{ detail: 'no' }, { issue: 'bad id!' }, { extra: true }, { screenshots: [{ ...screenshot, mime: 'image/gif' }] }]) {
    expect((await app.fetch(followUp(bad))).status).toBe(422);
  }
  expect(calls).toEqual([]);
  expect((await app.fetch(followUp({}))).status).toBe(201);
  expect((await app.fetch(followUp({}))).status).toBe(429);
});

// ---- linearSync ----

function webhook(change: Record<string, unknown>) {
  const body = JSON.stringify({ type: 'Issue', action: 'update', webhookTimestamp: Date.now(), data: { id: issue.id }, ...change });
  const request = new Request(baseUrl + '/linear-webhook', { method: 'POST', body });
  request.headers.set('linear-signature', createHmac('sha256', webhookSecret).update(body).digest('hex'));
  return request;
}
const statusLine = (calls: ReturnType<typeof setup>['calls']) => {
  const update = calls.find((c) => c.url.href === slackApi + '/chat.update')?.body as { blocks: Array<{ block_id?: string; text?: { text: string } }> };
  return update.blocks.find((b) => b.block_id === 'rbug_status')?.text?.text ?? '';
};
const posts = (calls: ReturnType<typeof setup>['calls']) => calls.filter((c) => c.url.href === slackApi + '/chat.postMessage');

test('linearSync: completed, canceled and open states rewrite the status line and set the reaction', async () => {
  const closed = setup({}, { description: rbugDescription(), state: { name: 'Canceled', type: 'canceled' } });
  await closed.app.handleLinearWebhook(webhook({ updatedFrom: { stateId: 's' } }));
  expect(statusLine(closed.calls)).toContain('*Closed:*');
  expect([...closed.store.reactions]).toEqual(['no_entry_sign']);

  const fixed = setup({}, { description: rbugDescription(), state: { name: 'Done', type: 'completed' } });
  await fixed.app.handleLinearWebhook(webhook({ updatedFrom: { stateId: 's' } }));
  expect(statusLine(fixed.calls)).toContain('*Fixed:*');
  expect([...fixed.store.reactions]).toEqual(['white_check_mark']);

  const open = setup({}, { description: rbugDescription(), state: { name: 'Todo', type: 'unstarted' } });
  await open.app.handleLinearWebhook(webhook({ updatedFrom: { stateId: 's', completedAt: '2026-01-01T00:00:00Z' } }));
  expect(statusLine(open.calls)).toContain('*Status:*');
  expect([...open.store.reactions]).toEqual([]);
  // A close posts one thread reply. Reopening posts nothing.
  expect([closed, fixed, open].map((run) => posts(run.calls).length)).toEqual([1, 1, 0]);
});

test('linearSync: the canceled reaction is configurable and validated', async () => {
  const { app, store } = setup({ features: { linearSync: { canceledReaction: 'x' } } }, { description: rbugDescription(), state: { name: 'Canceled', type: 'canceled' } });
  await app.handleLinearWebhook(webhook({ updatedFrom: { stateId: 's' } }));
  expect([...store.reactions]).toEqual(['x']);
  for (const bad of ['', 'Not An Emoji', 'white_check_mark', ':x:']) {
    expect(() => createBugApp({ getReporter, linear, slack, features: { linearSync: { canceledReaction: bad } } })).toThrow('canceledReaction');
  }
});

test('linearSync: an assignee change shows the current assignee with a Slack mention', async () => {
  const { app, calls } = setup({}, { description: rbugDescription() });
  const response = await app.handleLinearWebhook(webhook({ updatedFrom: { assigneeId: 'old-user' } }));
  expect(response.status).toBe(200);
  expect(calls.map((c) => c.operation ?? c.url.pathname)).toEqual([
    // An assignee change rewrites the status line only. Reactions follow state changes.
    'Issue', '/api/users.lookupByEmail', '/api/conversations.history', '/api/chat.update',
  ]);
  expect(statusLine(calls)).toContain('Assignee: <@U123ABC>');
});

test('linearSync: unassigned is shown, and a person without a Slack account is named', async () => {
  const gone = setup({}, { description: rbugDescription(), assignee: null });
  await gone.app.handleLinearWebhook(webhook({ updatedFrom: { assigneeId: 'old-user' } }));
  expect(statusLine(gone.calls)).toContain('Assignee: unassigned');

  const named = setup({}, { description: rbugDescription(), assignee: { email: 'nobody@example.com', name: 'Example Dev' } });
  await named.app.handleLinearWebhook(webhook({ updatedFrom: { assigneeId: 'old-user' } }));
  expect(statusLine(named.calls)).toContain('Assignee: *Example Dev*');
});

test('linearSync: other field changes are ignored', async () => {
  const { app, calls } = setup({}, { description: rbugDescription() });
  const response = await app.handleLinearWebhook(webhook({ updatedFrom: { priority: 2 } }));
  expect(await response.json()).toMatchObject({ ignored: true });
  expect(calls).toEqual([]);
});

// ---- duplicates read gate ----

const OTHER = '**Reporter:** Other Person (other@example.com)';
const gated = (text: string, who = OTHER, component = 'concierge-requests') =>
  rbugDescription([`**Component:** \`${component}\``]).replace('**Reporter:** Example Reporter', who)
    .replace('The concierge list is cut off on small screens', text);
const gcand = (id: string, text: string, description: string) =>
  candidate(id, text, { description });
const ask = (app: ReturnType<typeof setup>['app']) =>
  app.fetch(post({ route: '/concierge', description: 'The concierge list is cut off on a narrow screen' }, '/matches'));

test('read gate: by default only same-component candidates are listed, with no report text', async () => {
  const secret = 'secret clinical wording concierge list cut off';
  const { app } = setup({ ownership: registry, features: { duplicates: true } }, {
    samePage: [
      gcand('1', secret, gated(secret)),
      gcand('2', 'concierge list cut off elsewhere', gated('concierge list cut off elsewhere', OTHER, 'other-component')),
    ],
  });
  const body = await (await ask(app)).json();
  expect(body.matches).toHaveLength(1);
  expect(body.matches[0]).toMatchObject({
    id: '1', identifier: 'BUG-1', state: 'Todo', component: 'Concierge requests',
    title: 'Open report in Concierge requests', url: null, redacted: true,
  });
  expect(JSON.stringify(body)).not.toContain('secret clinical');
});

test('read gate: without a registry nothing but your own reports is listed', async () => {
  const { app } = setup({ features: { duplicates: true } }, {
    samePage: [gcand('1', 'concierge list cut off narrow', gated('concierge list cut off narrow'))],
  });
  expect((await (await ask(app)).json()).matches).toEqual([]);
});

test('read gate: reports you filed show full text, proved by the signed reference', async () => {
  const mine = gated('concierge list cut off narrow', OTHER, 'other-component') + `\n**rBug reporter ref:** \`${reporterRefFor('1', reporter.id)}\``;
  const viaRef = gated('concierge list cut off wide', OTHER, 'other-component') + `\n**rBug reporter ref:** \`${reporterRefFor('2', reporter.id)}\``;
  const { app } = setup({ ownership: registry, features: { duplicates: true, followUps: true } }, {
    samePage: [gcand('1', 'concierge list cut off narrow', mine), gcand('2', 'concierge list cut off wide', viaRef)],
  });
  const { matches } = await (await ask(app)).json();
  expect(matches.map((m: { id: string; redacted: boolean }) => [m.id, m.redacted])).toEqual([['1', false], ['2', false]]);
  expect(matches[0].title).toContain('concierge list cut off narrow');
  expect(matches[1].title).toContain('concierge list cut off wide');
  expect(matches[0].url).toContain('linear.app');
});

test('read gate: canRead true shows full text from any component, false hides the candidate', async () => {
  const seen: unknown[] = [];
  const { app } = setup({ ownership: registry, features: { duplicates: { canRead: (r, c) => { seen.push([r.id, c]); return c.issueId === '1'; } } } }, {
    samePage: [
      gcand('1', 'concierge list cut off narrow', gated('concierge list cut off narrow', OTHER, 'other-component')),
      gcand('2', 'concierge list cut off wide', gated('concierge list cut off wide')),
    ],
  });
  const { matches } = await (await ask(app)).json();
  expect(matches.map((m: { id: string }) => m.id)).toEqual(['1']);
  expect(matches[0]).toMatchObject({ redacted: false, title: expect.stringContaining('narrow') });
  expect(seen[0]).toEqual([reporter.id, { issueId: '1', componentId: 'other-component', accountId: null, unverifiedReporterEmail: 'other@example.com' }]);
});

test('read gate: a canRead that throws hides the candidate', async () => {
  const { app } = setup({ ownership: registry, features: { duplicates: { canRead: () => { throw new Error('boom'); } } } }, {
    samePage: [gcand('1', 'concierge list cut off narrow', gated('concierge list cut off narrow'))],
  });
  expect((await (await ask(app)).json()).matches).toEqual([]);
});

const join = (app: ReturnType<typeof setup>['app']) =>
  app.handleReport(post({ ...report, duplicate_of: issue.id }));

test('read gate: joining a candidate the reporter cannot read is rejected with 403 and writes nothing', async () => {
  const hidden = setup({ ownership: registry, features: { duplicates: { canRead: () => false } } }, { description: gated('x text here') });
  expect((await join(hidden.app)).status).toBe(403);
  expect(hidden.calls.map((c) => c.operation)).toEqual(['Issue']);

  const redacted = setup({ ownership: registry, features: { duplicates: true } }, { description: gated('x text here') });
  expect((await join(redacted.app)).status).toBe(403);
  expect(redacted.calls.map((c) => c.operation)).toEqual(['Issue']);

  const other = setup({ ownership: registry, features: { duplicates: true } }, { description: gated('x text here', OTHER, 'other-component') });
  expect((await join(other.app)).status).toBe(403);
  expect(other.calls.map((c) => c.operation)).toEqual(['Issue']);
});

test('read gate: joining is allowed only for fully readable candidates (canRead true, or your own by signed reference)', async () => {
  for (const [config, description] of [
    [{ ownership: registry, features: { duplicates: { canRead: () => true } } }, gated('x text here', OTHER, 'other-component')],
    [{ features: { duplicates: true } }, gated('x text here', OTHER, 'other-component') + `\n**rBug reporter ref:** \`${reporterRefFor(issue.id, reporter.id)}\``],
  ] as const) {
    const { app, calls } = setup(config as never, { description });
    expect((await join(app)).status).toBe(201);
    expect(calls.map((c) => c.operation)).toContain('AddComment');
  }
});

// ---- 0.3.x areas back-compat ----

const legacy = { areas: ['CRM', 'Pharmacy'], linear: { ...linear, assigneeByArea: { CRM: 'user-crm' } } };
const warned = () => { const events: string[] = []; return { events, logger: { warn: (e: string) => events.push(e), error() {} } }; };

test('areas without a registry keep the 0.3.x behavior end to end, with one deprecation warning', async () => {
  const w = warned();
  const { app, calls } = setup({ ...legacy, logger: w.logger });
  expect((await (await app.fetch(new Request(baseUrl + '/config'))).json()).areas).toEqual(['CRM', 'Pharmacy']);
  expect((await app.handleReport(post({ ...report }))).status).toBe(422);
  expect((await app.handleReport(post({ ...report, area: 'Nope' }))).status).toBe(422);
  expect((await app.handleReport(post({ ...report, area: 'CRM' }))).status).toBe(201);
  const input = (calls.find((c) => c.operation === 'CreateIssue')?.body as { variables: { input: Record<string, string> } }).variables.input;
  expect(input.assigneeId).toBe('user-crm');
  expect(input.title).toContain('CRM: ');
  expect(input.description).toContain('**Area:** CRM');
  expect(JSON.stringify(calls.find((c) => c.url.href === slackApi + '/chat.postMessage')?.body)).toContain('P2: CRM');
  expect(w.events.filter((e) => e === 'deprecated_areas')).toHaveLength(1);
});

test('with a registry, areas and assigneeByArea are ignored with the warning', async () => {
  const w = warned();
  const { app, calls } = setup({ ...legacy, ownership: registry, logger: w.logger }, { users: [{ id: 'user-t', email: null, active: true }] });
  expect((await (await app.fetch(new Request(baseUrl + '/config'))).json()).areas).toEqual([]);
  expect((await app.handleReport(post({ ...report, area: 'CRM' }))).status).toBe(201);
  const input = (calls.find((c) => c.operation === 'CreateIssue')?.body as { variables: { input: Record<string, string> } }).variables.input;
  expect(input.assigneeId).not.toBe('user-crm');
  expect(input.description).not.toContain('**Area:**');
  expect(w.events.filter((e) => e === 'deprecated_areas')).toHaveLength(1);
});

// ---- clear titles ----

const openai = { apiKey: 'sk-example' };
const openaiCalls = (calls: ReturnType<typeof setup>['calls']) => calls.filter((c) => c.url.origin === 'https://api.openai.com');
const createdTitle = (calls: ReturnType<typeof setup>['calls']) =>
  ((calls.find((c) => c.operation === 'CreateIssue')?.body as { variables: { input: { title: string } } }).variables.input.title);
const titled = { ownership: registry, openai, features: { generatedTitles: true } };
const longReport = { ...report, what_happened: 'The requests list stops short of the bottom of the screen' };

test('titles: a clear title keeps the tier and component prefix and stays within 90 characters', async () => {
  const text = 'Requests list stops short of the bottom of the screen';
  const { app, calls } = setup(titled, { users: [], titleReply: `"${text}."` });
  await app.handleReport(post(longReport));
  expect(createdTitle(calls)).toBe(`[P2] Concierge requests: ${text}`);
  expect(createdTitle(calls).length).toBeLessThanOrEqual(90);
  const request = openaiCalls(calls)[0]!.body as { temperature: number; max_completion_tokens: number; messages: Array<{ content: string }> };
  expect(request).toMatchObject({ temperature: 0, max_completion_tokens: 60 });
  expect(request.messages[0]!.content).toMatch(/names of people.*dates of birth.*contact details.*record or account numbers/s);
  expect(JSON.stringify(request)).not.toContain('base64');
});

test.each([
  ['a long digit run', 'Patient 123456 list stops short of the screen'],
  ['an email address', 'List fails for jane@example.org on the page'],
  ['a phone-like string', 'List fails when calling 555-123-4567 from page'],
  ['a link', 'List fails at https://example.org/path on the page'],
])('titles: output with %s is rejected and today\'s title is used', async (_name, reply) => {
  const { app, calls } = setup(titled, { users: [], titleReply: reply });
  await app.handleReport(post(longReport));
  expect(createdTitle(calls)).toBe(`[P2] ${longReport.what_happened}`);
});

type TitleRequest = { messages: Array<{ content: string | Array<{ type: string; text?: string; image_url?: { url: string } }> }> };
const titleRequest = (calls: ReturnType<typeof setup>['calls']) => openaiCalls(calls)[0]!.body as TitleRequest;
const withSteps = (...events: unknown[]) => ({
  steps: { version: 1, window_ms: 60_000, events: [{ type: 'navigation', offset_ms: -5000, route: '/concierge' }, ...events] },
});
const ok = { type: 'request', offset_ms: -3000, method: 'GET', endpoint: '/api/concierge/list', status: 200, duration_ms: 120 };
const failed = { type: 'request', offset_ms: -2000, method: 'POST', endpoint: '/api/concierge/save', status: 500, duration_ms: 90 };

test('titles: the model is told the priority order and that it may answer NONE', async () => {
  const { app, calls } = setup(titled, { users: [], titleReply: 'unused title text here' });
  await app.handleReport(post(longReport));
  const system = titleRequest(calls).messages[0]!.content as string;
  expect(system).toMatch(/1\. The reporter's words.*2\. Clear errors visible in the screenshot.*3\. Failed requests/s);
  expect(system).toMatch(/Never add a symptom that no source states/);
  expect(system).toMatch(/return exactly NONE/);
});

test.each(['NONE', '"None."', 'none'])('titles: a %s answer keeps the reporter\'s first line', async (reply) => {
  const thin = { ...report, what_happened: 'This is a test' };
  const { app, calls } = setup(titled, { users: [], titleReply: reply });
  await app.handleReport(post(thin));
  expect(createdTitle(calls)).toBe('[P2] This is a test');
});

test('titles: only failed requests are sent, never successful ones', async () => {
  const config = { ...titled, features: { ...titled.features, steps: true } };
  const quiet = setup(config, { users: [], titleReply: 'NONE' });
  await quiet.app.handleReport(post({ ...longReport, evidence: withSteps(ok).steps }));
  expect(JSON.stringify(titleRequest(quiet.calls))).not.toContain('/api/concierge/list');
  expect(titleRequest(quiet.calls).messages[1]!.content as string).not.toContain('Failed requests');

  const loud = setup(config, { users: [], titleReply: 'NONE' });
  await loud.app.handleReport(post({ ...longReport, evidence: withSteps(ok, failed).steps }));
  const user = titleRequest(loud.calls).messages[1]!.content as string;
  // Endpoints arrive masked by the evidence parser, as everywhere else.
  expect(user).toMatch(/Failed requests:\nPOST \/api\/concierge\/\S+ → 500$/);
  expect(user).not.toContain('/api/concierge/list');
});

test('titles: the screenshot is sent only when generatedTitles.screenshots is on', async () => {
  const off = setup(titled, { users: [], titleReply: 'unused title text here' });
  await off.app.handleReport(post({ ...longReport, screenshots: [screenshot] }));
  expect(JSON.stringify(titleRequest(off.calls))).not.toContain('image_url');

  const on = setup({ ...titled, features: { generatedTitles: { screenshots: true } } }, {
    users: [], titleReply: JSON.stringify({ source: 'screenshot', visible_error: 'Save failed (500)', title: 'Save button shows an error' }),
  });
  await on.app.handleReport(post({ ...longReport, what_happened: 'Check the report in the attached screenshot', screenshots: [screenshot] }));
  const parts = titleRequest(on.calls).messages[1]!.content as Array<{ type: string; text?: string; image_url?: { url: string } }>;
  expect(parts[0]).toMatchObject({ type: 'text', text: expect.stringContaining('Check the report in the attached screenshot') });
  expect(parts[1]!.image_url!.url).toBe(`data:image/png;base64,${screenshot.base64}`);
  expect(createdTitle(on.calls)).toBe('[P2] Concierge requests: Save button shows an error');
});

test('titles: a provider failure never blocks the report', async () => {
  const { app, calls } = setup(titled, { users: [], titleReply: 'fail' });
  const response = await app.handleReport(post(longReport));
  expect(response.status).toBe(201);
  expect(createdTitle(calls)).toBe(`[P2] ${longReport.what_happened}`);
});

test('titles: without an openai key no model is called and the title is unchanged', async () => {
  const { app, calls } = setup({ ownership: registry }, { users: [] });
  await app.handleReport(post(longReport));
  expect(openaiCalls(calls)).toEqual([]);
  expect(createdTitle(calls)).toBe(`[P2] ${longReport.what_happened}`);
});

test.each([
  ['[P2] Concierge bug report', true],
  ['[P1] bug report', true],
  ['[P2] Concierge: it is broken', true],
  ['[P2] The list is cut off', true],
  ['[P2] Concierge: Requests list stops short of the bottom of the screen', false],
  ['[P3] Save button shows an error after editing the profile name', false],
] as const)('vague title detection: %s is vague=%s', (title, vague) => {
  expect(isVagueTitle(title)).toBe(vague);
});

const vagueIssue = (id: string, title: string, description: string, updatedAt = '2026-01-01T00:00:00Z') =>
  candidate(id, 'concierge list cut off narrow', { title, description, updatedAt });
const own = '**Reporter:** Example Reporter (reporter@example.com)';
const mine = gated('The concierge list is cut off on a narrow screen. More words follow here.', own);
const canAll = { ownership: registry, openai, features: { duplicates: { canRead: () => true }, generatedTitles: true } };

test('summaries: a readable vague candidate gets a generated one-line summary, once per change (cache)', async () => {
  const reply = 'Concierge requests list is cut off on narrow screens';
  const { app, calls } = setup(canAll, { titleReply: reply, samePage: [vagueIssue('1', '[P2] Concierge bug report', mine)] });
  const first = (await (await ask(app)).json()).matches[0];
  expect(first).toMatchObject({ title: '[P2] Concierge bug report', summary: reply, joinable: true });
  await ask(app);
  expect(openaiCalls(calls)).toHaveLength(1);
});

test('summaries: a changed issue (new updatedAt) is summarized again', async () => {
  const issues = [vagueIssue('1', '[P2] Concierge bug report', mine, 'v1')];
  const { app, calls } = setup(canAll, { titleReply: 'Summary text for the changed issue', samePage: issues });
  await ask(app);
  await ask(app);
  expect(openaiCalls(calls)).toHaveLength(1);
  issues[0] = vagueIssue('1', '[P2] Concierge bug report', mine, 'v2');
  await ask(app);
  expect(openaiCalls(calls)).toHaveLength(2);
});

test('summaries: a clear title gets no summary and no model call', async () => {
  const { app, calls } = setup(canAll, { titleReply: 'unused summary text here', samePage: [
    vagueIssue('1', '[P2] Concierge: Requests list stops short of the bottom of the screen', mine),
  ] });
  expect((await (await ask(app)).json()).matches[0].summary).toBeNull();
  expect(openaiCalls(calls)).toEqual([]);
});

test('summaries: unsafe or failed summaries fall back to the first sentence of the description', async () => {
  for (const titleReply of ['Call 555-123-4567 about the list', 'fail'] as const) {
    const { app } = setup(canAll, { titleReply, samePage: [vagueIssue('1', '[P2] Concierge bug report', mine)] });
    expect((await (await ask(app)).json()).matches[0].summary).toBe('The concierge list is cut off on a narrow screen.');
  }
});

test('summaries: without a key readable candidates show the title and the first sentence, up to 140 characters', async () => {
  const long = `${'The concierge list is cut off '.repeat(8)}on a narrow screen.`;
  const { app, calls } = setup({ ownership: registry, features: { duplicates: { canRead: () => true } } }, {
    samePage: [vagueIssue('1', '[P2] Concierge bug report', gated(long, own))],
  });
  const match = (await (await ask(app)).json()).matches[0];
  expect(match.title).toBe('[P2] Concierge bug report');
  expect(match.summary.length).toBeLessThanOrEqual(140);
  expect(match.summary.endsWith('…')).toBe(true);
  expect(openaiCalls(calls)).toEqual([]);
});

test('summaries: redacted candidates never get a summary or a model call, and cannot be joined', async () => {
  const { app, calls } = setup({ ownership: registry, openai, features: { duplicates: true, generatedTitles: true } }, {
    titleReply: 'should never be requested for this one',
    samePage: [vagueIssue('1', '[P2] Concierge bug report', gated('Secret wording about a person here'))],
  });
  const body = await (await ask(app)).json();
  expect(body.matches[0]).toMatchObject({ redacted: true, joinable: false, summary: null, title: 'Open report in Concierge requests' });
  expect(JSON.stringify(body)).not.toContain('Secret wording');
  expect(openaiCalls(calls)).toEqual([]);
});

test('summaries: vague titles are written back to Linear only when rewriteVagueTitles is on', async () => {
  const reply = 'Concierge requests list is cut off on narrow screens';
  const off = setup(canAll, { titleReply: reply, samePage: [vagueIssue('1', '[P2] Concierge bug report', mine)] });
  await ask(off.app);
  expect(off.calls.some((c) => c.operation === 'UpdateIssueTitle')).toBe(false);

  const on = setup({ ...canAll, features: { duplicates: { canRead: () => true, rewriteVagueTitles: true }, generatedTitles: true } }, {
    titleReply: reply, samePage: [vagueIssue('1', '[P2] Concierge bug report', mine)],
  });
  await ask(on.app);
  const write = on.calls.find((c) => c.operation === 'UpdateIssueTitle')?.body as { variables: { input: { title: string } } };
  expect(write.variables.input.title).toBe(`[P2] Concierge requests: ${reply}`);
});

test('generatedTitles needs an openai key, and rewriteVagueTitles needs generatedTitles', () => {
  expect(() => createBugApp({ getReporter, linear, features: { generatedTitles: true } })).toThrow('features.generatedTitles needs openai');
  expect(() => createBugApp({ getReporter, linear, openai, features: { duplicates: { rewriteVagueTitles: true } } })).toThrow('rewriteVagueTitles needs features.generatedTitles');
  expect(() => createBugApp({ getReporter, linear, openai, features: { generatedTitles: true, duplicates: { rewriteVagueTitles: true } } })).not.toThrow();
});

test('an openai key alone (screenshot drafts) never sends report text for titles or summaries', async () => {
  const issues = [vagueIssue('1', '[P2] Concierge bug report', mine)];
  const { app, calls } = setup({ ownership: registry, openai, features: { duplicates: { canRead: () => true } } }, { titleReply: 'would be a title here', samePage: issues });
  await app.handleReport(post(longReport));
  await ask(app);
  expect(openaiCalls(calls)).toEqual([]);
  expect(createdTitle(calls)).toBe(`[P2] ${longReport.what_happened}`);
  expect((await (await ask(app)).json()).matches[0].summary).toBe('The concierge list is cut off on a narrow screen.');
});

test('the summary cache evicts the least recently used entry', async () => {
  const { SummaryCache } = await import('../../src/server/titles.js');
  const cache = new SummaryCache(2);
  cache.set('a', 'one');
  cache.set('b', null);
  cache.get('a');
  cache.set('c', 'three');
  expect(cache.has('b')).toBe(false);
  expect(cache.get('a')).toBe('one');
  expect(cache.get('c')).toBe('three');
});

test('titles: the phrase is asked to fit the space left after a long component prefix, and is cut at a word, never with an ellipsis', async () => {
  const long = structuredClone(registry);
  long.components[0]!.name = 'Concierge requests and assignments board';
  const reply = 'Requests list on the screen is cut off and does not fill the available space at all';
  const { app, calls } = setup({ ownership: long, openai, features: { generatedTitles: true } }, { users: [], titleReply: reply });
  await app.handleReport(post(longReport));
  const title = createdTitle(calls);
  const prefix = '[P2] Concierge requests and assignments board: ';
  expect(title.startsWith(prefix)).toBe(true);
  expect(title.length).toBeLessThanOrEqual(90);
  expect(title).not.toContain('…');
  expect(reply.startsWith(title.slice(prefix.length))).toBe(true);
  expect(title.slice(prefix.length)).toMatch(/\w$/);
  const prompt = (openaiCalls(calls)[0]!.body as { messages: Array<{ content: string }> }).messages[0]!.content;
  expect(prompt).toContain(`at most ${90 - prefix.length} characters`);
  expect(prompt).toMatch(/routes or paths/);
});

test('titles: a phrase containing a route is rejected', async () => {
  const { app, calls } = setup(titled, { users: [], titleReply: 'Requests list on /concierge screen is cut off' });
  await app.handleReport(post(longReport));
  expect(createdTitle(calls)).toBe(`[P2] ${longReport.what_happened}`);
});

// ---- review fixes: content oracle, forged markers, own-report proof ----

test('/matches is not a content oracle: what other people wrote never changes what a reporter sees', async () => {
  const hernandez = gated('Hernandez needs a wheelchair transfer on the concierge list');
  const options = { samePage: [gcand('1', 'Hernandez needs a wheelchair transfer', hernandez)], search: [gcand('1', 'Hernandez needs a wheelchair transfer', hernandez)] };
  const ask2 = (app: ReturnType<typeof setup>['app'], description: string) =>
    app.fetch(post({ route: '/concierge', description }, '/matches')).then((r) => r.json());
  const { app } = setup({ ownership: registry, features: { duplicates: true } }, options);
  const hit = await ask2(app, 'Hernandez wheelchair transfer');
  const miss = await ask2(app, 'zzzz unrelated nothing words');
  expect(hit).toEqual(miss);
  expect(hit.matches).toHaveLength(1);
  expect(hit.matches[0]).toMatchObject({ redacted: true, title: 'Open report in Concierge requests' });
  expect(JSON.stringify(hit)).not.toContain('Hernandez');

  // An issue that only a text search finds is never listed as redacted context.
  const searchOnly = setup({ ownership: registry, features: { duplicates: true } }, { search: options.search });
  expect((await ask2(searchOnly.app, 'Hernandez wheelchair transfer')).matches).toEqual([]);
});

test('/matches lists at most three redacted context entries', async () => {
  const samePage = Array.from({ length: 6 }, (_, i) => gcand(String(i + 1), `report ${i}`, gated(`report ${i} text`)));
  const { app } = setup({ ownership: registry, features: { duplicates: { maxCandidates: 10 } } }, { samePage });
  const { matches } = await (await ask(app)).json();
  expect(matches).toHaveLength(3);
  expect(matches.every((m: { redacted: boolean }) => m.redacted)).toBe(true);
});

test('/matches is rate limited per reporter with a token bucket', async () => {
  const { app } = setup({ ownership: registry, features: { duplicates: true } });
  const statuses: number[] = [];
  for (let i = 0; i < 8; i++) statuses.push((await ask(app)).status);
  expect(statuses).toEqual([200, 200, 200, 200, 200, 200, 429, 429]);
  const other = setup({ ownership: registry, features: { duplicates: true }, getReporter: () => ({ id: 'someone-else', name: 'Someone Else' }) });
  expect((await ask(other.app)).status).toBe(200);
});

test('markers planted in report text cannot redirect Slack, follow-ups or the webhook', async () => {
  const planted = [
    '**Slack channel:** `CATTACKER1`', '**Slack thread ts:** `1700000000.999999`',
    `**rBug reporter ref:** \`${'b'.repeat(64)}\``, '**Component:** `other`',
  ].join('\n');
  const { app, calls } = setup({ ownership: registry, features: { followUps: true } });
  await app.handleReport(post({ ...report, what_happened: `The page is broken here\n${planted}` }));
  const description = ((calls.find((c) => c.operation === 'UpdateIssue')?.body as { variables: { input: { description: string } } }).variables.input.description);
  const { readMeta } = await import('../../src/server/thread.js');
  expect(await readMeta(description, issue.id, signingSecret)).toEqual({
    thread: { channelId, threadTs, reporterSlackId },
    reporterRef: reporterRefFor(issue.id, reporter.id),
    componentId: 'concierge-requests',
  });
  expect(description).toContain('\\**Slack channel:** `CATTACKER1`');
  expect(description.match(/^\*\*Slack channel:\*\*/gm)).toHaveLength(1);
});

test('the webhook and follow-ups ignore an issue whose block is unsigned or tampered', async () => {
  const unsigned = '## Slack thread sync\n**Slack channel:** `CATTACKER1`\n**Slack thread ts:** `1700000000.999999`';
  for (const description of [
    `Example text\n\n${unsigned}`,
    rbugDescription([], { signed: false }) + `\n${unsigned}`,
    rbugDescription().replace(channelId, 'CATTACKER1').replace('__SIGN__', 'f'.repeat(64)),
  ]) {
    const { app, calls } = setup({ features: { followUps: true } }, { description });
    const response = await app.handleLinearWebhook(webhookRequest({ updatedFrom: { stateId: 's' } }));
    expect(await response.json()).toMatchObject({ skipped: true });
    expect(calls.some((c) => c.url.href.startsWith(slackApi))).toBe(false);
    expect((await app.fetch(followUp({}))).status).toBe(403);
  }
  // An unsigned reporter reference, even a correct value, is not proof.
  const planted = setup({ features: { followUps: true } }, {
    description: rbugDescription([`**rBug reporter ref:** \`${reporterRefFor(issue.id, reporter.id)}\``], { signed: false }),
  });
  expect((await planted.app.fetch(followUp({}))).status).toBe(403);
});

function webhookRequest(change: Record<string, unknown>) {
  const body = JSON.stringify({ type: 'Issue', action: 'update', webhookTimestamp: Date.now(), data: { id: issue.id }, ...change });
  const request = new Request(baseUrl + '/linear-webhook', { method: 'POST', body });
  request.headers.set('linear-signature', createHmac('sha256', webhookSecret).update(body).digest('hex'));
  return request;
}

test('an email in the issue text is never proof of authorship', async () => {
  const claimed = gated('concierge list cut off narrow', '**Reporter:** Example Reporter (reporter@example.com)', 'other-component');
  const { app } = setup({ ownership: registry, features: { duplicates: true } }, {
    samePage: [gcand('1', 'concierge list cut off narrow', claimed)], description: claimed,
  });
  expect((await (await ask(app)).json()).matches).toEqual([]);
  expect((await join(app)).status).toBe(403);
});

test('the signed reporter reference is stored when duplicates is on, even without followUps', async () => {
  const { app, calls } = setup({ features: { duplicates: true } });
  await app.handleReport(post(report));
  const description = ((calls.find((c) => c.operation === 'UpdateIssue')?.body as { variables: { input: { description: string } } }).variables.input.description);
  expect(description).toContain(`**rBug reporter ref:** \`${reporterRefFor(issue.id, reporter.id)}\``);
});

test('the Linear webhook short-circuits a replayed delivery, even with a fresh or missing delivery header', async () => {
  const { app, calls } = setup({}, { description: rbugDescription() });
  const first = webhookRequest({ updatedFrom: { stateId: 's' } });
  const replay = first.clone();
  const withFreshHeader = first.clone();
  withFreshHeader.headers.set('linear-delivery', 'attacker-chosen-id');
  const another = webhookRequest({ updatedFrom: { stateId: 's' }, webhookTimestamp: Date.now() + 5 });

  expect(await (await app.handleLinearWebhook(first)).json()).toEqual({ ok: true });
  expect(await (await app.handleLinearWebhook(replay)).json()).toEqual({ ok: true, duplicate: true });
  expect(await (await app.handleLinearWebhook(withFreshHeader)).json()).toEqual({ ok: true, duplicate: true });
  // A genuinely different delivery is still handled, and writes the same status line.
  expect(await (await app.handleLinearWebhook(another)).json()).toEqual({ ok: true });
  const updates = calls.filter((c) => c.url.href === slackApi + '/chat.update');
  expect(updates).toHaveLength(2);
  expect(JSON.stringify(updates[1]!.body)).toBe(JSON.stringify(updates[0]!.body));
  expect(calls.filter((c) => c.url.href === slackApi + '/chat.postMessage')).toHaveLength(0);
});

test('a delivery whose Slack update fails is released, so Linear\'s retry is handled', async () => {
  const options = { description: rbugDescription(), slackErrors: { 'chat.update': 'ratelimited' } as Record<string, string> };
  const { app, calls } = setup({}, options);
  const first = webhookRequest({ updatedFrom: { stateId: 's' } });
  const retry = first.clone();
  expect((await app.handleLinearWebhook(first)).status).toBe(502);
  options.slackErrors = {};
  expect(await (await app.handleLinearWebhook(retry)).json()).toEqual({ ok: true });
  expect(calls.filter((c) => c.url.href === slackApi + '/chat.update')).toHaveLength(2);
});

// ---- second review: ids, signing secret, masking vs globs, enumeration, abort reasons ----

test('component ids that the signed block cannot carry are rejected at startup', () => {
  for (const id of ['Orders & Billing', 'orders/list', 'Orders', ' x', 'a b', '-lead']) {
    const bad = structuredClone(registry);
    bad.components[0]!.id = id;
    expect(() => createBugApp({ getReporter, ownership: bad })).toThrow(/id must be lowercase/);
  }
  const ok = structuredClone(registry);
  ok.components[0]!.id = 'orders.list_v2-a';
  expect(() => createBugApp({ getReporter, ownership: ok })).not.toThrow();
});

test('a component id round-trips through the signed block', async () => {
  const { appendMeta, readMeta } = await import('../../src/server/thread.js');
  const meta = { thread: null, reporterRef: null, componentId: 'orders.list_v2-a' };
  expect(await readMeta(await appendMeta('d', 'i1', 'k', meta), 'i1', 'k')).toEqual(meta);
  // The writer drops an id the reader could not accept, so a block is never signed and then unreadable.
  const dropped = await appendMeta('d', 'i1', 'k', { ...meta, componentId: 'Orders & Billing' });
  expect(await readMeta(dropped, 'i1', 'k')).toEqual({ ...meta, componentId: null });
});

const SECRET = 's'.repeat(40);
const NEW_SECRET = 'n'.repeat(40);
const signedWith = (secret: string, id = issue.id) => {
  const ref = createHmac('sha256', secret).update(`reporter:${id}:${reporter.id}`).digest('hex');
  const canonical = ['rbug-meta-v1', id, channelId, threadTs, reporterSlackId, '', ref].join('|');
  return [
    'Text', '', '**Reporter:** Example Reporter', '**Severity:** P2', '## What happened', '', 'The concierge list is cut off', '',
    '---', '## rBug metadata', `**Slack channel:** \`${channelId}\``, `**Slack thread ts:** \`${threadTs}\``,
    `**Reporter Slack:** \`${reporterSlackId}\``, `**rBug reporter ref:** \`${ref}\``,
    `**rBug signature:** \`${createHmac('sha256', secret).update(canonical).digest('hex')}\``,
  ].join('\n');
};

test('signingSecret signs new blocks and is required to be at least 32 bytes; the Linear key never signs', async () => {
  expect(() => createBugApp({ getReporter, linear, signingSecret: 'short' })).toThrow('at least 32 bytes');
  const warnings: string[] = [];
  const logger = { warn: (e: string) => warnings.push(e), error() {} };
  const { app, calls } = setup({ logger, signingSecret: SECRET, features: { followUps: true } });
  expect(warnings).not.toContain('signing_secret_missing');
  await app.handleReport(post(report));
  const written = ((calls.find((c) => c.operation === 'UpdateIssue')?.body as { variables: { input: { description: string } } }).variables.input.description);
  const { readMeta } = await import('../../src/server/thread.js');
  expect(await readMeta(written, issue.id, SECRET)).not.toBeNull();
  expect(await readMeta(written, issue.id, linear.apiKey)).toBeNull();
});

test('without signingSecret every signing route answers 503 before any vendor call, with one fixed warning', async () => {
  const warnings: Array<[string, unknown]> = [];
  const logger = { warn: (e: string, d?: unknown) => warnings.push([e, d]), error() {} };
  const { app, calls } = setup(
    { logger, signingSecret: undefined, ownership: registry, features: { duplicates: true, followUps: true } },
    { description: rbugDescription() },
  );
  expect(warnings.filter(([e]) => e === 'signing_secret_missing')).toHaveLength(1);
  expect(JSON.stringify(warnings)).not.toContain(linear.apiKey);
  const responses = [
    await app.handleReport(post(report)),
    await app.handleReport(post({ ...report, duplicate_of: issue.id })),
    await app.fetch(followUp({})),
    await app.fetch(post({ route: '/concierge', description: 'The list is cut off' }, '/matches')),
    await app.handleLinearWebhook(webhookRequest({ updatedFrom: { stateId: 's' } })),
  ];
  expect(responses.map((r) => r.status)).toEqual([503, 503, 503, 503, 503]);
  expect(calls).toEqual([]);
  // Config and drafts neither sign nor verify, so they still answer.
  expect((await app.fetch(new Request(baseUrl + '/config'))).status).toBe(200);
});

test('rotation: previousSigningSecrets verify old issues but never sign, and an unlisted secret is refused', async () => {
  const old = signedWith(SECRET);
  const rotated = setup({ signingSecret: NEW_SECRET, previousSigningSecrets: [SECRET], features: { followUps: true } }, { description: old });
  expect((await rotated.app.fetch(followUp({}))).status).toBe(201);
  const response = await rotated.app.handleLinearWebhook(webhookRequest({ updatedFrom: { stateId: 's' } }));
  expect(await response.json()).toEqual({ ok: true });

  const unlisted = setup({ signingSecret: NEW_SECRET, features: { followUps: true } }, { description: old });
  expect((await unlisted.app.fetch(followUp({}))).status).toBe(403);
});

test('an rBug issue with no valid block logs meta_invalid, without report text, in each path', async () => {
  const events: Array<[string, unknown]> = [];
  const logger = { warn: (e: string, d?: unknown) => events.push([e, d]), error() {} };
  const broken = rbugDescription().replace('__SIGN__', 'f'.repeat(64));
  const { app } = setup({ logger, features: { followUps: true, duplicates: true } }, { description: broken });
  await app.handleLinearWebhook(webhookRequest({ updatedFrom: { stateId: 's' } }));
  await app.fetch(followUp({}));
  await app.handleReport(post({ ...report, duplicate_of: issue.id }));
  const invalid = events.filter(([e]) => e === 'meta_invalid');
  expect(invalid.map(([, d]) => (d as { where: string }).where).sort()).toEqual(['follow-up', 'join', 'webhook']);
  expect(JSON.stringify(invalid)).not.toContain('concierge list');
});

// ---- masking versus globs ----

const words = (...globs: string[]) => {
  const r = structuredClone(registry);
  r.components[0]!.match = { routes: globs.filter((g) => g.startsWith('/')), endpoints: globs.filter((g) => !g.startsWith('/')) };
  return r;
};

test('literal glob segments with digits, dots and underscores, and partial wildcards, still match after masking', async () => {
  const { normalizePath, pathWordSet } = await import('../../src/shared/normalize.js');
  const { routeWords } = await import('../../src/server/ownership.js');
  const { routeOwner } = await import('../../src/server/route-owner.js');
  const r = words('/oauth2/**', '/export.csv', 'GET /api/order*', '/files/data_v2/**');
  const allow = pathWordSet(routeWords(r));
  const masked = (p: string) => normalizePath(p, allow);
  expect(masked('/oauth2/callback')).toBe('/oauth2/:id');
  expect(masked('/export.csv')).toBe('/export.csv');
  expect(masked('/api/orders')).toBe('/api/orders');
  expect(masked('/api/order-98765')).toBe('/api/:id');
  expect(masked('/api/orders/jane-doe')).toBe('/api/orders/:id');
  expect(masked('/files/data_v2/x')).toBe('/files/data_v2/:id');
  const summary = (route: string) => ({ route, failedRequests: [], errors: [], allRequestsOk: true, requestCount: 0 });
  for (const route of ['/oauth2/callback', '/export.csv', '/files/data_v2/x']) {
    expect(routeOwner(r, summary(masked(route)), { text: '' }).componentId).toBe('concierge-requests');
  }
});

test('masked routes keep working end to end for a registry with such globs', async () => {
  const r = words('/oauth2/**');
  const { app, calls } = setup({ ownership: r, features: { steps: true } }, { users: [] });
  await app.handleReport(post({ ...report, current_url: 'https://app.example/oauth2/callback?code=x' }));
  const input = (calls.find((c) => c.operation === 'CreateIssue')?.body as { variables: { input: { description: string } } }).variables.input;
  expect(input.description).toContain('**Component:** `concierge-requests`');
});

test('/config sends the allowlist the widget needs, and routes it from the registry', async () => {
  const { app } = setup({ ownership: words('/oauth2/**', 'GET /api/order*'), features: { steps: true } });
  const body = await (await app.fetch(new Request(baseUrl + '/config'))).json();
  expect(body.features.steps.pathWords).toEqual(['api', 'oauth2', 'order', 'orders']);
});

// ---- enumeration through lookup errors ----

function failingLookup(response: Response) {
  return createBugApp({
    getReporter, linear, slack, signingSecret, features: { duplicates: { canRead: () => true }, followUps: true },
    fetch: async () => response.clone(),
    logger: { warn() {}, error() {} },
  });
}
const notFound = () => Response.json({ errors: [{ message: 'Entity not found: Issue', extensions: { type: 'invalid input' } }], data: null });

test('duplicate_of and follow-ups answer a nonexistent issue like any other issue that cannot be used', async () => {
  const missing = failingLookup(notFound());
  const join = await missing.handleReport(post({ ...report, duplicate_of: 'nope-123' }));
  expect(join.status).toBe(403);
  const unjoinable = setup({ features: { duplicates: { canRead: () => false } } }, { description: rbugDescription() });
  const other = await unjoinable.app.handleReport(post({ ...report, duplicate_of: issue.id }));
  expect(await join.json()).toEqual(await other.json());
  expect((await missing.fetch(followUp({ issue: 'NOPE-1' }))).status).toBe(403);
});

test.each([
  ['a 503', () => Response.json({}, { status: 503 })],
  ['an auth failure', () => Response.json({ errors: [{ message: 'Authentication required', extensions: { type: 'authentication error' } }] })],
  ['a 401', () => Response.json({ errors: [{ message: 'Invalid API key' }] }, { status: 401 })],
])('a genuine Linear outage (%s) is still a 502', async (_name, make) => {
  const down = failingLookup(make());
  expect((await down.handleReport(post({ ...report, duplicate_of: 'nope-123' }))).status).toBe(502);
  expect((await down.fetch(followUp({ issue: 'NOPE-1' }))).status).toBe(502);
});

// ---- per-report title gate ----

const gatedTitles = (when: (request: Request, body: unknown) => boolean | Promise<boolean>) =>
  ({ ownership: registry, openai, features: { generatedTitles: { when: when as never } } });
const reply = 'Requests list stops short of the bottom of the screen';

test('generatedTitles.when true: the title is generated, and the hook sees the request and body', async () => {
  const seen: unknown[] = [];
  const { app, calls } = setup(gatedTitles((request, body) => { seen.push([request.method, (body as { tier: string }).tier]); return true; }), { users: [], titleReply: reply });
  await app.handleReport(post(longReport));
  expect(createdTitle(calls)).toBe(`[P2] Concierge requests: ${reply}`);
  expect(seen).toEqual([['POST', 'P2']]);
});

test('generatedTitles.when false or throwing: no model call and the usual title', async () => {
  for (const when of [() => false, async () => false, () => { throw new Error('boom'); }, async () => { throw new Error('boom'); }, () => undefined as never]) {
    const { app, calls } = setup(gatedTitles(when), { users: [], titleReply: reply });
    const response = await app.handleReport(post(longReport));
    expect(response.status).toBe(201);
    expect(openaiCalls(calls)).toEqual([]);
    expect(createdTitle(calls)).toBe(`[P2] ${longReport.what_happened}`);
  }
});

test('generatedTitles as an object without a hook generates for every report, and still needs openai', async () => {
  const { app, calls } = setup({ ownership: registry, openai, features: { generatedTitles: {} } }, { users: [], titleReply: reply });
  await app.handleReport(post(longReport));
  expect(createdTitle(calls)).toBe(`[P2] Concierge requests: ${reply}`);
  expect(() => createBugApp({ getReporter, linear, features: { generatedTitles: { when: () => true } } })).toThrow('features.generatedTitles needs openai');
});

test('the hook can skip one kind of report and not another', async () => {
  const when = (_r: Request, body: unknown) => !/^Auto-detected/.test((body as { what_happened: string }).what_happened);
  const { app, calls } = setup(gatedTitles(when), { users: [], titleReply: reply });
  await app.handleReport(post({ ...longReport, what_happened: 'Auto-detected client crash (segment-error).' }));
  expect(openaiCalls(calls)).toEqual([]);
  await app.handleReport(post(longReport));
  expect(openaiCalls(calls)).toHaveLength(1);
});

// ---- account-scoped duplicates ----

const acme = { ...reporter, accountId: 'org_acme' };
const withAccount = (text: string, account: string | null, extra: string[] = []) =>
  candidate('1', text, { description: rbugDescription([...(account ? [accountBlock(account)] : []), ...extra]).replace('The concierge list is cut off on small screens', text) });
const acctOpts = (getReporterFn: () => typeof acme | typeof reporter, extra: Record<string, unknown> = {}) =>
  ({ ownership: registry, features: { duplicates: true }, getReporter: getReporterFn, ...extra });

test('accounts: a report is stamped with the reporter account in the signed block, and an edited one fails verification', async () => {
  const { app, calls } = setup(acctOpts(() => acme));
  await app.handleReport(post(report));
  const description = ((calls.find((c) => c.operation === 'UpdateIssue')?.body as { variables: { input: { description: string } } }).variables.input.description);
  const { readMeta } = await import('../../src/server/thread.js');
  expect((await readMeta(description, issue.id, signingSecret))?.accountId).toBe('org_acme');
  expect(description).not.toContain('org_acme');
  const forged = description.replace(/\*\*Account:\*\* `[^`]+`/, accountBlock('org_other'));
  expect(forged).not.toBe(description);
  expect(await readMeta(forged, issue.id, signingSecret)).toBeNull();
});

test('accounts: the same account reads full text and can join, with no per-person gate', async () => {
  const mineOrNot = withAccount('concierge list cut off narrow screen', 'org_acme');
  const { app, calls } = setup(acctOpts(() => ({ ...acme, id: 'colleague' })), { samePage: [mineOrNot], description: mineOrNot.description });
  const { matches } = await (await ask(app)).json();
  expect(matches).toHaveLength(1);
  expect(matches[0]).toMatchObject({ redacted: false, joinable: true, title: expect.stringContaining('concierge list cut off') });
  expect(matches[0].url).toContain('linear.app');
  expect((await join(app)).status).toBe(201);
  expect(calls.map((c) => c.operation)).toContain('AddComment');
});

test('accounts: another account, or none, is never listed (not even redacted) and cannot be joined', async () => {
  const other = withAccount('concierge list cut off narrow screen', 'org_other');
  const none = candidate('2', 'concierge list cut off wide screen', { description: gated('concierge list cut off wide screen') });
  const { app } = setup(acctOpts(() => acme), { samePage: [other, none], search: [other, none] });
  expect((await (await ask(app)).json()).matches).toEqual([]);

  const bodies = new Set<string>();
  for (const description of [other.description, none.description, rbugDescription(), 'Some other issue']) {
    const { app: a, calls } = setup(acctOpts(() => acme), { description });
    const response = await a.handleReport(post({ ...report, duplicate_of: issue.id }));
    bodies.add(`${response.status} ${JSON.stringify(await response.json())}`);
    expect(calls.map((c) => c.operation)).toEqual(['Issue']);
  }
  expect([...bodies]).toHaveLength(1);
  expect([...bodies][0]).toMatch(/^403 /);
});

test('accounts: canRead only narrows within the account and sees the signed account id', async () => {
  const seen: unknown[] = [];
  const mine = withAccount('concierge list cut off narrow screen', 'org_acme');
  const deny = setup(acctOpts(() => acme, { features: { duplicates: { canRead: (_r: unknown, c: unknown) => { seen.push(c); return false; } } } }), { samePage: [mine] });
  expect((await (await ask(deny.app)).json()).matches).toEqual([]);
  expect(seen[0]).toMatchObject({ accountId: 'org_acme' });

  // canRead returning true cannot widen across accounts.
  const other = withAccount('concierge list cut off narrow screen', 'org_other');
  const widen = setup(acctOpts(() => acme, { features: { duplicates: { canRead: () => true } } }), { samePage: [other] });
  expect((await (await ask(widen.app)).json()).matches).toEqual([]);
  const allow = setup(acctOpts(() => acme, { features: { duplicates: { canRead: () => true } } }), { samePage: [mine] });
  expect((await (await ask(allow.app)).json()).matches).toHaveLength(1);
});

test('accounts: a reporter with no account sees duplicates exactly as before', async () => {
  const stamped = withAccount('concierge list cut off narrow screen', 'org_acme', ['**Component:** `concierge-requests`']);
  const { app } = setup({ ownership: registry, features: { duplicates: true } }, { samePage: [stamped] });
  const { matches } = await (await ask(app)).json();
  expect(matches).toHaveLength(1);
  expect(matches[0]).toMatchObject({ redacted: true, title: 'Open report in Concierge requests' });
  const plain = setup({ ownership: registry, features: { duplicates: true } }, { samePage: [candidate('1', 'concierge list cut off narrow', { description: gated('concierge list cut off narrow') })] });
  expect((await (await ask(plain.app)).json()).matches[0]).toMatchObject({ redacted: true });
});

test('accounts: an invalid account id fails the request instead of silently turning scoping off', async () => {
  for (const accountId of ['', 'x'.repeat(129)]) {
    const { app, calls } = setup({ getReporter: () => ({ ...reporter, accountId }) });
    expect((await app.handleReport(post(report))).status).toBe(401);
    expect(calls).toEqual([]);
  }
});

test('accounts: ids with any characters round-trip through the signed block', async () => {
  const { appendMeta, readMeta } = await import('../../src/server/thread.js');
  const meta = { thread: null, reporterRef: null, componentId: null, accountId: 'Org/ü 1:é+x' };
  expect(await readMeta(await appendMeta('d', 'i1', 'k', meta), 'i1', 'k')).toEqual(meta);
});

// ---- legacy Slack thread fallback ----

const legacyBlock = (channel = channelId, ts = threadTs) =>
  `Old report text\n\n---\n## Slack thread sync\n**Slack channel:** \`${channel}\`\n**Slack thread ts:** \`${ts}\``;
const sync = (extra: Record<string, unknown> = {}) => ({ features: { linearSync: { legacyThread: legacySlackThread } }, ...extra });
const hookThread = (calls: ReturnType<typeof setup>['calls']) => {
  const body = calls.find((c) => c.url.href === slackApi + '/chat.update')?.body as { channel: string; ts: string } | undefined;
  return body && { channel: body.channel, thread_ts: body.ts };
};

test('legacy thread: an issue without a signed block still syncs to its thread', async () => {
  const { app, calls } = setup(sync(), { description: legacyBlock() });
  const response = await app.handleLinearWebhook(webhookRequest({ updatedFrom: { stateId: 's' } }));
  expect(await response.json()).toEqual({ ok: true });
  expect(hookThread(calls)).toMatchObject({ channel: channelId, thread_ts: threadTs });
});

test('legacy thread: a close updates the status line and reaction but posts no thread reply', async () => {
  // The thread came from an editable description, so it is trusted for status sync only.
  const { app, calls, store } = setup(sync(), { description: legacyBlock(), state: { name: 'Done', type: 'completed' } });
  expect((await app.handleLinearWebhook(webhookRequest({ updatedFrom: { stateId: 's' } }))).status).toBe(200);
  expect(hookThread(calls)).toMatchObject({ channel: channelId, thread_ts: threadTs });
  expect([...store.reactions]).toEqual(['white_check_mark']);
  expect(calls.filter((c) => c.url.href === slackApi + '/chat.postMessage')).toEqual([]);
});

test('legacy thread: without the hook, or in another channel, or with a bad timestamp, nothing is posted', async () => {
  for (const [config, description] of [
    [{}, legacyBlock()],
    [sync(), legacyBlock('CATTACKER1')],
    [sync(), legacyBlock(channelId, 'not-a-ts')],
    [sync(), 'No thread here at all'],
    [{ features: { linearSync: { legacyThread: () => { throw new Error('boom'); } } } }, legacyBlock()],
  ] as const) {
    const { app, calls } = setup(config as never, { description });
    const response = await app.handleLinearWebhook(webhookRequest({ updatedFrom: { stateId: 's' } }));
    expect(await response.json()).toMatchObject({ skipped: true });
    expect(hookThread(calls)).toBeUndefined();
  }
});

test('legacy thread: a signed block wins, and an rBug block that fails verification never falls back', async () => {
  const signedElsewhere = rbugDescription().replace(threadTs, '1700000000.000999');
  const { app, calls } = setup(sync(), { description: rbugDescription() + `\n\n${legacyBlock(channelId, '1700000000.000555')}` });
  await app.handleLinearWebhook(webhookRequest({ updatedFrom: { stateId: 's' } }));
  expect(hookThread(calls)).toMatchObject({ thread_ts: threadTs });

  const broken = setup(sync(), { description: signedElsewhere.replace('__SIGN__', 'f'.repeat(64)) + `\n\n${legacyBlock()}` });
  const response = await broken.app.handleLinearWebhook(webhookRequest({ updatedFrom: { stateId: 's' } }));
  expect(await response.json()).toMatchObject({ skipped: true });
  expect(hookThread(broken.calls)).toBeUndefined();
});

test('legacy thread: follow-ups, joins and matches never use it', async () => {
  const description = legacyBlock();
  const { app, calls } = setup({ ...sync(), features: { linearSync: { legacyThread: legacySlackThread }, followUps: true, duplicates: true } }, { description });
  expect((await app.fetch(followUp({}))).status).toBe(403);
  expect((await app.handleReport(post({ ...report, duplicate_of: issue.id }))).status).toBe(403);
  expect(calls.map((c) => c.operation)).toEqual(['Issue', 'Issue']);
  const listed = setup({ ownership: registry, features: { duplicates: true, linearSync: { legacyThread: legacySlackThread } } }, { samePage: [candidate('1', 'concierge list cut off narrow', { description: description + '\n**Reporter:** x\n**Severity:** P2\n## What happened' })] });
  expect((await (await ask(listed.app)).json()).matches).toEqual([]);
});

test('legacySlackThread reads the common block and takes the last occurrence', () => {
  expect(legacySlackThread(legacyBlock())).toEqual({ channelId, threadTs });
  const planted = `**Slack channel:** \`CATTACKER1\`\n**Slack thread ts:** \`1.2\`\n${legacyBlock()}`;
  expect(legacySlackThread(planted)).toEqual({ channelId, threadTs });
  expect(legacySlackThread('nothing')).toBeNull();
});

test('linearSync as an object enables the module and is validated like true', () => {
  expect(() => createBugApp({ getReporter, linear: { apiKey: 'k', teamId: 't' }, slack, features: { linearSync: {} } })).toThrow('features.linearSync needs linear.webhookSecret');
  expect(() => createBugApp({ getReporter, linear: { apiKey: 'k', teamId: 't', webhookSecret: 's' }, slack, features: { linearSync: {} } })).not.toThrow();
});

test('titles: third-party failures never reach the title request', async () => {
  const config = { ...titled, features: { ...titled.features, steps: true } };
  const clerk = { type: 'request', offset_ms: -4000, method: 'POST', endpoint: 'sought-hermit-53.clerk.accounts.dev', status: 0, duration_ms: 50 };
  const drop = { type: 'request', offset_ms: -3500, method: 'GET', endpoint: '/api/concierge/list', status: 0, duration_ms: 40 };
  const recovered = { type: 'request', offset_ms: -3000, method: 'GET', endpoint: '/api/concierge/list', status: 200, duration_ms: 120 };
  const { app, calls } = setup(config, { users: [], titleReply: 'NONE' });
  await app.handleReport(post({ ...longReport, evidence: withSteps(clerk, drop, recovered).steps }));
  const user = titleRequest(calls).messages[1]!.content as string;
  expect(user).not.toContain('clerk');
  // The drop sits on a masked path, so the later success can't prove it recovered: it stays.
  expect(user).toMatch(/Failed requests:\nGET \/api\/\S+ → no response$/);
});

test('titles: a drop that a later request on the same unmasked path answered is left out', async () => {
  const { pickTitleFailures } = await import('../../src/server/titles.js');
  expect(pickTitleFailures([
    { method: 'GET', endpoint: '/health', status: 0 },
    { method: 'GET', endpoint: '/health', status: 200 },
    { method: 'POST', endpoint: '/health', status: 0 },
  ])).toEqual(['POST /health → no response']);
});

test('titles: a real failure survives next to filtered ones, and an earlier success never hides a later failure', async () => {
  const config = { ...titled, features: { ...titled.features, steps: true } };
  const ok = { type: 'request', offset_ms: -5000, method: 'POST', endpoint: '/api/concierge/save', status: 200, duration_ms: 90 };
  const dropped = { type: 'request', offset_ms: -4000, method: 'POST', endpoint: '/api/concierge/save', status: 0, duration_ms: 40 };
  const clerk = { type: 'request', offset_ms: -3000, method: 'POST', endpoint: 'sought-hermit-53.clerk.accounts.dev', status: 0, duration_ms: 50 };
  const { app, calls } = setup(config, { users: [], titleReply: 'NONE' });
  await app.handleReport(post({ ...longReport, evidence: withSteps(ok, dropped, clerk).steps }));
  const user = titleRequest(calls).messages[1]!.content as string;
  expect(user).toMatch(/Failed requests:\nPOST \/api\/concierge\/\S+ → no response$/);
  expect(user).not.toContain('clerk');
});

test.each(['ASP.NET page throws on save', 'Node.js worker fails on report.pdf upload'])(
  'titles: names that only look like hosts still pass (%s)', async (reply) => {
    const { app, calls } = setup(titled, { users: [], titleReply: reply });
    await app.handleReport(post(longReport));
    expect(createdTitle(calls)).toBe(`[P2] Concierge requests: ${reply}`);
  },
);

test.each(['Requests to sought-hermit-53.clerk.accounts.dev time out', 'Login fails on example.com for the page'])(
  'titles: a bare host name in the output is rejected (%s)', async (reply) => {
    const { app, calls } = setup(titled, { users: [], titleReply: reply });
    await app.handleReport(post(longReport));
    expect(createdTitle(calls)).toBe(`[P2] ${longReport.what_happened}`);
  },
);

test('the report keeps the page address up to 2000 characters, query and fragment included', async () => {
  const address = `https://app.example/concierge?patient=unassigned&q=${'x'.repeat(600)}#row-3`;
  const tooLong = `https://app.example/concierge?q=${'y'.repeat(2_100)}END`;
  const { app, calls } = setup({ ownership: registry }, { users: [] });
  await app.handleReport(post({ ...report, current_url: address }));
  const input = (calls.find((c) => c.operation === 'CreateIssue')?.body as { variables: { input: { description: string } } }).variables.input;
  expect(input.description).toContain('patient=unassigned');
  expect(input.description).toContain('#row-3');
  const long = setup({ ownership: registry }, { users: [] });
  await long.app.handleReport(post({ ...report, current_url: tooLong }));
  const longInput = (long.calls.find((c) => c.operation === 'CreateIssue')?.body as { variables: { input: { description: string } } }).variables.input;
  expect(longInput.description).not.toContain('END');
  const slackText = JSON.stringify(long.calls.find((c) => c.url.pathname === '/api/chat.postMessage')?.body ?? '');
  expect(slackText).not.toContain('END');
});

test('titles: a drop on a masked path is kept even if a later request on that masked path worked', async () => {
  const config = { ...titled, features: { ...titled.features, steps: true } };
  const drop = { type: 'request', offset_ms: -4000, method: 'GET', endpoint: '/api/items/123', status: 0, duration_ms: 40 };
  const other = { type: 'request', offset_ms: -3000, method: 'GET', endpoint: '/api/items/456', status: 200, duration_ms: 90 };
  const { app, calls } = setup(config, { users: [], titleReply: 'NONE' });
  await app.handleReport(post({ ...longReport, evidence: withSteps(drop, other).steps }));
  expect(titleRequest(calls).messages[1]!.content as string).toMatch(/Failed requests:\nGET \/api\/\S+ → no response$/);
});

test.each([
  ['a screenshot title with no copied error text (a blank image)', { source: 'screenshot', visible_error: '', title: 'Patient age is calculated wrong' }],
  ['source none', { source: 'none', visible_error: '', title: '' }],
  ['an unknown source', { source: 'guess', visible_error: '', title: 'Something broke on the page' }],
])('titles with a screenshot: %s keeps the reporter\'s first line', async (_name, answer) => {
  const config = { ...titled, features: { generatedTitles: { screenshots: true } } };
  const { app, calls } = setup(config, { users: [], titleReply: JSON.stringify(answer) });
  await app.handleReport(post({ ...longReport, what_happened: 'Check the report in the attached screenshot', screenshots: [screenshot] }));
  expect(createdTitle(calls)).toBe('[P2] Check the report in the attached screenshot');
  const body = openaiCalls(calls)[0]!.body as { response_format?: { type: string }; messages: Array<{ content: unknown }> };
  expect(body.response_format).toEqual({ type: 'json_object' });
  expect(body.messages[0]!.content as string).toMatch(/visible_error/);
});

test('titles with a screenshot: words-based answers need no copied text', async () => {
  const config = { ...titled, features: { generatedTitles: { screenshots: true } } };
  const reply = JSON.stringify({ source: 'words', visible_error: '', title: 'Requests list stops short of the screen' });
  const { app, calls } = setup(config, { users: [], titleReply: reply });
  await app.handleReport(post({ ...longReport, screenshots: [screenshot] }));
  expect(createdTitle(calls)).toBe('[P2] Concierge requests: Requests list stops short of the screen');
});

test('the Slack report keeps the whole address in the link and cuts only its label', async () => {
  const address = `https://app.example/concierge?q=${'z'.repeat(1500)}`;
  const { app, calls } = setup({ ownership: registry }, { users: [] });
  await app.handleReport(post({ ...report, current_url: address }));
  const blocks = (calls.find((c) => c.url.pathname === '/api/chat.postMessage')?.body as { blocks: Array<{ text?: { text: string } }> }).blocks;
  const meta = blocks.find((b) => b.text?.text.includes('*URL:*'))!.text!.text;
  expect(meta.length).toBeLessThan(3000);
  expect(meta).toContain(address);
  expect(meta).toContain('…>');
});

test.each([
  ['a words title that shares nothing with the words', { source: 'words', visible_error: '', title: 'Patient age is calculated wrong' }],
  ['screenshot text that the title does not use', { source: 'screenshot', visible_error: 'Network request failed', title: 'Patient age is calculated wrong' }],
  ['screenshot text too short to be a message', { source: 'screenshot', visible_error: 'Age 4', title: 'Age shows 4' }],
  ['a failures title with no failed requests', { source: 'failures', visible_error: '', title: 'Save request fails' }],
])('titles with a screenshot: an ungrounded answer (%s) keeps the reporter\'s first line', async (_name, answer) => {
  const config = { ...titled, features: { generatedTitles: { screenshots: true } } };
  const { app, calls } = setup(config, { users: [], titleReply: JSON.stringify(answer) });
  await app.handleReport(post({ ...longReport, what_happened: 'Check the report in the attached screenshot', screenshots: [screenshot] }));
  expect(createdTitle(calls)).toBe('[P2] Check the report in the attached screenshot');
});

test('the Slack report stays under 3000 characters with a long path', async () => {
  const address = `https://app.example/${'segment/'.repeat(240)}end`;
  const { app, calls } = setup({ ownership: registry }, { users: [] });
  await app.handleReport(post({ ...report, current_url: address }));
  const blocks = (calls.find((c) => c.url.pathname === '/api/chat.postMessage')?.body as { blocks: Array<{ text?: { text: string } }> }).blocks;
  for (const b of blocks) if (b.text) expect(b.text.text.length).toBeLessThan(3000);
});

test('titles with a screenshot: a second line cannot ground an invented first line', async () => {
  const { titleFromShotAnswer } = await import('../../src/server/titles.js');
  const raw = JSON.stringify({ source: 'words', visible_error: '', title: 'Patient age is calculated wrong\nPortal' });
  expect(titleFromShotAnswer(raw, { description: 'Portal opens slowly' })).toBeNull();
});

test('titles with a screenshot: a failures title must match the failed request itself', async () => {
  const { titleFromShotAnswer } = await import('../../src/server/titles.js');
  const failures = ['GET /api/status → 503'];
  const invented = JSON.stringify({ source: 'failures', visible_error: '', title: 'Payroll error deletes invoices' });
  expect(titleFromShotAnswer(invented, { description: 'x', failures })).toBeNull();
  const real = JSON.stringify({ source: 'failures', visible_error: '', title: 'Status check request fails with 503' });
  expect(titleFromShotAnswer(real, { description: 'x', failures })).toBe('Status check request fails with 503');
});

test('capture stats: valid ones show on the issue, anything else is ignored', async () => {
  const { captureStats } = await import('../../src/server/index.js');
  expect(captureStats({ ms: 8234.6, path: 'plain', attempts: 1 })).toEqual({ ms: 8235, path: 'plain', attempts: 1 });
  for (const bad of [
    null, 'x', { ms: -1, path: 'plain', attempts: 1 }, { ms: 5, path: 'other', attempts: 1 },
    { ms: 5, path: 'plain', attempts: 1.5 }, { ms: 1e9, path: 'plain', attempts: 1 },
    { ms: 5, path: 'shifted', attempts: 0 }, { ms: 5, path: 'plain-after-shifted', attempts: 1 },
    { ms: 5, path: 'plain', attempts: 9 },
  ]) {
    expect(captureStats(bad)).toBeNull();
  }
  const { app, calls } = setup({ ownership: registry }, { users: [] });
  await app.handleReport(post({ ...report, capture: { ms: 8234, path: 'plain-after-shifted', attempts: 2 } }));
  const input = (calls.find((c) => c.operation === 'CreateIssue')?.body as { variables: { input: { description: string } } }).variables.input;
  expect(input.description).toContain('**Screenshot capture:** 8.2 s, plain-after-shifted, 2 tries');
  const plain = setup({ ownership: registry }, { users: [] });
  await plain.app.handleReport(post({ ...report, capture: { ms: 'slow', path: 'plain', attempts: 1 } }));
  const none = (plain.calls.find((c) => c.operation === 'CreateIssue')?.body as { variables: { input: { description: string } } }).variables.input;
  expect(none.description).not.toContain('Screenshot capture');
  const failed = setup({ ownership: registry }, { users: [] });
  await failed.app.handleReport(post({ ...report, capture: { ms: 9100, path: 'plain', attempts: 3, failed: true } }));
  const lost = (failed.calls.find((c) => c.operation === 'CreateIssue')?.body as { variables: { input: { description: string } } }).variables.input;
  expect(lost.description).toContain('**Screenshot capture:** failed after 9.1 s, plain, 3 tries');
  expect(captureStats({ ms: 5, path: 'plain', attempts: 1, failed: 'yes' })).toBeNull();
});
