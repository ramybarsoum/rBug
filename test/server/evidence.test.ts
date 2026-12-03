import { expect, test } from 'vitest';
import {
  formatSteps, parseEvidence, summarizeEvidence, type Evidence, type EvidenceEvent,
} from '../../src/server/evidence.js';

type Nav = Extract<EvidenceEvent, { type: 'navigation' }>;
type Req = Extract<EvidenceEvent, { type: 'request' }>;
const nav: Nav = { type: 'navigation', offset_ms: -5000, route: '/concierge' };
const ok = (offset_ms: number, ms = 618): Req => ({
  type: 'request', offset_ms, method: 'GET', endpoint: '/api/concierge/requests', status: 200, duration_ms: ms,
});
const evidence = (...events: EvidenceEvent[]): Evidence => ({ version: 1, window_ms: 60_000, events });

test('renders only relevant lines, oldest first', () => {
  expect(formatSteps(evidence(nav, ok(-4000), ok(-2000, 120)))).toEqual([
    'Opened /concierge',
    'GET /api/concierge/requests → 200 (618 ms)',
    'GET /api/concierge/requests → 200 (120 ms)',
    'Reported',
  ]);
});

test('collapses all interactions into one line', () => {
  const lines = formatSteps(evidence(
    nav,
    { type: 'interaction', offset_ms: -4000, kind: 'click', count: 2 },
    ok(-3000),
    { type: 'interaction', offset_ms: -2500, kind: 'scroll', count: 1 },
    { type: 'interaction', offset_ms: -1000, kind: 'click', count: 1 },
  ));
  expect(lines).toEqual([
    'Opened /concierge', '3 clicks, 1 scroll', 'GET /api/concierge/requests → 200 (618 ms)', 'Reported',
  ]);
  expect(formatSteps(evidence(
    { type: 'interaction', offset_ms: -10, kind: 'click', count: 1 },
    { type: 'interaction', offset_ms: -9, kind: 'input', count: 1 },
  ))[0]).toBe('1 click, 1 input');
});

test('keeps the timeline chronological, marks failures and summarizes them above', () => {
  const lines = formatSteps(evidence(
    { type: 'request', offset_ms: -9000, method: 'GET', endpoint: '/api/concierge/requests', status: 500, duration_ms: 90 },
    { type: 'request', offset_ms: -8000, method: 'GET', endpoint: '/api/concierge/requests', status: 500, duration_ms: 80 },
    nav,
    { type: 'interaction', offset_ms: -4000, kind: 'scroll', count: 2 },
    { type: 'request', offset_ms: -3000, method: 'GET', endpoint: 'api.other.example', status: 0, duration_ms: 30000 },
    { type: 'error', offset_ms: -2000, message_hash: 'a1b2c3d4e5f60718', frames: [{ file: 'src/features/concierge/List.tsx', line: 42 }] },
    ok(-1000),
  ));
  expect(lines).toEqual([
    'Failed: GET /api/concierge/requests → 500 (x2); GET api.other.example → no response; JS error in src/features/concierge/List.tsx:42 (ref a1b2c3d4)',
    'GET /api/concierge/requests → 500 FAILED (90 ms)',
    'GET /api/concierge/requests → 500 FAILED (80 ms)',
    'Opened /concierge',
    '2 scrolls',
    'GET api.other.example → no response FAILED (30000 ms)',
    'JS error in src/features/concierge/List.tsx:42 (ref a1b2c3d4)',
    'GET /api/concierge/requests → 200 (618 ms)',
    'Reported',
  ]);
});

test('has no Failed line when nothing failed', () => {
  expect(formatSteps(evidence(nav, ok(-1)))[0]).toBe('Opened /concierge');
});

test('cuts to maxLines and points to Linear for the rest', () => {
  const many = evidence(nav, ...Array.from({ length: 12 }, (_, i) => ok(-4000 + i)));
  const lines = formatSteps(many, { maxLines: 8 });
  expect(lines).toHaveLength(9);
  expect(lines.at(-1)).toBe('full steps in Linear');
  expect(formatSteps(evidence(nav), { maxLines: 8 })).toEqual(['Opened /concierge', 'Reported']);
});

test('has no steps when nothing was captured', () => {
  expect(formatSteps(evidence())).toEqual([]);
});

test('summarizes route, failures, errors and request count', () => {
  const summary = summarizeEvidence(evidence(
    nav, ok(-4000),
    { type: 'request', offset_ms: -3000, method: 'GET', endpoint: '/api/x', status: 404, duration_ms: 5 },
    { type: 'request', offset_ms: -2900, method: 'GET', endpoint: '/api/y', status: 302, duration_ms: 5 },
    { type: 'error', offset_ms: -2000, message_hash: 'abcdef0123456789', frames: [] },
  ));
  expect(summary).toEqual({
    route: '/concierge',
    failedRequests: [{ method: 'GET', endpoint: '/api/x', status: 404, duration_ms: 5 }],
    errors: [{ message_hash: 'abcdef0123456789', frames: [] }],
    allRequestsOk: false,
    requestCount: 3,
  });
  expect(summarizeEvidence(evidence(nav, ok(-1))).allRequestsOk).toBe(true);
  expect(summarizeEvidence(evidence()).route).toBeNull();
});

