import { expect, test } from 'vitest';
import type { Evidence, EvidenceEvent } from '../../src/server/evidence.js';
import { baseUrl, post, setup, slackApi } from './fixtures.js';
import { registry } from './registry-fixture.js';

const users = [
  { id: 'user-a', email: 'owner-a@example.com', active: true },
  { id: 'user-b', email: 'owner-b@example.com', active: true },
  { id: 'user-c', email: null, active: true },
  { id: 'user-t', email: null, active: true },
];

const req = (offset_ms: number, status = 200): EvidenceEvent => ({
  type: 'request', offset_ms, method: 'GET', endpoint: '/api/concierge/requests', status, duration_ms: 618,
});
const evidence = (...events: EvidenceEvent[]): Evidence => ({ version: 1, window_ms: 60_000, events });
const visual = evidence({ type: 'navigation', offset_ms: -5000, route: '/concierge' }, req(-4000), req(-3000));

const report = {
  tier: 'P2',
  what_happened: "It's UI bug - the list is cut off",
  current_url: 'https://app.example/concierge',
};
const features = { steps: true };

const created = (calls: ReturnType<typeof setup>['calls']) =>
  calls.find((c) => c.operation === 'CreateIssue')?.body as { variables: { input: Record<string, unknown> } };
const slackPost = (calls: ReturnType<typeof setup>['calls']) =>
  JSON.stringify(calls.find((c) => c.url.href === slackApi + '/chat.postMessage')?.body);

test('success test: a visual report on /concierge with healthy requests goes to the frontend owner', async () => {
  const { app, calls } = setup({ ownership: registry, features }, { users });
  const response = await app.handleReport(post({ ...report, evidence: visual }));
  expect(response.status).toBe(201);

  const input = created(calls).variables.input;
  expect(input.assigneeId).toBe('user-a');
  const description = input.description as string;
  expect(description).toContain('## Routing');
  expect(description).toContain('**Component:** `concierge-requests` (Concierge requests)');
  expect(description).toContain('**Layer:** frontend');
  expect(description).toContain('**Assignee:** owner-a@example.com (role: web-frontend)');
  expect(description).toContain('**Reason:** frontend: all requests succeeded, visual report on /concierge');
  expect(description).toContain('**Signals:** component:route, layer:all-ok, role:layer-owner');
  expect(description).toContain('## Steps\n\n1. Opened /concierge\n2. GET /api/concierge/requests → 200 (618 ms)');
  expect(slackPost(calls)).toContain('frontend: all requests succeeded, visual report on /concierge');
  expect(slackPost(calls)).toContain('*Routing:*');
  expect(calls.map((c) => c.url.origin).filter((o) => o.includes('openai'))).toEqual([]);
});

test('a 500 on a matched endpoint goes to the backend owner', async () => {
  const { app, calls } = setup({ ownership: registry, features }, { users });
  await app.handleReport(post({ ...report, evidence: evidence(
    { type: 'navigation', offset_ms: -5000, route: '/concierge' }, req(-1000, 500),
  ) }));
  expect(created(calls).variables.input.assigneeId).toBe('user-c');
  expect(created(calls).variables.input.description).toContain('**Layer:** backend');
});

test('a JS error in component source goes to the frontend owner', async () => {
  const { app, calls } = setup({ ownership: registry, features }, { users });
  await app.handleReport(post({
    ...report,
    current_url: 'https://app.example/elsewhere',
    evidence: evidence({ type: 'error', offset_ms: -1000, message_hash: 'abcdef0123456789', frames: [{ file: 'src/features/concierge/List.tsx', line: 9 }] }),
  }));
  expect(created(calls).variables.input.assigneeId).toBe('user-a');
  expect(created(calls).variables.input.description).toContain('JS error in src/features/concierge/List.tsx:9');
});

test('a deactivated primary falls back to the backup', async () => {
  const off = users.map((u) => (u.id === 'user-a' ? { ...u, active: false } : u));
  const { app, calls } = setup({ ownership: registry, features }, { users: off });
  await app.handleReport(post({ ...report, evidence: visual }));
  expect(created(calls).variables.input.assigneeId).toBe('user-b');
  expect(created(calls).variables.input.description).toContain('primary unavailable, backup assigned');
});

test('an unknown route goes to the triage rotation, never to a hardcoded person', async () => {
  const { app, calls } = setup({ ownership: registry, features }, { users });
  await app.handleReport(post({ ...report, current_url: 'https://app.example/nowhere?x=1', evidence: evidence({ type: 'navigation', offset_ms: -1, route: '/nowhere' }) }));
  const input = created(calls).variables.input;
  expect(input.assigneeId).toBe('user-t');
  expect(input.description).toContain('**Reason:** No component matched route /nowhere; needs triage');
  expect(input.description).toContain('**Component:** none');
});

test('when Linear users cannot be read, a plain id owner still works and an email owner goes to triage', async () => {
  const { app, calls } = setup({ ownership: registry, features }, { usersFail: true });
  await app.handleReport(post({ ...report, evidence: visual }));
  expect(created(calls).variables.input.assigneeId).toBe('user-t');
});

test('with the steps module off, the route still finds the component but no layer is guessed', async () => {
  const { app, calls } = setup({ ownership: registry }, { users });
  await app.handleReport(post(report));
  const input = created(calls).variables.input;
  expect(input.description).toContain('**Component:** `concierge-requests`');
  expect(input.description).toContain('**Layer:** unknown');
  expect(input.description).not.toContain('## Steps');
  expect(input.assigneeId).toBe('user-t');
});

