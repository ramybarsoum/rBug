import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { checkOwnership, runOwnershipCli } from '../../src/cli/ownership.js';

const yaml = [
  'version: 1',
  'roles:',
  '  web: { primary: owner-a@example.com }',
  'triage: { role: web }',
  'components:',
  '  - id: concierge',
  '    name: Concierge',
  '    match: { routes: ["/concierge/**"] }',
  '    owners: { frontend: web }',
  '  - id: api-only',
  '    name: API only',
  '    match: { endpoints: ["GET /api/x"] }',
  '    owners: { backend: web }',
].join('\n');

test('passes a valid registry and warns about components without a route matcher', () => {
  const result = checkOwnership(yaml);
  expect(result.ok).toBe(true);
  expect(result.lines).toEqual([
    'ok: 2 components, 1 roles',
    'warning: component "api-only" has no route matcher',
  ]);
});

test('fails on registry errors', () => {
  const result = checkOwnership(yaml.replace('triage: { role: web }', 'triage: { role: nope }'));
  expect(result.ok).toBe(false);
  expect(result.lines[0]).toContain('unknown role "nope"');
});

test('reports routes that no component claims', () => {
  const result = checkOwnership(yaml, '/concierge\n/concierge/requests\n# comment\n\n/settings\n');
  expect(result.ok).toBe(false);
  expect(result.lines).toContain('error: route /settings is not claimed by any component');
  expect(result.lines.filter((l) => l.startsWith('error')).length).toBe(1);
});

test('the command exits non-zero on errors and zero otherwise', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rbug-own-'));
  const file = join(dir, 'ownership.yaml');
  const routes = join(dir, 'routes.txt');
  writeFileSync(file, yaml);
  writeFileSync(routes, '/concierge\n');
  const out: string[] = [];
  expect(runOwnershipCli(['check', file], (l) => out.push(l))).toBe(0);
  expect(runOwnershipCli(['check', file, '--routes', routes], (l) => out.push(l))).toBe(0);
  writeFileSync(routes, '/missing\n');
  expect(runOwnershipCli(['check', file, '--routes', routes], (l) => out.push(l))).toBe(1);
  expect(runOwnershipCli(['check', join(dir, 'nope.yaml')], (l) => out.push(l))).toBe(1);
  expect(runOwnershipCli(['bogus'], (l) => out.push(l))).toBe(1);
});

test('warns about every partial wildcard and recommends exact words', () => {
  const text = yaml.replace('"/concierge/**"', '"/concierge/**", "/orders/b1*", "/oauth2/**", "/export.csv", "/consent*"')
    .replace('endpoints: ["GET /api/x"]', 'endpoints: ["GET /api/order*", "GET /api/*-detail"]');
  const result = checkOwnership(text);
  expect(result.ok).toBe(true);
  const partial = result.lines.filter((l) => l.includes('partial wildcard'));
  expect(partial).toHaveLength(4);
  expect(partial.join('\n')).toContain('route /orders/b1*');
  expect(partial.join('\n')).toContain('route /consent*');
  expect(partial.join('\n')).toContain('endpoint GET /api/order*');
  expect(partial.join('\n')).toContain('endpoint GET /api/*-detail');
  expect(partial[0]).toContain('Use exact words');
  expect(result.lines.filter((l) => l.includes('/oauth2') || l.includes('export.csv'))).toEqual([]);
});
