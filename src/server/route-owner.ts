import type { EvidenceSummary, FailedRequest } from './evidence.js';
import { endpointMatch, endpointSpecificity, globMatch, normalizeRoute, sourceMatch, specificity } from './glob.js';
import type { Layer, OwnershipRegistry } from './ownership.js';

type Component = OwnershipRegistry['components'][number];

export interface RouteDecision {
  componentId: string | null;
  layer: Layer | null;
  /** Always set. The triage role when nothing resolved. */
  role: string;
  /** One line, shown in Slack and Linear. */
  reason: string;
  /** Which rules fired, for debugging. */
  signals: string[];
}

export interface RouteReport {
  /** Reserved for an optional picker. The router never reads free text. */
  area?: string;
  text: string;
  /** Pathname of the page being reported. Falls back to the last route in the evidence. */
  route?: string | null;
  /** "native" when the host app runs inside a mobile shell. */
  platform?: 'web' | 'native';
}

type Pick = { component: Component } | { tie: Component[] } | null;

/** Highest specificity wins. Equal specificity across different components is a tie. */
function best(scores: Map<Component, number>): Pick {
  let top = -1;
  let winners: Component[] = [];
  for (const [component, score] of scores) {
    if (score > top) {
      top = score;
      winners = [component];
    } else if (score === top) winners.push(component);
  }
  if (winners.length === 0) return null;
  return winners.length === 1 ? { component: winners[0]! } : { tie: winners };
}

function note(scores: Map<Component, number>, component: Component, score: number) {
  if (score > (scores.get(component) ?? -1)) scores.set(component, score);
}

const is5xx = (r: FailedRequest) => r.status === 0 || r.status >= 500;
const isClientError = (r: FailedRequest) => r.status >= 400 && r.status < 500 && r.status !== 401 && r.status !== 403;
const label = (r: FailedRequest) => `${r.method} ${r.endpoint}`;

