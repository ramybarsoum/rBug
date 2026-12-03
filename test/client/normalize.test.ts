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
  ['https://app.example/_next/static/chunks/app/page.js?v=3', 'app/page.js'],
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

// ---- Next.js App Router paths ----

test.each([
  ['route group, source file', 'webpack-internal:///(app-pages-browser)/./app/(protected)/concierge/page.tsx', 'app/(protected)/concierge/page.tsx'],
  ['route group, server layer', 'webpack-internal:///(rsc)/./app/(marketing)/pricing/page.tsx', 'app/(marketing)/pricing/page.tsx'],
  ['route group, chunk URL', 'https://app.example/_next/static/chunks/app/(protected)/concierge/page-abc123.js', 'app/(protected)/concierge/page.js'],
  ['chunk URL with a long hash and a query', '/_next/static/chunks/app/(marketing)/pricing/page-0123456789abcdef.js?v=2', 'app/(marketing)/pricing/page.js'],
  ['chunk URL with a dotted hash', '/_next/static/chunks/app/(a)/b/chunk.9f8e7d6c5b.js', 'app/(a)/b/chunk.js'],
  ['dynamic segment', 'app/(protected)/concierge/[id]/page.tsx', 'app/(protected)/concierge/[id]/page.tsx'],
  ['catch-all segments', 'app/docs/[...slug]/page.tsx', 'app/docs/[...slug]/page.tsx'],
  ['optional catch-all', '/_next/static/chunks/app/docs/[[...slug]]/page-abc123.js', 'app/docs/[[...slug]]/page.js'],
  ['parallel route slot', 'app/@modal/(.)photo/[id]/page.tsx', 'app/@modal/(.)photo/[id]/page.tsx'],
  ['server build output', '.next/server/app/(protected)/concierge/page.js', 'app/(protected)/concierge/page.js'],
  ['a name that only looks hashed is kept', '/_next/static/chunks/app/list-view.js', 'app/list-view.js'],
])('normalizes a frame file: %s', (_name, raw, expected) => {
  expect(normalizeFrameFile(raw)).toBe(expected);
});

test('frame normalization is idempotent, so the server accepts what the client sends', () => {
  const once = normalizeFrameFile('https://app.example/_next/static/chunks/app/(protected)/concierge/[id]/page-abc123.js?x=1')!;
  expect(normalizeFrameFile(once)).toBe(once);
});

test('real values never reach a frame path: queries are dropped and token-like folders are masked', () => {
  const file = normalizeFrameFile('https://app.example/_next/static/chunks/app/(protected)/patients/V1StGXR8_Z5jdHi6B-myTabcdefgh/page-abc123.js?patient=12345');
  expect(file).toBe('app/(protected)/patients/:id/page.js');
  expect(file).not.toContain('12345');
});

test('parses stacks whose paths contain parentheses, brackets and slots', () => {
  const stack = [
    'Error: x',
    '    at Page (https://app.example.test/_next/static/chunks/app/(protected)/concierge/page-abc123.js:10:5)',
    '    at https://app.example.test/_next/static/chunks/app/(marketing)/pricing/[plan]/page-0123456789abcdef.js:3:4',
    'Slot@https://app.example.test/_next/static/chunks/app/@modal/(.)photo/page-abc123.js:7:8',
    '    at async Layout (webpack-internal:///(rsc)/./app/(protected)/layout.tsx:20:9)',
    '    at Promise.all (index 0)',
  ].join('\n');
  expect(parseFrames(stack)).toEqual([
    { file: 'app/(protected)/concierge/page.js', line: 10 },
    { file: 'app/(marketing)/pricing/[plan]/page.js', line: 3 },
    { file: 'app/@modal/(.)photo/page.js', line: 7 },
    { file: 'app/(protected)/layout.tsx', line: 20 },
  ]);
});

test('a trailing wildcard keeps only its word and the word plus s, never other text it could match', async () => {
  const { routeWords } = await import('../../src/server/ownership.js');
  const { registry } = await import('../server/registry-fixture.js');
  const r = structuredClone(registry);
  r.components[0]!.match = { routes: ['/consent*', '/order*/**'], endpoints: ['GET /api/*-detail'] };
  expect(routeWords(r)).toEqual(['api', 'consent', 'consents', 'order', 'orders']);
  const allow = pathWordSet(routeWords(r));
  expect(normalizePath('/consent', allow)).toBe('/consent');
  expect(normalizePath('/consents', allow)).toBe('/consents');
  expect(normalizePath('/consentAbcDefToken', allow)).toBe('/:id');
  expect(normalizePath('/orders', allow)).toBe('/orders');
  expect(normalizePath('/orders-john-smith', allow)).toBe('/:id');
  expect(normalizePath('/order-history', allow)).toBe('/:id');
  expect(normalizePath('/api/order-detail', allow)).toBe('/api/:id');
});
