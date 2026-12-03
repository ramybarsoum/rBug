import { createHmac } from 'node:crypto';
import { expect, test } from 'vitest';
import { createBugApp } from '../../src/server/index.js';
import { registry } from './registry-fixture.js';
import {
  baseUrl, channelId, issue, linear, post, rbugDescription, reporter, reporterRefFor,
  screenshot, setup, slackApi, threadTs, webhookSecret,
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
  expect(response.status).toBe(409);
  expect(calls.map((c) => c.operation)).toEqual(['Issue']);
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
const threadMessage = (calls: ReturnType<typeof setup>['calls']) =>
  JSON.stringify((calls.find((c) => c.url.href === slackApi + '/chat.postMessage')?.body as { blocks: unknown[] }).blocks);

test('linearSync: closed, reopened and plain status messages', async () => {
  const closed = setup({}, { description: rbugDescription(), state: { name: 'Canceled', type: 'canceled' } });
  await closed.app.handleLinearWebhook(webhook({ updatedFrom: { stateId: 's' } }));
  expect(threadMessage(closed.calls)).toContain('Closed:');

  const reopened = setup({}, { description: rbugDescription(), state: { name: 'Todo', type: 'unstarted' } });
  await reopened.app.handleLinearWebhook(webhook({ updatedFrom: { stateId: 's', completedAt: '2026-01-01T00:00:00Z' } }));
  expect(threadMessage(reopened.calls)).toContain('Reopened:');

  const plain = setup({}, { description: rbugDescription(), state: { name: 'Todo', type: 'unstarted' } });
  await plain.app.handleLinearWebhook(webhook({ updatedFrom: { stateId: 's', completedAt: null } }));
  expect(threadMessage(plain.calls)).toContain('Status update:');
});

test('linearSync: an assignee change is posted with a Slack mention', async () => {
  const { app, calls } = setup({}, { description: rbugDescription() });
  const response = await app.handleLinearWebhook(webhook({ updatedFrom: { assigneeId: 'old-user' } }));
  expect(response.status).toBe(200);
  expect(calls.map((c) => c.operation ?? c.url.pathname)).toEqual(['Issue', '/api/users.lookupByEmail', '/api/chat.postMessage']);
  expect(threadMessage(calls)).toContain('Assignee changed:');
  expect(threadMessage(calls)).toContain('assigned to <@U123ABC>');
});

test('linearSync: unassigning is posted, and a person without a Slack account is named', async () => {
  const gone = setup({}, { description: rbugDescription(), assignee: null });
  await gone.app.handleLinearWebhook(webhook({ updatedFrom: { assigneeId: 'old-user' } }));
  expect(threadMessage(gone.calls)).toContain('is now unassigned');

  const named = setup({}, { description: rbugDescription(), assignee: { email: 'nobody@example.com', name: 'Example Dev' } });
  await named.app.handleLinearWebhook(webhook({ updatedFrom: { assigneeId: 'old-user' } }));
  expect(threadMessage(named.calls)).toContain('assigned to *Example Dev*');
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

test('read gate: reports you filed show full text, matched by email or by signed reference', async () => {
  const mine = gated('concierge list cut off narrow', '**Reporter:** Example Reporter (reporter@example.com)', 'other-component');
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
  expect(seen[0]).toEqual([reporter.id, { issueId: '1', componentId: 'other-component', reporterEmail: 'other@example.com' }]);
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

  const other = setup({ ownership: registry, features: { duplicates: true } }, { description: gated('x text here', OTHER, 'other-component') });
  expect((await join(other.app)).status).toBe(403);
  expect(other.calls.map((c) => c.operation)).toEqual(['Issue']);
});

test('read gate: joining is allowed for listed candidates (same component, canRead true, or your own)', async () => {
  for (const [config, description] of [
    [{ ownership: registry, features: { duplicates: true } }, gated('x text here')],
    [{ ownership: registry, features: { duplicates: { canRead: () => true } } }, gated('x text here', OTHER, 'other-component')],
    [{ features: { duplicates: true } }, gated('x text here', '**Reporter:** Example Reporter (reporter@example.com)', 'other-component')],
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