test('accepts valid evidence and sorts it oldest first', () => {
  const parsed = parseEvidence(evidence(ok(-1000), nav));
  expect(parsed.ok && parsed.evidence.events.map((e) => e.type)).toEqual(['navigation', 'request']);
});

test('normalizes identifiers again on the server', () => {
  const parsed = parseEvidence(evidence(
    { type: 'navigation', offset_ms: -5, route: '/patients/55501/chart' },
    { type: 'request', offset_ms: -4, method: 'GET', endpoint: '/api/patients/55501', status: 200, duration_ms: 1 },
    { type: 'error', offset_ms: -3, message_hash: 'abcdef0123456789', frames: [{ file: 'https://app.example/src/a.ts', line: 3 }] },
  ));
  expect(parsed.ok && JSON.stringify(parsed.evidence)).not.toContain('55501');
  expect(parsed.ok && parsed.evidence.events[2]).toMatchObject({ frames: [{ file: 'src/a.ts', line: 3 }] });
});

const bad = (value: unknown, limits?: { windowMs: number; maxEvents: number }) => {
  const result = parseEvidence(value, limits);
  expect(result.ok).toBe(false);
};

test('rejects unknown fields at every level', () => {
  bad({ ...evidence(nav), extra: 1 });
  bad(evidence({ ...nav, element_text: 'Save' } as unknown as EvidenceEvent));
  bad(evidence({ ...ok(-1), body: '{}' } as unknown as EvidenceEvent));
  bad(evidence({ type: 'error', offset_ms: -1, message_hash: 'abcdef0123456789', frames: [{ file: 'a.ts', line: 1, col: 2 }] } as unknown as EvidenceEvent));
  bad(evidence({ type: 'interaction', offset_ms: -1, kind: 'click', count: 1, selector: '#x' } as unknown as EvidenceEvent));
  bad(evidence({ type: 'keypress', offset_ms: -1 } as unknown as EvidenceEvent));
});

test('rejects queries, bad hashes and out of range values', () => {
  bad(evidence({ ...nav, route: '/a?b=1' }));
  bad(evidence({ ...ok(-1), endpoint: '/a?b=1' }));
  bad(evidence({ ...ok(-1), endpoint: 'not a host' }));
  bad(evidence({ ...ok(-1), method: 'get' }));
  bad(evidence({ ...ok(-1), status: 600 }));
  bad(evidence({ type: 'error', offset_ms: -1, message_hash: 'Patient name', frames: [] }));
  bad(evidence({ type: 'error', offset_ms: -1, message_hash: 'abcdef0123456789', frames: Array(6).fill({ file: 'a.ts', line: 1 }) }));
  bad(evidence({ ...ok(-70_000) }));
  bad(evidence({ ...ok(1) }));
  bad({ version: 2, window_ms: 1000, events: [] });
});

test('enforces the same limits as the client', () => {
  bad(evidence(nav, ok(-1), ok(-2)), { windowMs: 60_000, maxEvents: 2 });
  bad({ ...evidence(), window_ms: 90_000 });
  const parsed = parseEvidence({ ...evidence(), window_ms: 90_000 }, { windowMs: 120_000, maxEvents: 200 });
  expect(parsed.ok).toBe(true);
});

test('the server masks identifiers of any shape and, with path words, unknown words, even if the client did not', () => {
  const sent = evidence(
    { type: 'navigation', offset_ms: -5, route: '/p/MRN00123456' },
    { type: 'request', offset_ms: -4, method: 'GET', endpoint: '/api/patients/john-smith/V1StGXR8_Z5jdHi6B-myT', status: 200, duration_ms: 1 },
    { type: 'request', offset_ms: -3, method: 'GET', endpoint: '/files/123.pdf', status: 200, duration_ms: 1 },
  );
  const loose = parseEvidence(sent);
  expect(loose.ok && loose.evidence.events.map((e) => e.type === 'navigation' ? e.route : e.type === 'request' ? e.endpoint : '')).toEqual([
    '/p/:id', '/api/patients/john-smith/:id', '/files/:id',
  ]);
  const strict = parseEvidence(sent, { windowMs: 60_000, maxEvents: 200, pathWords: ['api', 'patients', 'p', 'files'] });
  expect(strict.ok && strict.evidence.events.map((e) => e.type === 'request' ? e.endpoint : '')).toEqual(['', '/api/patients/:id/:id', '/files/:id']);
});

test('accepts Next.js frame paths and re-normalizes the raw chunk URL a client might send', () => {
  const sent = evidence({
    type: 'error', offset_ms: -1, message_hash: 'abcdef0123456789',
    frames: [
      { file: 'app/(protected)/concierge/[id]/page.tsx', line: 4 },
      { file: 'https://app.example/_next/static/chunks/app/@modal/(.)photo/page-abc123.js?x=1', line: 9 },
    ],
  });
  const parsed = parseEvidence(sent);
  expect(parsed.ok && parsed.evidence.events[0]).toMatchObject({
    frames: [
      { file: 'app/(protected)/concierge/[id]/page.tsx', line: 4 },
      { file: 'app/@modal/(.)photo/page.js', line: 9 },
    ],
  });
});
