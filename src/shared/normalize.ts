/**
 * Pure helpers that keep identifiers out of captured paths. Used by the browser collector and
 * again by the server, so a modified client cannot send raw ids.
 */
const NUMERIC = /^\d+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LONG_HEX = /^[0-9a-f]{16,}$/i;
const BASE64ISH = /^[A-Za-z0-9+_=-]{24,}$/;

export const ID_PLACEHOLDER = ':id';

function isLooseIdSegment(segment: string): boolean {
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

/** Words an app route can be made of, such as "orders" or "order-history". */
const WORD = /^[a-z]+(?:-[a-z]+)*$/i;
const VERSION = /^v\d{1,2}$/i;

export interface PathWords {
  /** Path segments kept exactly as written (lowercase). */
  literals: ReadonlySet<string>;
  /** Partial-wildcard segments such as "order*". A segment that matches one and has no digit is kept. */
  patterns: readonly RegExp[];
}

/**
 * Builds the allowlist from the strings routeWords() produces: literal segments, and segments that
 * contain "*" or "?" as patterns.
 */
export function pathWordSet(words: readonly string[] | undefined): PathWords | undefined {
  if (!words) return undefined;
  const literals = new Set<string>();
  const patterns: RegExp[] = [];
  for (const raw of words) {
    const word = raw.toLowerCase();
    if (/[*?]/.test(word)) {
      const body = [...word].map((ch) => (ch === '*' ? '.*' : ch === '?' ? '.' : ch.replace(/[.+^${}()|[\]\\]/g, '\\$&'))).join('');
      patterns.push(new RegExp(`^${body}$`));
    } else literals.add(word);
  }
  return { literals, patterns };
}

/**
 * Keeps a segment only when it is plainly a word: letters and hyphens, or a version such as v2. Anything
 * with a digit, a dot, an underscore, an @ or any other character becomes ":id", so identifiers of any
 * shape ("MRN00123456", "order-98765", "123.pdf", tokens) are removed. Without a registry, a name-like
 * slug such as "john-smith" is a word and survives. With an allowlist (from the ownership registry's
 * globs) only these survive: a literal glob segment exactly as written, and a segment that matches a
 * partial-wildcard glob segment ("orders" for "order*") and contains no digit. Everything else, names
 * and slugs included, is replaced. Input must be a pathname with no query or fragment.
 */
export function normalizePath(path: string, words?: PathWords): string {
  const out = path
    .split('/')
    .map((segment) => {
      if (!segment || segment === ID_PLACEHOLDER || VERSION.test(segment)) return segment;
      const lower = segment.toLowerCase();
      if (words) {
        if (words.literals.has(lower)) return segment;
        if (!/\d/.test(segment) && !isLooseIdSegment(segment) && words.patterns.some((p) => p.test(lower))) return segment;
        return ID_PLACEHOLDER;
      }
      return isLooseIdSegment(segment) || !WORD.test(segment) ? ID_PLACEHOLDER : segment;
    })
    .join('/');
  return out.startsWith('/') ? out : `/${out}`;
}

/** File paths from stack frames keep dots and underscores, and only lose id-like segments. */
function normalizeFramePath(path: string): string {
  const out = path.split('/').map((s) => (s && isLooseIdSegment(s) ? ID_PLACEHOLDER : s)).join('/');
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
  words?: PathWords,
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
  return { method: verb, endpoint: normalizePath(parsed.pathname, words) };
}

/** A page route: pathname only, ids replaced. Returns null for anything that is not a URL or path. */
export function normalizeRoute(urlOrPath: string, pageOrigin = 'http://localhost', words?: PathWords): string | null {
  try {
    const parsed = new URL(urlOrPath, pageOrigin);
    return normalizePath(parsed.pathname, words);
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
  return normalizeFramePath(file).slice(1);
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
