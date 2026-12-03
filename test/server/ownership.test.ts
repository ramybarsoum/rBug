import { expect, test } from 'vitest';
import {
  createUserDirectory, loadOwnership, OwnershipError, resolveRole,
  type LinearUser, type OwnershipRegistry,
} from '../../src/server/ownership.js';
import { registry } from './registry-fixture.js';

function problems(input: unknown): string[] {
  try {
    loadOwnership(input as OwnershipRegistry);
  } catch (err) {
    expect(err).toBeInstanceOf(OwnershipError);
    return (err as OwnershipError).issues;
  }
  return [];
}

const clone = () => structuredClone(registry);

test('accepts a valid registry as an object and as YAML or JSON text', () => {
  expect(loadOwnership(registry)).toEqual(registry);
  const yaml = [
    'version: 1',
    'roles:',
    '  web-frontend: { primary: owner-a@example.com }',
    '  triage: { primary: user-t }',
    'triage: { role: triage }',
    'components:',
    '  - id: c1',
    '    name: One',
    '    match: { routes: ["/one/**"] }',
    '    owners: { frontend: web-frontend }',
  ].join('\n');
  expect(loadOwnership(yaml).components[0]?.id).toBe('c1');
  expect(loadOwnership(JSON.stringify(registry)).triage.role).toBe('triage');
});

test('rejects an unknown role reference', () => {
  const r = clone();
  r.components[0]!.owners.backend = 'ghost';
  expect(problems(r)).toEqual([expect.stringContaining('unknown role "ghost"')]);
});

test('rejects a triage role that is not defined', () => {
  const r = clone();
  r.triage.role = 'ghost';
  expect(problems(r)).toEqual([expect.stringContaining('triage.role references unknown role')]);
});

test('rejects a missing triage role', () => {
  const r = clone() as Partial<OwnershipRegistry>;
  delete r.triage;
  expect(problems(r)).toEqual([expect.stringContaining('triage.role is required')]);
});

test('rejects duplicate component ids', () => {
  const r = clone();
  r.components.push({ ...r.components[0]!, name: 'Copy' });
  expect(problems(r)).toEqual([expect.stringContaining('duplicate component id')]);
});

test('rejects a component with no owners', () => {
  const r = clone();
  r.components[0]!.owners = {};
  expect(problems(r)).toEqual([expect.stringContaining('has no owners')]);
});

test('rejects unknown fields and layers, and bad versions', () => {
  const r = clone() as unknown as Record<string, unknown>;
  r.extra = true;
  r.version = 2;
  const list = problems(r);
  expect(list).toEqual(expect.arrayContaining([
    expect.stringContaining('unknown field "extra"'),
    expect.stringContaining('version must be 1'),
  ]));
  const bad = clone();
  (bad.components[0]!.owners as Record<string, string>).design = 'web-frontend';
  expect(problems(bad)).toEqual([expect.stringContaining('unknown layer "design"')]);
});

test('rejects text that is not YAML or JSON', () => {
  expect(problems('a: [unclosed')).toEqual([expect.stringContaining('could not parse')]);
});

const users: LinearUser[] = [
  { id: 'user-a', email: 'owner-a@example.com', active: true },
  { id: 'user-b', email: 'owner-b@example.com', active: true },
  { id: 'user-c', email: null, active: true },
  { id: 'user-t', email: null, active: true },
];

test('resolves the primary, matching by email or id', () => {
  expect(resolveRole(registry, 'web-frontend', users)).toEqual({ role: 'web-frontend', via: 'primary', assigneeId: 'user-a' });
  expect(resolveRole(registry, 'platform-backend', users).assigneeId).toBe('user-c');
});

test('falls back to the backup when the primary is deactivated', () => {
  const off = users.map((u) => (u.id === 'user-a' ? { ...u, active: false } : u));
  expect(resolveRole(registry, 'web-frontend', off)).toEqual({ role: 'web-frontend', via: 'backup', assigneeId: 'user-b' });
});

test('falls back to the triage role when primary and backup are unavailable', () => {
  const off = users.map((u) => (u.id === 'user-a' || u.id === 'user-b' ? { ...u, active: false } : u));
  expect(resolveRole(registry, 'web-frontend', off)).toEqual({ role: 'triage', via: 'triage', assigneeId: 'user-t' });
});

test('reports unresolved when even triage is unavailable', () => {
  expect(resolveRole(registry, 'web-frontend', [])).toEqual({ role: 'triage', via: 'unresolved', assigneeId: null });
});

test('trusts plain ids but cannot resolve emails when Linear is unreachable', () => {
  expect(resolveRole(registry, 'platform-backend', null).assigneeId).toBe('user-c');
  expect(resolveRole(registry, 'web-frontend', null)).toMatchObject({ via: 'triage', assigneeId: 'user-t' });
});

test('the user directory runs one query per ten minutes and survives an outage', async () => {
  let clock = 0;
  let calls = 0;
  let fail = false;
  const fetcher: typeof fetch = async () => {
    calls++;
    if (fail) return Response.json({}, { status: 503 });
    return Response.json({
      data: { users: { nodes: [{ id: 'user-a', email: 'owner-a@example.com', active: true }], pageInfo: { hasNextPage: false, endCursor: null } } },
    });
  };
  const directory = createUserDirectory({ apiKey: 'lin-api-example', fetch: fetcher }, { now: () => clock });
  expect(await directory.users()).toHaveLength(1);
  clock = 9 * 60_000;
  await directory.users();
  expect(calls).toBe(1);
  clock = 11 * 60_000;
  fail = true;
  expect(await directory.users()).toHaveLength(1);
  expect(calls).toBe(2);
});

test('the user directory returns null when Linear is down and nothing is cached', async () => {
  const directory = createUserDirectory({ apiKey: 'k', fetch: async () => Response.json({}, { status: 503 }) });
  expect(await directory.users()).toBeNull();
});

test('routeWords lists the literal words in route and endpoint globs', async () => {
  const { routeWords } = await import('../../src/server/ownership.js');
  expect(routeWords(registry)).toEqual(['api', 'concierge', 'requests', 'requestss']);
});
