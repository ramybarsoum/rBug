import { expect, test } from 'vitest';
import { endpointMatch, globMatch, sourceMatch, specificity } from '../../src/server/glob.js';

test.each([
  ['/concierge/**', '/concierge', true],
  ['/concierge/**', '/concierge/requests/:id', true],
  ['/concierge/*', '/concierge/requests/:id', false],
  ['/concierge/*', '/concierge/requests', true],
  ['/concierge', '/concierge/x', false],
  ['/a/**/c', '/a/b/b2/c', true],
  ['/a.b', '/aXb', false],
] as const)('globMatch(%s, %s) is %s', (glob, value, expected) => {
  expect(globMatch(glob, value)).toBe(expected);
});

test('endpoint patterns match method and path, and a missing method matches any', () => {
  expect(endpointMatch('GET /api/concierge/requests*', 'GET /api/concierge/requests')).toBe(true);
  expect(endpointMatch('GET /api/concierge/requests*', 'POST /api/concierge/requests')).toBe(false);
  expect(endpointMatch('/api/concierge/**', 'DELETE /api/concierge/requests/:id')).toBe(true);
  expect(endpointMatch('GET /api/x', 'GET example.com')).toBe(false);
});

test('source patterns match at any directory depth and ignore leading ./ and /', () => {
  expect(sourceMatch('src/features/concierge/**', '/src/features/concierge/List.tsx')).toBe(true);
  expect(sourceMatch('src/features/concierge/**', 'app/src/features/concierge/List.tsx')).toBe(true);
  expect(sourceMatch('./src/features/crm/**', 'src/features/concierge/List.tsx')).toBe(false);
});

test('specificity counts literal characters', () => {
  expect(specificity('/concierge/**')).toBeGreaterThan(specificity('/**'));
});
