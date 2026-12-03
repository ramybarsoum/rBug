import { normalizeFrameFile, normalizePath, pathWordSet } from '../shared/normalize.js';

export interface EvidenceFrame {
  file: string;
  line: number;
}

export type EvidenceEvent =
  | { type: 'navigation'; offset_ms: number; route: string }
  | { type: 'request'; offset_ms: number; method: string; endpoint: string; status: number; duration_ms: number }
  | { type: 'error'; offset_ms: number; message_hash: string; frames: EvidenceFrame[] }
  | { type: 'interaction'; offset_ms: number; kind: 'click' | 'input' | 'scroll'; count: number };

/** What the widget sends: a rolling window of events, oldest first, offsets relative to the report. */
export interface Evidence {
  version: 1;
  window_ms: number;
  events: EvidenceEvent[];
}

export interface EvidenceLimits {
  windowMs: number;
  maxEvents: number;
  /** Path words allowed in routes and endpoints. Set from the ownership registry; others become ":id". */
  pathWords?: string[];
}

export const DEFAULT_EVIDENCE_LIMITS: EvidenceLimits = { windowMs: 60_000, maxEvents: 200 };
export const MAX_FRAMES = 5;
const MAX_TEXT = 300;
const KINDS = ['click', 'input', 'scroll'] as const;

type Obj = Record<string, unknown>;
type Parsed = { ok: true; evidence: Evidence } | { ok: false; error: string };

