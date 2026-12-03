import { expect, test } from 'vitest';
import { normalizeEndpoint } from '../../src/client/evidence.js';
import {
  hashMessage, normalizeFrameFile, normalizePath, normalizeRoute, parseFrames, pathWordSet,
} from '../../src/shared/normalize.js';

const origin = 'https://app.example';
const uuid = '3f2504e0-4f89-11d3-9a0c-0305e82c3301';

test.each([
  ['GET', '/api/items', 'GET /api/items'],
  ['get', '/api/items', 'GET /api/items'],
  ['GET', '/api/items?page=2&q=term', 'GET /api/items'],
  ['GET', '/api/items#section', 'GET /api/items'],
  ['GET', '/api/items/123', 'GET /api/items/:id'],
  ['GET', '/api/items/123/notes/456', 'GET /api/items/:id/notes/:id'],
  ['DELETE', `/api/items/${uuid}`, 'DELETE /api/items/:id'],
  ['GET', `/api/items/${uuid.toUpperCase()}`, 'GET /api/items/:id'],
  ['GET', '/api/items/deadbeefdeadbeef', 'GET /api/items/:id'],
  ['GET', '/api/items/deadbeef', 'GET /api/items/deadbeef'],
  ['GET', '/api/items/QWJjZGVmZ2hpamtsbW5vcHFyc3R1dg', 'GET /api/items/:id'],
  ['GET', '/api/items/short-name', 'GET /api/items/short-name'],
  ['GET', '/api/users/someone@example.com/profile', 'GET /api/users/:id/profile'],
  ['GET', '/api/search/some%20name', 'GET /api/search/:id'],
  ['POST', 'https://app.example/api/items/9?x=1', 'POST /api/items/:id'],
  ['GET', '//app.example/api/items', 'GET /api/items'],
  ['GET', 'items/7', 'GET /items/:id'],
  ['GET', '/', 'GET /'],
  ['GET', 'https://cdn.example.org/a/b?c=1', 'GET cdn.example.org'],
  ['POST', 'https://api.other.example:8443/v1/items/12', 'POST api.other.example:8443'],
  ['GET', 'http://app.example/api/items', 'GET app.example'],
])('normalizes %s %s to %s', (method, url, expected) => {
  const result = normalizeEndpoint(method, url, origin);
  expect(result && `${result.method} ${result.endpoint}`).toBe(expected);
});

test('skips non-http requests and unparseable input', () => {
  expect(normalizeEndpoint('GET', 'data:text/plain,hello', origin)).toBeNull();
  expect(normalizeEndpoint('GET', 'blob:https://app.example/abc', origin)).toBeNull();
  expect(normalizeEndpoint('GET', 'http://', origin)).toBeNull();
});

test('normalizes page routes without query, fragment or ids', () => {
  expect(normalizeRoute('/concierge/requests/12345?tab=1#x')).toBe('/concierge/requests/:id');
  expect(normalizeRoute('https://app.example/concierge')).toBe('/concierge');
  expect(normalizePath('/a/:id/b')).toBe('/a/:id/b');
});

test.each([
  ['https://app.example/_next/static/chunks/app/page.js?v=3', '_next/static/chunks/app/page.js'],
  ['webpack-internal:///./src/features/concierge/List.tsx', 'src/features/concierge/List.tsx'],
  ['webpack://my-app/./src/features/concierge/List.tsx', 'src/features/concierge/List.tsx'],
  ['/src/main.tsx', 'src/main.tsx'],
])('normalizes frame file %s', (raw, expected) => {
  expect(normalizeFrameFile(raw)).toBe(expected);
});

test('parses V8 and Safari style stacks into at most five frames with no messages', () => {
  const stack = [
    'Error: patient lookup failed',
    '    at render (https://app.example/src/features/concierge/List.tsx:42:11)',
    '    at https://app.example/src/a.ts:1:2',
    '    at x (https://app.example/node_modules/react/index.js:9:9)',
    '    at y (<anonymous>)',
    'wrapper@https://app.example:3000/src/b.ts:7:3',
    '    at c (https://app.example/src/c.ts:1:1)',
    '    at d (https://app.example/src/d.ts:1:1)',
    '    at e (https://app.example/src/e.ts:1:1)',
  ].join('\n');
  const frames = parseFrames(stack);
  expect(frames).toEqual([
    { file: 'src/features/concierge/List.tsx', line: 42 },
    { file: 'src/a.ts', line: 1 },
    { file: 'src/b.ts', line: 7 },
    { file: 'src/c.ts', line: 1 },
    { file: 'src/d.ts', line: 1 },
  ]);
  expect(JSON.stringify(frames)).not.toContain('patient');
});

test('message hashes ignore digits and never contain the message', () => {
  expect(hashMessage('Failed at row 12')).toBe(hashMessage('Failed at row 987'));
  expect(hashMessage('one')).not.toBe(hashMessage('two'));
  expect(hashMessage('secret text')).toMatch(/^[a-f0-9]{16}$/);
});

test.each([
  ['/api/patients/V1StGXR8_Z5jdHi6B-myT/notes', '/api/patients/:id/notes'],
  ['/p/MRN00123456', '/p/:id'],
  ['/orders/order-98765', '/orders/:id'],
  ['/files/123.pdf', '/files/:id'],
  ['/x/AB12CD34', '/x/:id'],
  ['/api/v2/items', '/api/v2/items'],
  ['/some_snake_case/Item_7', '/:id/:id'],
  ['/downloads/report.final', '/downloads/:id'],
])('masks id-shaped segments without a registry: %s', (path, expected) => {
  expect(normalizePath(path)).toBe(expected);
});

test('with a registry, a path word that is not on the allowlist is masked, so slugs and names never survive', () => {
  const words = pathWordSet(['api', 'patients', 'notes', 'concierge', 'requests']);
  expect(normalizePath('/api/patients/john-smith/notes', words)).toBe('/api/patients/:id/notes');
  expect(normalizePath('/concierge/Requests', words)).toBe('/concierge/Requests');
  expect(normalizePath('/billing/jane-doe', words)).toBe('/:id/:id');
  expect(normalizeEndpoint('GET', '/api/patients/john-smith/notes?x=1', 'https://app.example', words))
    .toEqual({ method: 'GET', endpoint: '/api/patients/:id/notes' });
  expect(normalizeRoute('/concierge/ada-lovelace', 'https://app.example', words)).toBe('/concierge/:id');
});

test('stack frame file paths keep dots and underscores', () => {
  expect(normalizeFrameFile('https://app.example/src/features/concierge/List_view.tsx')).toBe('src/features/concierge/List_view.tsx');
});
