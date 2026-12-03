import { readFileSync } from 'node:fs';
import { globMatch, normalizeRoute } from '../server/glob.js';
import { loadOwnership, OwnershipError } from '../server/ownership.js';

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