function isObj(value: unknown): value is Obj {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function int(value: unknown, min: number, max: number): value is number {
  return Number.isInteger(value) && (value as number) >= min && (value as number) <= max;
}

function exactKeys(obj: Obj, keys: readonly string[]): boolean {
  const own = Object.keys(obj);
  return own.length === keys.length && keys.every((k) => Object.hasOwn(obj, k));
}

function safeText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_TEXT && !/[\s?#]/.test(value);
}

const BAD = (what: string): Parsed => ({ ok: false, error: `evidence invalid: ${what}` });

/**
 * Strict validation. Unknown fields are rejected, limits match the client, and paths are normalized
 * again so a modified client cannot smuggle identifiers through.
 */
export function parseEvidence(value: unknown, limits: EvidenceLimits = DEFAULT_EVIDENCE_LIMITS): Parsed {
  if (!isObj(value) || !exactKeys(value, ['version', 'window_ms', 'events'])) return BAD('unexpected shape');
  if (value.version !== 1) return BAD('version must be 1');
  if (!int(value.window_ms, 1, limits.windowMs)) return BAD('window_ms out of range');
  if (!Array.isArray(value.events) || value.events.length > limits.maxEvents) {
    return BAD(`at most ${limits.maxEvents} events`);
  }
  const windowMs = value.window_ms;
  const words = pathWordSet(limits.pathWords);
  const events: EvidenceEvent[] = [];
  for (const raw of value.events) {
    if (!isObj(raw) || !int(raw.offset_ms, -windowMs, 0)) return BAD('event offset out of range');
    const offset_ms = raw.offset_ms;
    switch (raw.type) {
      case 'navigation': {
        if (!exactKeys(raw, ['type', 'offset_ms', 'route']) || !safeText(raw.route) || !raw.route.startsWith('/')) {
          return BAD('navigation event');
        }
        events.push({ type: 'navigation', offset_ms, route: normalizePath(raw.route, words) });
        break;
      }
      case 'request': {
        if (
          !exactKeys(raw, ['type', 'offset_ms', 'method', 'endpoint', 'status', 'duration_ms']) ||
          typeof raw.method !== 'string' || !/^[A-Z]{3,7}$/.test(raw.method) ||
          !safeText(raw.endpoint) ||
          !int(raw.status, 0, 599) || !int(raw.duration_ms, 0, 3_600_000)
        ) {
          return BAD('request event');
        }
        const endpoint = raw.endpoint.startsWith('/')
          ? normalizePath(raw.endpoint, words)
          : /^[a-z0-9.-]+(?::\d{1,5})?$/i.test(raw.endpoint) ? raw.endpoint.toLowerCase() : null;
        if (!endpoint) return BAD('request endpoint');
        events.push({ type: 'request', offset_ms, method: raw.method, endpoint, status: raw.status, duration_ms: raw.duration_ms });
        break;
      }
      case 'error': {
        if (
          !exactKeys(raw, ['type', 'offset_ms', 'message_hash', 'frames']) ||
          typeof raw.message_hash !== 'string' || !/^[a-f0-9]{8,64}$/.test(raw.message_hash) ||
          !Array.isArray(raw.frames) || raw.frames.length > MAX_FRAMES
        ) {
          return BAD('error event');
        }
        const frames: EvidenceFrame[] = [];
        for (const f of raw.frames) {
          if (!isObj(f) || !exactKeys(f, ['file', 'line']) || typeof f.file !== 'string' || !int(f.line, 0, 10_000_000)) {
            return BAD('error frame');
          }
          const file = normalizeFrameFile(f.file);
          if (!file) return BAD('error frame file');
          frames.push({ file, line: f.line });
        }
        events.push({ type: 'error', offset_ms, message_hash: raw.message_hash, frames });
        break;
      }
      case 'interaction': {
        if (
          !exactKeys(raw, ['type', 'offset_ms', 'kind', 'count']) ||
          !(KINDS as readonly unknown[]).includes(raw.kind) || !int(raw.count, 1, 10_000)
        ) {
          return BAD('interaction event');
        }
        events.push({ type: 'interaction', offset_ms, kind: raw.kind as (typeof KINDS)[number], count: raw.count });
        break;
      }
      default:
        return BAD('unknown event type');
    }
  }
  events.sort((a, b) => a.offset_ms - b.offset_ms);
  return { ok: true, evidence: { version: 1, window_ms: windowMs, events } };
}

export interface FailedRequest {
  method: string;
  endpoint: string;
  status: number;
  duration_ms: number;
}

export interface EvidenceSummary {
  /** The last page the reporter navigated to inside the window, if any. */
  route: string | null;
  failedRequests: FailedRequest[];
  errors: Array<{ message_hash: string; frames: EvidenceFrame[] }>;
  allRequestsOk: boolean;
  requestCount: number;
}

/** A request failed when it got no response or an HTTP error status. */
export function isFailedRequest(status: number): boolean {
  return status === 0 || status >= 400;
}

export function summarizeEvidence(evidence: Evidence): EvidenceSummary {
  let route: string | null = null;
  const failedRequests: FailedRequest[] = [];
  const errors: EvidenceSummary['errors'] = [];
  let requestCount = 0;
  for (const e of evidence.events) {
    if (e.type === 'navigation') route = e.route;
    else if (e.type === 'request') {
      requestCount++;
      if (isFailedRequest(e.status)) {
        failedRequests.push({ method: e.method, endpoint: e.endpoint, status: e.status, duration_ms: e.duration_ms });
      }
    } else if (e.type === 'error') errors.push({ message_hash: e.message_hash, frames: e.frames });
  }
  return { route, failedRequests, errors, allRequestsOk: failedRequests.length === 0, requestCount };
}

function requestLine(r: { method: string; endpoint: string; status: number; duration_ms: number }): string {
  const status = r.status === 0 ? 'no response' : String(r.status);
  const failed = isFailedRequest(r.status) ? ' FAILED' : '';
  return `${r.method} ${r.endpoint} → ${status}${failed} (${r.duration_ms} ms)`;
}

function errorLine(e: { message_hash: string; frames: EvidenceFrame[] }): string {
  const top = e.frames[0];
  return `JS error${top ? ` in ${top.file}:${top.line}` : ''} (ref ${e.message_hash.slice(0, 8)})`;
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

export const FULL_STEPS_NOTE = 'full steps in Linear';
export const FAILED_PREFIX = 'Failed: ';

/**
 * The timeline is always chronological, oldest first, ending with "Reported". Failing steps are marked
 * "FAILED". When anything failed, a first line "Failed: GET /x → 500 (x2)" summarizes the failures, and
 * renderers show it above the numbered steps. Interactions collapse to one line such as "3 clicks, 1 scroll".
 * With maxLines, the list is cut and ends with "full steps in Linear".
 */
export function formatSteps(evidence: Evidence, options: { maxLines?: number } = {}): string[] {
  if (evidence.events.length === 0) return [];
  const failures = new Map<string, number>();
  const timeline: string[] = [];
  const counts = { click: 0, input: 0, scroll: 0 };
  let interactionAt = -1;
  for (const e of evidence.events) {
    if (e.type === 'navigation') timeline.push(`Opened ${e.route}`);
    else if (e.type === 'request') {
      timeline.push(requestLine(e));
      if (isFailedRequest(e.status)) {
        const key = `${e.method} ${e.endpoint} → ${e.status === 0 ? 'no response' : e.status}`;
        failures.set(key, (failures.get(key) ?? 0) + 1);
      }
    } else if (e.type === 'error') {
      const line = errorLine(e);
      timeline.push(line);
      failures.set(line, (failures.get(line) ?? 0) + 1);
    } else {
      counts[e.kind] += e.count;
      if (interactionAt === -1) {
        interactionAt = timeline.length;
        timeline.push('');
      }
    }
  }
  if (interactionAt !== -1) {
    const parts = (['click', 'input', 'scroll'] as const)
      .filter((k) => counts[k] > 0)
      .map((k) => plural(counts[k], k));
    timeline[interactionAt] = parts.join(', ');
  }
  const summary = failures.size
    ? [`${FAILED_PREFIX}${[...failures].map(([k, n]) => (n > 1 ? `${k} (x${n})` : k)).join('; ')}`]
    : [];
  const lines = [...summary, ...timeline, 'Reported'];
  const max = options.maxLines;
  if (max !== undefined && lines.length > max) return [...lines.slice(0, max), FULL_STEPS_NOTE];
  return lines;
}
