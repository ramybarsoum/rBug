import { expect, test } from 'vitest';
import { parseEvidence, summarizeEvidence, type Evidence, type EvidenceEvent } from '../../src/server/evidence.js';
import type { OwnershipRegistry } from '../../src/server/ownership.js';
import { routeOwner } from '../../src/server/route-owner.js';
import { registry } from './registry-fixture.js';

const nav = (route: string): EvidenceEvent => ({ type: 'navigation', offset_ms: -5000, route });
const request = (endpoint: string, status: number, method = 'GET'): EvidenceEvent => ({
  type: 'request', offset_ms: -3000, method, endpoint, status, duration_ms: 618,
});
const summary = (...events: EvidenceEvent[]) =>
  summarizeEvidence({ version: 1, window_ms: 60_000, events } satisfies Evidence);

const text = "It's UI bug - the list is cut off";

test('success fixture: a visual report with all requests OK goes to the frontend owner, no model call', () => {
  const decision = routeOwner(
    registry,
    summary(nav('/concierge'), request('/api/concierge/requests', 200), request('/api/concierge/requests', 200)),
    { text },
  );
  expect(decision).toMatchObject({
    componentId: 'concierge-requests',
    layer: 'frontend',
    role: 'web-frontend',
    reason: 'frontend: all requests succeeded, visual report on /concierge',
  });
  expect(decision.signals).toEqual(['component:route', 'layer:all-ok', 'role:layer-owner']);
});

test.each([500, 503, 0])('a %s on a matched endpoint goes to the backend owner', (status) => {
  const decision = routeOwner(registry, summary(nav('/concierge'), request('/api/concierge/requests', status)), { text });
  expect(decision).toMatchObject({ componentId: 'concierge-requests', layer: 'backend', role: 'platform-backend' });
  expect(decision.signals).toContain('component:endpoint');
  expect(decision.reason).toContain('GET /api/concierge/requests');
});

test('a 404 is a backend problem, but 401 and 403 are not', () => {
  expect(routeOwner(registry, summary(nav('/concierge'), request('/api/concierge/requests', 404)), { text }).layer).toBe('backend');
  const auth = routeOwner(registry, summary(nav('/concierge'), request('/api/concierge/requests', 401)), { text });
  expect(auth.layer).toBeNull();
  expect(auth.role).toBe('triage');
});

test('a JS error in component source goes to the frontend owner', () => {
  const decision = routeOwner(registry, summary(
    nav('/somewhere-else'),
    request('/api/concierge/requests', 200),
    { type: 'error', offset_ms: -1000, message_hash: 'abcdef0123456789', frames: [{ file: 'src/features/concierge/List.tsx', line: 42 }] },
  ), { text });
  expect(decision).toMatchObject({
    componentId: 'concierge-requests',
    layer: 'frontend',
    role: 'web-frontend',
    reason: 'frontend: JS error in src/features/concierge/List.tsx:42 on /somewhere-else',
  });
  expect(decision.signals[0]).toBe('component:sources');
});

test('a native shell routes client problems to the mobile owner when there is one', () => {
  const withMobile: OwnershipRegistry = structuredClone(registry);
  withMobile.roles['mobile-app'] = { primary: 'user-m' };
  withMobile.components[0]!.owners.mobile = 'mobile-app';
  const ev = summary(nav('/concierge'), request('/api/concierge/requests', 200));
  expect(routeOwner(withMobile, ev, { text, platform: 'native' })).toMatchObject({ layer: 'mobile', role: 'mobile-app' });
  expect(routeOwner(registry, ev, { text, platform: 'native' })).toMatchObject({ layer: 'frontend' });
});

test('an unknown route falls back to the triage role with an explicit reason', () => {
  const decision = routeOwner(registry, summary(nav('/unknown')), { text });
  expect(decision).toEqual({
    componentId: null, layer: null, role: 'triage',
    reason: 'No component matched route /unknown; needs triage',
    signals: ['role:triage'],
  });
});

test('two components with equally specific matches tie and go to triage', () => {
  const tied = structuredClone(registry);
  tied.components.push({ id: 'other', name: 'Other', match: { routes: ['/concierge/**'] }, owners: { frontend: 'web-frontend' } });
  const decision = routeOwner(tied, summary(nav('/concierge/requests')), { text });
  expect(decision).toMatchObject({ componentId: null, role: 'triage' });
  expect(decision.signals).toEqual(['tie:route', 'role:triage']);
  expect(decision.reason).toContain('concierge-requests and other tie');
});

test('the more specific glob wins', () => {
  const nested = structuredClone(registry);
  nested.components.push({ id: 'detail', name: 'Detail', match: { routes: ['/concierge/requests/*'] }, owners: { frontend: 'web-frontend' } });
  expect(routeOwner(nested, summary(nav('/concierge/requests/:id')), { text }).componentId).toBe('detail');
  expect(routeOwner(nested, summary(nav('/concierge/other')), { text }).componentId).toBe('concierge-requests');
});

test('uses a single owner when the layer has none, and triage when several owners remain', () => {
  const single = structuredClone(registry);
  single.components[0]!.owners = { backend: 'platform-backend' };
  const ev = summary(nav('/concierge'), request('/api/concierge/requests', 200));
  expect(routeOwner(single, ev, { text })).toMatchObject({ role: 'platform-backend', layer: 'frontend' });
  expect(routeOwner(single, ev, { text }).signals).toContain('role:single-owner');

  const several = structuredClone(registry);
  several.components[0]!.owners = { backend: 'platform-backend', data: 'web-frontend' };
  expect(routeOwner(several, ev, { text })).toMatchObject({ role: 'triage', componentId: 'concierge-requests' });
});

