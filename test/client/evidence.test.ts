import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createCollector, evidenceFromError, startEvidence } from '../../src/client/evidence.js';
import { formatSteps } from '../../src/server/evidence.js';

test('keeps a rolling window and caps the number of events', () => {
  let t = 0;
  const c = createCollector({ windowMs: 60_000, maxEvents: 3, now: () => t });
  c.request('GET', '/old', 200, 5);
  t = 61_000;
  c.request('GET', '/a', 200, 5);
  c.request('GET', '/b', 200, 5);
  c.request('GET', '/c', 200, 5);
  c.request('GET', '/d', 200, 5);
  const events = c.snapshot('/page').events.filter((e) => e.type === 'request');
  expect(events.map((e) => e.type === 'request' && e.endpoint)).toEqual(['/b', '/c', '/d']);
});

test('offsets are relative to the report and never outside the window', () => {
  let t = 1_000;
  const c = createCollector({ now: () => t });
  c.navigation('/concierge');
  t = 3_500;
  c.request('GET', '/api/x', 200, 618.4);
  t = 4_000;
  const events = c.snapshot().events;
  expect(events[0]).toMatchObject({ type: 'navigation', route: '/concierge', offset_ms: -3_000 });
  expect(events[1]).toMatchObject({ type: 'request', offset_ms: -500, duration_ms: 618 });
});

test('adds Opened <route> when the page has been open longer than the window', () => {
  let t = 0;
  const c = createCollector({ windowMs: 10_000, now: () => t });
  c.navigation('/old');
  t = 50_000;
  c.interaction('click');
  const first = c.snapshot('/old').events[0];
  expect(first).toEqual({ type: 'navigation', offset_ms: -10_000, route: '/old' });
});

test('collapses interactions of one kind into 2 second buckets', () => {
  let t = 0;
  const c = createCollector({ now: () => t });
  c.interaction('click');
  t = 500;
  c.interaction('click');
  c.interaction('scroll');
  t = 1_900;
  c.interaction('click');
  t = 2_100;
  c.interaction('click');
  const interactions = c.snapshot().events.filter((e) => e.type === 'interaction');
  expect(interactions.map((e) => e.type === 'interaction' && [e.kind, e.count])).toEqual([
    ['click', 3], ['scroll', 1], ['click', 1],
  ]);
});

test('drops the click that opened the report so it is never listed as a step', () => {
  let t = 0;
  const c = createCollector({ now: () => t });
  c.navigation('/concierge');
  t = 100;
  c.interaction('scroll');
  t = 200;
  const opener = c.interaction('click');
  c.retract(opener);
  const evidence = c.snapshot();
  expect(evidence.events.some((e) => e.type === 'interaction' && e.kind === 'click')).toBe(false);
  expect(formatSteps(evidence)).toEqual(['Opened /concierge', '1 scroll', 'Reported']);
});

// ---- browser glue with a minimal fake DOM ----

class FakeElement {
  constructor(readonly widget = false, readonly parent: FakeElement | null = null) {}
  closest(_selector: string): FakeElement | null {
    for (let n: FakeElement | null = this; n; n = n.parent) if (n.widget) return n;
    return null;
  }
  contains(other: FakeElement): boolean {
    for (let n: FakeElement | null = other; n; n = n.parent) if (n === this) return true;
    return false;
  }
}

class FakeXhr {
  status = 0;
  private handlers = new Map<string, Array<() => void>>();
  open(_method: string, _url: string | URL) {}
  send(_body?: unknown) { queueMicrotask(() => this.fire('loadend')); }
  abort() { this.fire('abort'); this.fire('loadend'); }
  addEventListener(type: string, h: () => void) { this.handlers.set(type, [...(this.handlers.get(type) ?? []), h]); }
  private fire(type: string) { this.handlers.get(type)?.forEach((h) => h()); }
}

const listeners = new Map<string, Array<(e: unknown) => void>>();
const bus = {
  addEventListener: (type: string, fn: (e: unknown) => void) => listeners.set(type, [...(listeners.get(type) ?? []), fn]),
  removeEventListener: (type: string, fn: (e: unknown) => void) => listeners.set(type, (listeners.get(type) ?? []).filter((f) => f !== fn)),
};
const fire = (type: string, event: unknown) => (listeners.get(type) ?? []).forEach((fn) => fn(event));
const count = () => [...listeners.values()].reduce((n, l) => n + l.length, 0);

