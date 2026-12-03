/**
 * Small glob engine for routes, endpoints and source paths.
 *   **  any characters, including "/"
 *   *   any characters except "/"
 *   ?   one character except "/"
 * A trailing "/**" also matches the base path, so "/concierge/**" matches "/concierge".
 */
const cache = new Map<string, RegExp>();

function compile(glob: string): RegExp {
  const hit = cache.get(glob);
  if (hit) return hit;
  let body = '';
  let rest = glob;
  let optionalTail = false;
  if (rest.endsWith('/**')) {
    rest = rest.slice(0, -3);
    optionalTail = true;
  }
  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i]!;
    if (ch === '*') {
      if (rest[i + 1] === '*') {
        body += '.*';
        i++;
      } else {
        body += '[^/]*';
      }
    } else if (ch === '?') {
      body += '[^/]';
    } else {
      body += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  const regex = new RegExp(`^${body}${optionalTail ? '(?:/.*)?' : ''}$`);
  cache.set(glob, regex);
  return regex;
}

export function globMatch(glob: string, value: string): boolean {
  return compile(glob).test(value);
}

/** More literal characters means a more specific pattern. */
export function specificity(glob: string): number {
  return glob.replace(/[*?]/g, '').length;
}

export function normalizeRoute(route: string): string {
  return route.length > 1 ? route.replace(/\/+$/, '') || '/' : route;
}

function splitEndpoint(value: string): { method: string; path: string } {
  const space = value.indexOf(' ');
  return space === -1
    ? { method: '*', path: value }
    : { method: value.slice(0, space).toUpperCase(), path: value.slice(space + 1) };
}

/** Pattern "GET /api/x*" against an evidence endpoint "GET /api/x". A pattern without a method matches any. */
export function endpointMatch(pattern: string, endpoint: string): boolean {
  const p = splitEndpoint(pattern.trim());
  const e = splitEndpoint(endpoint);
  if (p.method !== '*' && p.method !== e.method) return false;
  return globMatch(p.path, e.path);
}

export function endpointSpecificity(pattern: string): number {
  return specificity(splitEndpoint(pattern.trim()).path);
}

function cleanSource(file: string): string {
  return file.replace(/^\.?\//, '');
}

/** Matches a stack-frame file against a glob, also at any directory depth ("src/**" matches "app/src/a.ts"). */
export function sourceMatch(pattern: string, file: string): boolean {
  const glob = cleanSource(pattern);
  let candidate = cleanSource(file);
  for (;;) {
    if (globMatch(glob, candidate)) return true;
    const slash = candidate.indexOf('/');
    if (slash === -1) return false;
    candidate = candidate.slice(slash + 1);
  }
}