test('without evidence the route still finds the component but no layer is guessed', () => {
  const decision = routeOwner(registry, null, { text, route: '/concierge/requests' });
  expect(decision).toMatchObject({ componentId: 'concierge-requests', layer: null, role: 'triage' });
});

test('a picker value equal to a component name is the last resort', () => {
  const decision = routeOwner(registry, summary(nav('/zzz'), request('/api/z', 200)), { text, area: 'Concierge requests' });
  expect(decision.componentId).toBe('concierge-requests');
  expect(decision.signals[0]).toBe('component:area');
});

test('free text never changes the decision', () => {
  const ev = summary(nav('/concierge'), request('/api/concierge/requests', 200));
  const a = routeOwner(registry, ev, { text: 'the backend API crashes' });
  const b = routeOwner(registry, ev, { text: 'the button is blue' });
  expect(a).toEqual(b);
});

const shared = (): OwnershipRegistry => {
  const r = structuredClone(registry);
  r.components.push({
    id: 'billing', name: 'Billing', match: { routes: ['/billing/**'], endpoints: ['GET /api/billing/**'] },
    owners: { frontend: 'web-frontend', backend: 'platform-backend' },
  });
  return r;
};

test('the most recent failed request picks the component, not the oldest', () => {
  const r = shared();
  r.components[0]!.match.routes = ['/dashboard/**'];
  r.components[1]!.match.routes = ['/dashboard/**'];
  const ev = summary(nav('/dashboard'), request('/api/billing/invoices', 500), request('/api/concierge/requests', 500));
  expect(routeOwner(r, ev, { text }).componentId).toBe('concierge-requests');
  const reversed = summary(nav('/dashboard'), request('/api/concierge/requests', 500), request('/api/billing/invoices', 500));
  expect(routeOwner(r, reversed, { text }).componentId).toBe('billing');
});

test('a failing endpoint of another component does not move the report off the page it was filed on', () => {
  const ev = summary(nav('/concierge'), request('/api/billing/invoices', 500));
  const decision = routeOwner(shared(), ev, { text });
  expect(decision.componentId).toBe('concierge-requests');
  expect(decision.signals[0]).toBe('component:route');
});

test('an endpoint breaks a tie between components that both claim the page', () => {
  const r = shared();
  r.components[1]!.match.routes = ['/concierge/**'];
  const ev = summary(nav('/concierge'), request('/api/billing/invoices', 500));
  const decision = routeOwner(r, ev, { text });
  expect(decision.componentId).toBe('billing');
  expect(decision.signals[0]).toBe('component:endpoint');
});

test('a JS error in a Next.js route-group chunk routes to the concierge frontend owner', () => {
  const r = structuredClone(registry);
  r.components[0]!.match = { routes: ['/concierge/**'], sources: ['app/(protected)/concierge/**'] };
  const parsed = parseEvidence({
    version: 1, window_ms: 60_000,
    events: [{
      type: 'error', offset_ms: -1000, message_hash: 'abcdef0123456789',
      frames: [{ file: 'https://app.example/_next/static/chunks/app/(protected)/concierge/page-abc123.js?v=1', line: 10 }],
    }],
  });
  expect(parsed.ok).toBe(true);
  const ev = summarizeEvidence((parsed as { evidence: Evidence }).evidence);
  for (const sources of [['app/(protected)/concierge/**'], ['app/**/concierge/**'], ['app/concierge/**']]) {
    r.components[0]!.match.sources = sources;
    const decision = routeOwner(r, ev, { text, route: '/somewhere-else' });
    expect(decision).toMatchObject({ componentId: 'concierge-requests', layer: 'frontend', role: 'web-frontend' });
    expect(decision.signals[0]).toBe('component:sources');
    expect(decision.reason).toContain('JS error in app/(protected)/concierge/page.js:10');
  }
});

const hashed = (): EvidenceEvent => ({
  type: 'error', offset_ms: -1000, message_hash: 'abcdef0123456789',
  frames: [{ file: '_next/static/chunks/4bd1b696-d7a2e1f0c9b83a51.js', line: 1 }],
});

test('a crash in a content-hash chunk still routes to the page component frontend owner', () => {
  const decision = routeOwner(registry, summary(nav('/concierge'), request('/api/other', 200), hashed()), { text });
  expect(decision).toMatchObject({
    componentId: 'concierge-requests', layer: 'frontend', role: 'web-frontend',
    reason: 'frontend: client error on /concierge, no failed requests',
  });
  expect(decision.signals).toEqual(['component:route', 'layer:client-error-route', 'role:layer-owner']);
});

test('a crash with no matching frame uses the mobile owner for a native shell that has one', () => {
  const withMobile = structuredClone(registry);
  withMobile.roles['mobile-app'] = { primary: 'user-m' };
  withMobile.components[0]!.owners.mobile = 'mobile-app';
  const ev = summary(nav('/concierge'), hashed());
  expect(routeOwner(withMobile, ev, { text, platform: 'native' })).toMatchObject({ layer: 'mobile', role: 'mobile-app' });
});

test('a crash with a 500 on a matched endpoint still goes to the backend owner', () => {
  const decision = routeOwner(registry, summary(nav('/concierge'), request('/api/concierge/requests', 500), hashed()), { text });
  expect(decision).toMatchObject({ layer: 'backend', role: 'platform-backend' });
  expect(decision.signals).toContain('layer:server-error');
  expect(decision.signals).not.toContain('layer:client-error-route');
});

test('a crash on a page whose component has several owners no longer needs triage', () => {
  const decision = routeOwner(registry, summary(nav('/concierge'), hashed()), { text });
  expect(decision.role).not.toBe('triage');
});

test('a crash on an unknown page still goes to triage', () => {
  expect(routeOwner(registry, summary(nav('/nowhere'), hashed()), { text })).toMatchObject({ componentId: null, role: 'triage' });
});