test('a component can send its issues to its own Linear project', async () => {
  const withProject = structuredClone(registry);
  withProject.components[0]!.linearProjectId = 'project-concierge';
  const { app, calls } = setup({ ownership: withProject, features }, { users });
  await app.handleReport(post({ ...report, evidence: visual }));
  expect(created(calls).variables.input.projectId).toBe('project-concierge');
});

test('without a registry nobody is assigned by rBug', async () => {
  const { app, calls } = setup({}, { users });
  await app.handleReport(post(report));
  expect(created(calls).variables.input.assigneeId).toBeUndefined();
  expect(calls.some((c) => c.operation === 'Users')).toBe(false);
});

test('areas and assigneeByArea are ignored with one deprecation warning', async () => {
  const warnings: string[] = [];
  const { app, calls } = setup({
    areas: ['CRM'],
    ownership: registry,
    linear: { apiKey: 'lin-api-example', teamId: 'team-example', assigneeByArea: { CRM: 'user-legacy' } },
    logger: { warn: (event) => warnings.push(event), error() {} },
  }, { users });
  await app.handleReport(post({ ...report, area: 'CRM' }));
  await app.handleReport(post({ ...report, area: 'CRM' }));
  expect(warnings.filter((w) => w === 'deprecated_areas')).toHaveLength(1);
  expect(created(calls).variables.input.assigneeId).not.toBe('user-legacy');
  expect(JSON.stringify(created(calls))).not.toContain('CRM');
});

test('Slack shows at most 8 step lines and points to Linear for the rest', async () => {
  const many = evidence(
    { type: 'navigation', offset_ms: -9000, route: '/concierge' },
    ...Array.from({ length: 14 }, (_, i) => req(-8000 + i * 10)),
  );
  const { app, calls } = setup({ ownership: registry, features }, { users });
  await app.handleReport(post({ ...report, evidence: many }));
  const slack = slackPost(calls);
  expect(slack).toContain('full steps in Linear');
  expect((slack.match(/GET \/api\/concierge\/requests/g) ?? []).length).toBe(7);
  expect((created(calls).variables.input.description as string).match(/GET \/api\/concierge\/requests/g)).toHaveLength(14);
});

test('rejects steps when the module is off and sends nothing to providers', async () => {
  const { app, calls } = setup();
  const response = await app.handleReport(post({ ...report, evidence: visual }));
  expect(response.status).toBe(422);
  expect(await response.json()).toEqual({ error: 'steps is not enabled' });
  expect(calls).toEqual([]);
});

test.each([
  ['an unknown field', { ...visual, extra: 1 }],
  ['a query string in a route', evidence({ type: 'navigation', offset_ms: -1, route: '/a?b=1' })],
  ['too many events', evidence(...Array.from({ length: 201 }, () => req(-1)))],
])('rejects evidence with %s', async (_name, bad) => {
  const { app, calls } = setup({ features });
  const response = await app.handleReport(post({ ...report, evidence: bad }));
  expect(response.status).toBe(422);
  expect(calls).toEqual([]);
});

test('identifiers in evidence paths never reach Linear or Slack', async () => {
  const { app, calls } = setup({ features });
  await app.handleReport(post({ ...report, evidence: evidence(
    { type: 'navigation', offset_ms: -5, route: '/patients/55501/chart' },
    { type: 'request', offset_ms: -4, method: 'GET', endpoint: '/api/patients/55501', status: 200, duration_ms: 3 },
  ) }));
  expect(JSON.stringify(calls)).not.toContain('55501');
});

test('the steps limits are configurable', async () => {
  const { app } = setup({ features: { steps: { windowMs: 10_000, maxEvents: 2 } } });
  const long = evidence(req(-1), req(-2), req(-3));
  expect((await app.handleReport(post({ ...report, evidence: long }))).status).toBe(422);
  const config = await (await app.fetch(new Request(baseUrl + '/config'))).json();
  expect(config.features.steps).toEqual({ windowMs: 10_000, maxEvents: 2 });
});

test('the routing section names the person by Linear display name, with the role', async () => {
  const named = users.map((u) => (u.id === 'user-a' ? { ...u, name: 'Example Dev' } : u));
  const { app, calls } = setup({ ownership: registry, features }, { users: named });
  await app.handleReport(post({ ...report, evidence: visual }));
  expect(created(calls).variables.input.description).toContain('**Assignee:** Example Dev (role: web-frontend)');
});

test('a failed request is a separate summary above chronological steps in Linear and Slack', async () => {
  const { app, calls } = setup({ ownership: registry, features }, { users });
  await app.handleReport(post({ ...report, evidence: evidence(
    { type: 'navigation', offset_ms: -5000, route: '/concierge' }, req(-4000, 500), req(-3000, 500),
  ) }));
  const description = created(calls).variables.input.description as string;
  expect(description).toContain('## Steps\n\n**Failed: GET /api/concierge/requests → 500 (x2)**\n\n1. Opened /concierge\n2. GET /api/concierge/requests → 500 FAILED (618 ms)');
  expect(slackPost(calls)).toContain('Failed: GET /api/concierge/requests → 500 (x2)');
});
