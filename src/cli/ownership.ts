import { readFileSync } from 'node:fs';
import { endpointMatch, globMatch, normalizeRoute } from '../server/glob.js';
import { isPartialWildcard, loadOwnership, OwnershipError, routeWords } from '../server/ownership.js';
import { normalizePath, pathWordSet } from '../shared/normalize.js';

export interface OwnershipCheck {
  ok: boolean;
  lines: string[];
}

/**
 * Validates a registry and reports components without a route matcher. With a route list, also reports
 * routes no component claims. Registry errors and unclaimed routes make the check fail.
 */
export function checkOwnership(registryText: string, routesText?: string): OwnershipCheck {
  const lines: string[] = [];
  let registry;
  try {
    registry = loadOwnership(registryText);
  } catch (err) {
    if (err instanceof OwnershipError) return { ok: false, lines: err.issues.map((i) => `error: ${i}`) };
    throw err;
  }
  let ok = true;
  lines.push(`ok: ${registry.components.length} components, ${Object.keys(registry.roles).length} roles`);

  const noRoutes = registry.components.filter((c) => !c.match.routes?.length);
  for (const c of noRoutes) lines.push(`warning: component "${c.id}" has no route matcher`);

  // Evidence paths are masked before they are matched, so a glob must be written in words that survive.
  const words = pathWordSet(routeWords(registry));
  const sample = (glob: string) => glob.replace(/\*+/g, 'x').replace(/\?/g, 'x');
  const check = (id: string, kind: string, glob: string, path: string, matches: (masked: string) => boolean) => {
    const partial = path.split('/').filter(isPartialWildcard);
    if (partial.length > 0) {
      lines.push(`warning: component "${id}" ${kind} ${glob} uses a partial wildcard (${partial.join(', ')}). Only the word before a trailing * and that word plus "s" are kept, anything else is masked. Use exact words, such as "/orders" and "/orders/*".`);
    } else if (!matches(normalizePath(sample(path), words))) {
      lines.push(`warning: component "${id}" ${kind} ${glob} can never match after id masking`);
    }
  };
  for (const c of registry.components) {
    for (const glob of c.match.routes ?? []) check(c.id, 'route', glob, glob, (m) => globMatch(glob, m));
    for (const glob of c.match.endpoints ?? []) {
      const [method, path] = /^\S+\s/.test(glob) ? [glob.split(/\s/)[0]!, glob.replace(/^\S+\s+/, '')] : ['GET', glob];
      check(c.id, 'endpoint', glob, path, (m) => endpointMatch(glob, `${method} ${m}`));
    }
  }

  if (routesText !== undefined) {
    const routes = routesText.split(/\r?\n/).map((r) => r.trim()).filter((r) => r && !r.startsWith('#'));
    for (const route of routes) {
      const path = normalizeRoute(route);
      const claimed = registry.components.some((c) => c.match.routes?.some((g) => globMatch(g, path)));
      if (!claimed) {
        ok = false;
        lines.push(`error: route ${route} is not claimed by any component`);
      }
    }
  }
  return { ok, lines };
}

/** `rbug ownership check <file> [--routes <file>]`. Returns the process exit code. */
export function runOwnershipCli(args: string[], out: (line: string) => void = console.log): number {
  const usage = 'Usage: rbug ownership check <file> [--routes <file>]';
  if (args[0] !== 'check' || !args[1]) {
    out(usage);
    return 1;
  }
  let routesFile: string | undefined;
  const rest = args.slice(2);
  if (rest.length === 2 && rest[0] === '--routes') routesFile = rest[1];
  else if (rest.length > 0) {
    out(usage);
    return 1;
  }
  let registryText: string;
  let routesText: string | undefined;
  try {
    registryText = readFileSync(args[1], 'utf8');
    routesText = routesFile ? readFileSync(routesFile, 'utf8') : undefined;
  } catch {
    out('error: could not read the file');
    return 1;
  }
  const result = checkOwnership(registryText, routesText);
  for (const line of result.lines) out(line);
  return result.ok ? 0 : 1;
}