export function routeOwner(
  registry: OwnershipRegistry,
  evidence: EvidenceSummary | null,
  report: RouteReport,
): RouteDecision {
  const signals: string[] = [];
  const route = report.route ? normalizeRoute(report.route) : evidence?.route ? normalizeRoute(evidence.route) : null;
  const triage = (reason: string, componentId: string | null = null, layer: Layer | null = null): RouteDecision => {
    signals.push('role:triage');
    return { componentId, layer, role: registry.triage.role, reason, signals };
  };

  // 1. Component: error frames, then the first failed request, then the route, then the area.
  let component: Component | null = null;
  let tie: { step: string; components: Component[] } | null = null;
  const resolve = (step: string, pick: Pick): boolean => {
    if (!pick) return false;
    if ('tie' in pick) {
      signals.push(`tie:${step}`);
      tie ??= { step, components: pick.tie };
      return false;
    }
    component = pick.component;
    signals.push(`component:${step}`);
    return true;
  };

  const frameScores = new Map<Component, number>();
  for (const error of evidence?.errors ?? []) {
    for (const frame of error.frames) {
      for (const c of registry.components) {
        for (const glob of c.match.sources ?? []) {
          if (sourceMatch(glob, frame.file)) note(frameScores, c, specificity(glob));
        }
      }
    }
  }
  resolve('sources', best(frameScores));

  if (!component) {
    // The most recent failure is the one the reporter was looking at when they filed the report.
    let endpointPick: Pick = null;
    for (const request of [...(evidence?.failedRequests ?? [])].reverse()) {
      const scores = new Map<Component, number>();
      for (const c of registry.components) {
        for (const glob of c.match.endpoints ?? []) {
          if (endpointMatch(glob, label(request))) note(scores, c, endpointSpecificity(glob));
        }
      }
      if (scores.size === 0) continue;
      endpointPick = best(scores);
      break;
    }

    let routePick: Pick = null;
    if (route) {
      const scores = new Map<Component, number>();
      for (const c of registry.components) {
        for (const glob of c.match.routes ?? []) {
          if (globMatch(glob, route)) note(scores, c, specificity(glob));
        }
      }
      routePick = best(scores);
    }

    // A failing endpoint overrides the page only when it agrees with it or refines it, meaning the
    // endpoint's component also claims this page. An unrelated API (a shared service, say) never moves
    // a report off the page it was filed on.
    const endpointComponent = endpointPick && 'component' in endpointPick ? endpointPick.component : null;
    const claimsRoute = !!endpointComponent && !!route && (endpointComponent.match.routes ?? []).some((g) => globMatch(g, route));
    if (endpointComponent && (!routePick || claimsRoute || ('component' in routePick && routePick.component === endpointComponent))) {
      resolve('endpoint', { component: endpointComponent });
    } else if (routePick) {
      resolve('route', routePick);
    } else if (endpointPick) {
      resolve('endpoint', endpointPick);
    }
  }

  if (!component && report.area) {
    const wanted = report.area.trim().toLowerCase();
    const named = registry.components.filter((c) => c.name.toLowerCase() === wanted);
    if (named.length === 1) resolve('area', { component: named[0]! });
  }

  const matched = component as Component | null;
  if (!matched) {
    const found = tie as { step: string; components: Component[] } | null;
    if (found) {
      return triage(`Components ${found.components.map((c) => c.id).join(' and ')} tie on ${found.step}; needs triage`);
    }
    return triage(route ? `No component matched route ${route}; needs triage` : 'No component matched; needs triage');
  }

  // 2. Layer, from what actually happened.
  const claimed = (r: FailedRequest) => (matched.match.endpoints ?? []).some((g) => endpointMatch(g, label(r)));
  const failed = (evidence?.failedRequests ?? []).filter(claimed);
  const where = route ? ` on ${route}` : '';
  const native = report.platform === 'native' && !!matched.owners.mobile;
  const clientLayer: Layer = native ? 'mobile' : 'frontend';

  let layer: Layer | null = null;
  let why = '';
  const server = failed.find(is5xx);
  const rejected = failed.find(isClientError);
  const frame = (evidence?.errors ?? []).flatMap((e) => e.frames)
    .find((f) => (matched.match.sources ?? []).some((g) => sourceMatch(g, f.file)));
  if (server) {
    layer = 'backend';
    why = `${label(server)} ${server.status === 0 ? 'got no response' : `returned ${server.status}`}${where}`;
    signals.push('layer:server-error');
  } else if (rejected) {
    layer = 'backend';
    why = `${label(rejected)} returned ${rejected.status}${where}`;
    signals.push('layer:client-error');
  } else if (frame) {
    layer = clientLayer;
    why = `JS error in ${frame.file}:${frame.line}${where}`;
    signals.push('layer:js-error-source');
  } else if (evidence && evidence.allRequestsOk && evidence.errors.length === 0) {
    layer = clientLayer;
    why = `all requests succeeded, visual report${where}`;
    signals.push('layer:all-ok');
  } else if (evidence && evidence.errors.length > 0) {
    // A JS error, but no failed request on this component's endpoints and no frame in its sources.
    // Production bundles often use content-hash chunk names that match no sources glob, so the page
    // route is the evidence: a client error on a component's page is a client problem.
    layer = clientLayer;
    why = `client error${where}, no failed requests${evidence.failedRequests.length ? ' on its endpoints' : ''}`;
    signals.push('layer:client-error-route');
  }

  // 3. Role from the layer, else the only owner, else triage.
  if (layer) {
    const role = matched.owners[layer];
    if (role) {
      signals.push('role:layer-owner');
      return { componentId: matched.id, layer, role, reason: `${layer}: ${why}`, signals };
    }
  }
  const roles = [...new Set(Object.values(matched.owners))];
  if (roles.length === 1) {
    signals.push('role:single-owner');
    return {
      componentId: matched.id,
      layer,
      role: roles[0]!,
      reason: layer ? `${layer}: ${why}; only owner of ${matched.name}` : `${matched.name}: only owner, no layer evidence${where}`,
      signals,
    };
  }
  return triage(
    layer
      ? `${matched.name}: no ${layer} owner and several others; needs triage`
      : `${matched.name}: layer unclear and several owners; needs triage`,
    matched.id,
    layer,
  );
}
