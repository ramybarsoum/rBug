import { expect, test } from 'vitest';
import { crashEvidence, evidenceFromError, hashMessage, parseFrames } from '../../src/client/index.js';
import { parseEvidence } from '../../src/server/evidence.js';

function crash(message = 'Synthetic crash 7'): Error {
  const error = new Error(message);
  error.stack = [
    `Error: ${message}`,
    '    at Page (https://app.example.test/_next/static/chunks/app/(protected)/concierge/page-abc123.js:10:5)',
    '    at x (https://app.example.test/node_modules/react/index.js:1:1)',
  ].join('\n');
  return error;
}

test('builds the error event with a message hash and normalized frames, and no message text', () => {
  const event = evidenceFromError(crash());
  expect(event).toEqual({
    type: 'error',
    offset_ms: 0,
    message_hash: hashMessage('Synthetic crash 7'),
    frames: [{ file: 'app/(protected)/concierge/page.js', line: 10 }],
  });
  expect(JSON.stringify(event)).not.toContain('Synthetic');
  expect(event.frames).toEqual(parseFrames(crash().stack));
});

test('masks digits in the hash so repeats of one crash share it', () => {
  expect(evidenceFromError(crash('failed on row 12')).message_hash).toBe(evidenceFromError(crash('failed on row 98')).message_hash);
});

test('offsets are zero or negative, and a value that is not an Error is treated like an unhandled rejection', () => {
  expect(evidenceFromError(crash(), { offsetMs: -250 }).offset_ms).toBe(-250);
  expect(evidenceFromError(crash(), { offsetMs: 500 }).offset_ms).toBe(0);
  expect(evidenceFromError(crash(), { offsetMs: Number.NaN }).offset_ms).toBe(0);
  expect(evidenceFromError('a thrown string')).toEqual({
    type: 'error', offset_ms: 0, message_hash: hashMessage('unhandled rejection'), frames: [],
  });
});

test('runs with no window at all and touches nothing global', () => {
  expect(typeof window).toBe('undefined');
  const before = { fetch: globalThis.fetch, keys: Object.getOwnPropertySymbols(globalThis).length };
  evidenceFromError(crash());
  crashEvidence(crash(), { route: '/concierge' });
  expect(globalThis.fetch).toBe(before.fetch);
  expect(Object.getOwnPropertySymbols(globalThis).length).toBe(before.keys);
});

test('crashEvidence is the page, then the error, and the server accepts it', () => {
  const evidence = crashEvidence(crash(), { route: '/concierge/requests/12345?x=1', windowMs: 60_000 });
  expect(evidence.events).toEqual([
    { type: 'navigation', offset_ms: -60_000, route: '/concierge/requests/:id' },
    { type: 'error', offset_ms: 0, message_hash: hashMessage('Synthetic crash 7'), frames: [{ file: 'app/(protected)/concierge/page.js', line: 10 }] },
  ]);
  const parsed = parseEvidence(evidence);
  expect(parsed.ok && parsed.evidence).toEqual(evidence);
  const masked = crashEvidence(crash(), { route: '/billing/jane-doe', pathWords: ['concierge'] });
  expect(masked.events[0]).toMatchObject({ route: '/:id/:id' });
});
