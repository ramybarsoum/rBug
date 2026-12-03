/**
 * Pure helpers that keep identifiers out of captured paths. Used by the browser collector and
 * again by the server, so a modified client cannot send raw ids.
 */
const NUMERIC = /^\d+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LONG_HEX = /^[0-9a-f]{16,}$/i;
const BASE64ISH = /^[A-Za-z0-9+_=-]{24,}$/;

export const ID_PLACEHOLDER = ':id';

/** A Next.js parallel route slot such as "@modal". Not an email, and never a value. */
const SLOT = /^@[A-Za-z][A-Za-z0-9_-]*$/;

function isLooseIdSegment(segment: string): boolean {
  return (
    NUMERIC.test(segment) ||
    UUID.test(segment) ||
    LONG_HEX.test(segment) ||
    BASE64ISH.test(segment) ||
    // Emails and percent-encoded values in a path are data, not structure.
    (segment.includes('@') && !SLOT.test(segment)) ||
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
/** Build prefixes in front of the source path: Next.js chunk URLs and server output folders. */
const BUILD_PREFIX = /^(?:\.?next\/(?:static\/chunks|server)\/|_next\/(?:static\/chunks|server)\/)/;
/** Content hash in a built file name: "page-abc123.js", "page-0123456789abcdef.js", "chunk.9f8e7d6c5b.js". */
const FILE_HASH = /(?:-(?=[a-z0-9]*\d)[a-z0-9]{6,}|-[a-f0-9]{8,}|\.[a-f0-9]{8,})(?=\.[a-z0-9]+$)/i;

/**
 * Turns a stack-frame location into a repo-like path: no origin, query, fragment, bundler prefix, build
 * folder or content hash. Next.js route groups "(group)", parallel slots "@slot" and dynamic segments
 * "[id]" and "[...slug]" are kept as written. Those are folder names, and a value for a dynamic segment
 * never appears in a file path.
 */
export function normalizeFrameFile(raw: string): string | null {
  let file = raw.split(/[?#]/)[0] ?? '';
  file = file
    .replace(/^webpack-internal:\/\/\/(?:\([^)]*\)\/)?/, '')
    .replace(/^webpack:\/\/[^/]*\//, '')
    .replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '')
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+/, '')
    .replace(BUILD_PREFIX, '')
    .replace(FILE_HASH, '');
  if (!file || /\s/.test(file) || file.length > 200) return null;
  return normalizeFramePath(file).slice(1);
}

const LINE_COL = /:(\d+):\d+\)?$/;

/** The location part of one stack row: V8 "at fn (loc:1:2)" and "at loc:1:2", Firefox and Safari "fn@loc:1:2". */
function frameLocation(row: string): { location: string; line: number } | null {
  const m = LINE_COL.exec(row);
  if (!m || row.includes('<anonymous>')) return null;
  let location = row.slice(0, m.index);
  // Group folders such as "(protected)" are never preceded by a space, so " (" marks the call site.
  const paren = location.lastIndexOf(' (');
  if (paren !== -1) location = location.slice(paren + 2);
  else location = location.replace(/^at\s+/, '').replace(/^.*?@(?=[a-z][a-z0-9+.-]*:\/\/|\/)/i, '');
  return { location: location.trim(), line: Number(m[1]) };
}

/** At most `max` frames as file and line. No function names, no messages. */
export function parseFrames(stack: string | undefined, max = 5): Array<{ file: string; line: number }> {
  const frames: Array<{ file: string; line: number }> = [];
  for (const row of (stack ?? '').split('\n')) {
    if (frames.length >= max) break;
    const parsed = frameLocation(row.trim());
    if (!parsed) continue;
    const file = normalizeFrameFile(parsed.location);
    if (!file || file.includes('node_modules')) continue;
    frames.push({ file, line: parsed.line });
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