let originalFetch: typeof fetch;
let originalOpen: unknown;
let originalSend: unknown;
const fakeFetch = vi.fn<typeof fetch>();
const loc = { origin: 'https://app.example', pathname: '/concierge' };

beforeEach(() => {
  listeners.clear();
  fakeFetch.mockReset();
  fakeFetch.mockResolvedValue(Response.json({}, { status: 200 }));
  originalFetch = fakeFetch;
  const win = { fetch: fakeFetch, ...bus };
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', bus);
  vi.stubGlobal('location', loc);
  vi.stubGlobal('Element', FakeElement);
  vi.stubGlobal('ErrorEvent', class {});
  vi.stubGlobal('XMLHttpRequest', FakeXhr);
  originalOpen = FakeXhr.prototype.open;
  originalSend = FakeXhr.prototype.send;
  loc.pathname = '/concierge';
});
afterEach(() => {
  delete (globalThis as Record<symbol, unknown>)[Symbol.for('rbug.evidence.install')];
  vi.unstubAllGlobals();
});

test('patches fetch and XMLHttpRequest once and restores them on stop', async () => {
  const a = startEvidence();
  const b = startEvidence();
  const patched = (window as unknown as { fetch: typeof fetch }).fetch;
  expect(patched).not.toBe(originalFetch);
  a.stop();
  expect((window as unknown as { fetch: typeof fetch }).fetch).toBe(patched);
  b.stop();
  expect((window as unknown as { fetch: typeof fetch }).fetch).toBe(originalFetch);
  expect(FakeXhr.prototype.open).toBe(originalOpen);
  expect(FakeXhr.prototype.send).toBe(originalSend);
  expect(count()).toBe(0);
});

test('records normalized requests, ignores rBug itself and never keeps queries or bodies', async () => {
  const capture = startEvidence({ ignorePath: '/api/bug-report' });
  await window.fetch('/api/concierge/requests?patient=secret', { method: 'POST', body: '{"name":"secret"}' });
  await window.fetch('/api/bug-report/config');
  fakeFetch.mockResolvedValueOnce(Response.json({}, { status: 500 }));
  await window.fetch('https://api.other.example/v1/items/12?token=abc');
  fakeFetch.mockRejectedValueOnce(new Error('network down for secret'));
  await window.fetch('/api/concierge/requests/42').catch(() => undefined);
  await Promise.resolve();
  const xhr = new FakeXhr();
  xhr.status = 404;
  xhr.open('GET', '/api/items/77?x=1');
  xhr.send();
  await Promise.resolve();
  await Promise.resolve();

  const events = capture.snapshot().events;
  const requests = events.filter((e) => e.type === 'request');
  expect(requests.map((e) => e.type === 'request' && `${e.method} ${e.endpoint} ${e.status}`)).toEqual([
    'POST /api/concierge/requests 200',
    'GET api.other.example 500',
    'GET /api/concierge/requests/:id 0',
    'GET /api/items/:id 404',
  ]);
  const wire = JSON.stringify(events);
  for (const secret of ['secret', 'token', 'patient', 'abc']) expect(wire).not.toContain(secret);
  capture.stop();
});

test('records route changes, interactions and errors without element text', () => {
  const capture = startEvidence();
  const page = new FakeElement();
  fire('click', { target: page });
  fire('click', { target: page });
  fire('scroll', { target: page });
  loc.pathname = '/concierge/requests/12345';
  fire('popstate', {});
  const events = capture.snapshot().events;
  expect(events.filter((e) => e.type === 'navigation').map((e) => e.type === 'navigation' && e.route))
    .toEqual(['/concierge', '/concierge/requests/:id']);
  expect(formatSteps(capture.snapshot())).toContain('2 clicks, 1 scroll');
  capture.stop();
});

test('drops clicks on the rBug dialog and on the trigger that opened it', () => {
  const capture = startEvidence();
  const trigger = new FakeElement();
  const triggerIcon = new FakeElement(false, trigger);
  const dialogButton = new FakeElement(true);
  const other = new FakeElement();
  fire('click', { target: other });
  fire('click', { target: dialogButton });
  fire('click', { target: triggerIcon });
  capture.markOpened(trigger as unknown as Element);
  const clicks = capture.snapshot().events.filter((e) => e.type === 'interaction');
  expect(clicks).toMatchObject([{ kind: 'click', count: 1 }]);
  capture.stop();
});

