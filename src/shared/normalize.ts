/**
 * Pure helpers that keep identifiers out of captured paths. Used by the browser collector and
 * again by the server, so a modified client cannot send raw ids.
 */
const NUMERIC = /^\d+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LONG_HEX = /^[0-9a-f]{16,}$/i;
const BASE64ISH = /^[A-Za-z0-9+_=-]{24,}$/;

export const ID_PLACEHOLDER = ':id';

function isIdSegment(segment: string): boolean {
  return (
    NUMERIC.test(segment) ||
    UUID.test(segment) ||
    LONG_HEX.test(segment) ||
    BASE64ISH.test(segment) ||
    // Emails and percent-encoded values in a path are data, not structure.
    segment.includes('@') ||
    segment.includes('%')
  );
}

/** Replaces id-like path segments with ":id". Input must be a pathname with no query or fragment. */
export function normalizePath(path: string): string {
  const out = path
    .split('/')
    .map((segment) => (segment && isIdSegment(segment) ? ID_PLACEHOLDER : segment))
    .join('/');
  return out.startsWith('/') ? out : `/${out}`;
}

export interface NormalizedEndpoint {
  method: string;
  /** A normalized same-origin path, or only the host for cross-origin requests. */
  endpoint: string;
}

/**
 * "GET /api/items/123?x=1" on the same origin becomes { GET, /api/items/:id }.
 * Cross-origin requests keep only the host. Non-http(s) URLs return null.
 */
export function normalizeEndpoint(
  method: string,
  url: string,
  pageOrigin: string,
): NormalizedEndpoint | null {
  let parsed: URL;
  try {
    parsed = new URL(url, pageOrigin);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const verb = (method || 'GET').toUpperCase();
  if (parsed.origin !== pageOrigin) return { method: verb, endpoint: parsed.host.toLowerCase() };
  return { method: verb, endpoint: normalizePath(parsed.pathname) };
}

/** A page route: pathname only, ids replaced. Returns null for anything that is not a URL or path. */
export function normalizeRoute(urlOrPath: string, pageOrigin = 'http://localhost'): string | null {
  try {
    const parsed = new URL(urlOrPath, pageOrigin);
    return normalizePath(parsed.pathname);
  } catch {
    return null;
  }
}

/** Turns a stack-frame URL into a repo-like path: no origin, query, fragment or bundler prefix. */
export function normalizeFrameFile(raw: string): string | null {
  let file = raw.split(/[?#]/)[0] ?? '';
  file = file
    .replace(/^webpack-internal:\/\/\/(?:\([^)]*\)\/)?/, '')
    .replace(/^webpack:\/\/[^/]*\//, '')
    .replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '')
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+/, '');
  if (!file || /\s/.test(file) || file.length > 200) return null;
  return normalizePath(file).slice(1);
}

const FRAME = /\(?([^\s()]+?):(\d+):\d+\)?$/;

/** At most `max` frames as file and line. No function names, no messages. */
export function parseFrames(stack: string | undefined, max = 5): Array<{ file: string; line: number }> {
  const frames: Array<{ file: string; line: number }> = [];
  for (const row of (stack ?? '').split('\n')) {
    if (frames.length >= max) break;
    const match = FRAME.exec(row.trim());
    if (!match || row.includes('<anonymous>')) continue;
    // Safari and Firefox write "name@https://..."; drop the function name.
    const file = normalizeFrameFile(match[1]!.replace(/^.*?@(?=[a-z][a-z0-9+.-]*:\/\/|\/)/i, ''));
    if (!file || file.includes('node_modules')) continue;
    frames.push({ file, line: Number(match[2]) });
  }
  return frames;
}

/** Stable short hash of an error message with digits masked. The message itself never leaves the browser. */
export function hashMessage(message: string): string {
  const text = message.replace(/\d+/g, '#');
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    a = Math.imul(a ^ code, 0x01000193) >>> 0;
    b = Math.imul(b + code, 0x85ebca6b) >>> 0;
    b ^= b >>> 13;
  }
  return a.toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0');
}