test('clear empties the window', () => {
  const capture = startEvidence();
  fire('click', { target: new FakeElement() });
  capture.clear();
  expect(capture.snapshot().events.some((e) => e.type === 'interaction')).toBe(false);
  capture.stop();
});

test('cancelled requests are not failures, but real network errors still are', async () => {
  const capture = startEvidence();
  fakeFetch.mockRejectedValueOnce(Object.assign(new Error('The user aborted a request.'), { name: 'AbortError' }));
  await window.fetch('/api/concierge/requests').catch(() => undefined);
  fakeFetch.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  await window.fetch('/api/concierge/other').catch(() => undefined);
  const xhr = new FakeXhr();
  xhr.open('GET', '/api/items/1');
  xhr.send();
  xhr.abort();
  await Promise.resolve();
  await Promise.resolve();
  const requests = capture.snapshot().events.filter((e) => e.type === 'request');
  expect(requests.map((e) => e.type === 'request' && `${e.endpoint} ${e.status}`)).toEqual(['/api/concierge/other 0']);
  capture.stop();
});

test('stop leaves a wrapper that was installed on top of ours alone, and reinstalling does not double wrap', async () => {
  const first = startEvidence();
  const ours = (window as unknown as { fetch: typeof fetch }).fetch;
  const downstream = vi.fn<typeof fetch>((input, init) => ours(input, init));
  (window as unknown as { fetch: typeof fetch }).fetch = downstream;
  first.stop();
  // Someone else's wrapper must survive, and ours must now be a plain pass-through.
  expect((window as unknown as { fetch: typeof fetch }).fetch).toBe(downstream);
  await window.fetch('/api/concierge/requests');
  expect(fakeFetch).toHaveBeenCalledTimes(1);

  const second = startEvidence();
  expect((window as unknown as { fetch: typeof fetch }).fetch).toBe(downstream);
  await window.fetch('/api/concierge/requests');
  const requests = second.snapshot().events.filter((e) => e.type === 'request');
  expect(requests).toHaveLength(1);
  second.stop();
  // Leave the global guard clean for later tests.
  (window as unknown as { fetch: typeof fetch }).fetch = ours;
});

test('a request cancelled with a custom abort reason is not a failure either', async () => {
  const capture = startEvidence();
  const controller = new AbortController();
  fakeFetch.mockImplementationOnce(async () => { throw controller.signal.reason; });
  controller.abort(new Error('component unmounted'));
  await window.fetch('/api/concierge/requests', { signal: controller.signal }).catch(() => undefined);
  await Promise.resolve();
  expect(capture.snapshot().events.some((e) => e.type === 'request')).toBe(false);
  capture.stop();
});

test('a request that times out is still recorded as a failure', async () => {
  const capture = startEvidence();
  const controller = new AbortController();
  const reason = Object.assign(new Error('signal timed out'), { name: 'TimeoutError' });
  fakeFetch.mockImplementationOnce(async () => { throw reason; });
  controller.abort(reason);
  await window.fetch('/api/concierge/requests', { signal: controller.signal }).catch(() => undefined);
  await Promise.resolve();
  const requests = capture.snapshot().events.filter((e) => e.type === 'request');
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({ status: 0 });
  capture.stop();
});

test('the collector records an error exactly as evidenceFromError describes it, with no events dispatched by the helper', () => {
  const error = new Error('Boom at row 12');
  error.stack = 'Error: Boom at row 12\n    at Page (https://app.example/_next/static/chunks/app/(protected)/concierge/page-abc123.js:10:5)';
  const dispatch = vi.fn();
  (window as unknown as { dispatchEvent: unknown }).dispatchEvent = dispatch;
  const capture = startEvidence();
  const before = count();
  const expected = evidenceFromError(error);
  expect(dispatch).not.toHaveBeenCalled();
  expect(count()).toBe(before);

  const event = Object.assign(new (globalThis.ErrorEvent as unknown as new () => object)(), {
    error, message: 'Uncaught Error: Boom at row 12', filename: 'https://app.example/x.js', lineno: 1,
  });
  fire('error', event);
  const rejected = new Error('Boom at row 98');
  rejected.stack = error.stack;
  fire('unhandledrejection', { reason: rejected });
  const errors = capture.snapshot().events.filter((e) => e.type === 'error');
  expect(errors).toHaveLength(2);
  expect(errors[0]).toEqual({ ...expected, offset_ms: errors[0]!.offset_ms });
  expect(errors[1]).toEqual({ ...expected, offset_ms: errors[1]!.offset_ms });
  capture.stop();
});
