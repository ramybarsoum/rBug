import type { Evidence, EvidenceEvent } from '../server/evidence.js';
import {
  hashMessage, normalizeEndpoint, normalizeFrameFile, normalizeRoute, parseFrames, pathWordSet,
} from '../shared/normalize.js';

export { normalizeEndpoint, normalizePath } from '../shared/normalize.js';

export interface CollectorOptions {
  windowMs?: number;
  maxEvents?: number;
  now?: () => number;
}

type Body =
  | { type: 'navigation'; route: string }
  | { type: 'request'; method: string; endpoint: string; status: number; duration_ms: number }
  | { type: 'error'; message_hash: string; frames: Array<{ file: string; line: number }> }
  | { type: 'interaction'; kind: 'click' | 'input' | 'scroll'; count: number; start: number };

interface Stored {
  at: number;
  body: Body;
}

export type InteractionToken = Stored;

const BUCKET_MS = 2_000;

/**
 * The rolling window, with no DOM access. Keeps at most maxEvents events from the last windowMs and
 * collapses interactions into one event per kind per 2 s bucket. Stores no element text, no queries,
 * no bodies and no ids.
 */
export function createCollector(options: CollectorOptions = {}) {
  const windowMs = options.windowMs ?? 60_000;
  const maxEvents = options.maxEvents ?? 200;
  const now = options.now ?? (() => Date.now());
  let events: Stored[] = [];
  let lastRoute: string | null = null;

  function trim() {
    const cutoff = now() - windowMs;
    events = events.filter((e) => e.at >= cutoff);
    if (events.length > maxEvents) events = events.slice(events.length - maxEvents);
  }

  function push(body: Body): Stored {
    const stored = { at: now(), body };
    events.push(stored);
    trim();
    return stored;
  }

  return {
    windowMs,
    navigation(route: string) {
      if (route === lastRoute) return;
      lastRoute = route;
      push({ type: 'navigation', route });
    },
    request(method: string, endpoint: string, status: number, durationMs: number) {
      push({ type: 'request', method, endpoint, status, duration_ms: Math.max(0, Math.round(durationMs)) });
    },
    error(messageHash: string, frames: Array<{ file: string; line: number }>) {
      push({ type: 'error', message_hash: messageHash, frames: frames.slice(0, 5) });
    },
    /** Counts an interaction in the current 2 s bucket. The returned token can be retracted. */
    interaction(kind: 'click' | 'input' | 'scroll'): InteractionToken {
      const t = now();
      for (let i = events.length - 1; i >= 0; i--) {
        const e = events[i]!;
        if (t - e.at >= BUCKET_MS) break;
        if (e.body.type === 'interaction' && e.body.kind === kind && t - e.body.start < BUCKET_MS) {
          e.body.count++;
          return e;
        }
      }
      return push({ type: 'interaction', kind, count: 1, start: t });
    },
    /** Removes one counted interaction, and its event if nothing else is in the bucket. */
    retract(token: InteractionToken) {
      if (token.body.type !== 'interaction') return;
      token.body.count--;
      if (token.body.count <= 0) events = events.filter((e) => e !== token);
    },
    currentRoute: () => lastRoute,
    snapshot(currentRoute?: string | null): Evidence {
      trim();
      const t = now();
      const out: EvidenceEvent[] = events.map(({ at, body }) => {
        const offset_ms = Math.min(0, Math.max(-windowMs, Math.round(at - t)));
        if (body.type === 'interaction') {
          return { type: 'interaction', offset_ms, kind: body.kind, count: body.count };
        }
        return { ...body, offset_ms } as EvidenceEvent;
      });
      const route = currentRoute ?? lastRoute;
      // The page may have been open longer than the window. Keep "Opened <route>" as the first line.
      if (route && !out.some((e) => e.type === 'navigation')) {
        out.unshift({ type: 'navigation', offset_ms: -windowMs, route });
      }
      return { version: 1, window_ms: windowMs, events: out.slice(-maxEvents) };
    },
    clear() {
      events = [];
    },
  };
}

// ---- Pure helpers for hosts that build evidence themselves. No window, no events, no globals. ----

/** The hash and frames the collector records for a thrown value. Not an Error: nothing to read but the kind. */
function errorParts(error: unknown): { message_hash: string; frames: Array<{ file: string; line: number }> } {
  return error instanceof Error
    ? { message_hash: hashMessage(error.message), frames: parseFrames(error.stack) }
    : { message_hash: hashMessage('unhandled rejection'), frames: [] };
}

export type ErrorEvidenceEvent = Extract<EvidenceEvent, { type: 'error' }>;

/**
 * The evidence event for an error, exactly as the collector would record it: a hash of the message
 * (digits masked, the message itself never kept), and up to 5 frames as file and line with origin, query,
 * bundler prefix and content hash removed. Nothing else is read from the error. A value that is not an
 * Error gets the same hash the collector gives an unhandled rejection and no frames.
 *
 * It has no side effects: it does not touch the window, dispatch events or install anything, so it is
 * safe to call from your own crash handler without other error listeners seeing anything.
 *
 * `offsetMs` is how long before the report the error happened. Zero or negative, default 0.
 */
export function evidenceFromError(error: unknown, options: { offsetMs?: number } = {}): ErrorEvidenceEvent {
  const offset = Math.round(options.offsetMs ?? 0);
  return { type: 'error', offset_ms: Number.isFinite(offset) ? Math.min(0, offset) : 0, ...errorParts(error) };
}

/**
 * Evidence for a report that is only about one error, such as an automatic crash report: the page the
 * error happened on, then the error. Send it as `evidence` when the steps feature is on.
 * `route` is a pathname. Ids in it are masked, and with `pathWords` (from GET /config) unknown words too.
 */
export function crashEvidence(
  error: unknown,
  options: { route: string; windowMs?: number; offsetMs?: number; pathWords?: string[] },
): Evidence {
  const windowMs = options.windowMs ?? 60_000;
  const route = normalizeRoute(options.route, 'http://localhost', pathWordSet(options.pathWords)) ?? '/';
  const event = evidenceFromError(error, { offsetMs: Math.max(options.offsetMs ?? 0, -windowMs) });
  return { version: 1, window_ms: windowMs, events: [{ type: 'navigation', offset_ms: -windowMs, route }, event] };
}

export { hashMessage, parseFrames } from '../shared/normalize.js';

// ---- Browser instrumentation: fetch and XMLHttpRequest are patched once, on one shared guard. ----

type RequestListener = (method: string, url: string, status: number, durationMs: number) => void;

interface Install {
  listeners: Set<RequestListener>;
  /** Undoes our patches if nothing else wrapped them since. Null while another wrapper sits on top. */
  restore: (() => void) | null;
  patched: boolean;
}

const GUARD = Symbol.for('rbug.evidence.install');
const XHR_INFO = Symbol('rbug-xhr');

function state(): Install {
  const root = globalThis as unknown as Record<symbol, Install | undefined>;
  return (root[GUARD] ??= { listeners: new Set(), restore: null, patched: false });
}

function isAbort(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { name?: string }).name === 'AbortError';
}

function install(st: Install) {
  if (st.patched) return;
  const win = window as Window & typeof globalThis;
  const originalFetch = win.fetch;
  // With no listeners the wrapper is a plain pass-through, so it is harmless if another library wrapped it.
  const patchedFetch: typeof fetch = function (this: unknown, input: RequestInfo | URL, init?: RequestInit) {
    if (st.listeners.size === 0) return originalFetch.call(this, input, init);
    const started = performance.now();
    const isRequest = typeof Request !== 'undefined' && input instanceof Request;
    const method = init?.method ?? (isRequest ? input.method : 'GET');
    const url = isRequest ? input.url : String(input);
    const report = (status: number) => {
      const elapsed = performance.now() - started;
      for (const l of st.listeners) l(method, url, status, elapsed);
    };
    const result = originalFetch.call(this, input, init);
    // A cancelled request is not a failure. Status 0 is kept for real network errors only.
    // controller.abort(reason) rejects with the reason, not an AbortError, so the request's own signal is
    // checked as well. A timeout (AbortSignal.timeout) is a real failure and is still recorded.
    const signal = init?.signal ?? (isRequest ? input.signal : undefined);
    const cancelled = (error: unknown) =>
      isAbort(error) || (!!signal?.aborted && (signal.reason as { name?: string } | undefined)?.name !== 'TimeoutError');
    result.then((res) => report(res.status), (error) => { if (!cancelled(error)) report(0); });
    return result;
  };
  win.fetch = patchedFetch;

  const proto = XMLHttpRequest.prototype;
  const originalOpen = proto.open;
  const originalSend = proto.send;
  const patchedOpen = function (this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]) {
    (this as unknown as Record<symbol, unknown>)[XHR_INFO] = { method, url: String(url) };
    return (originalOpen as (...a: unknown[]) => void).call(this, method, url, ...rest);
  } as typeof proto.open;
  const patchedSend = function (this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null) {
    const info = (this as unknown as Record<symbol, { method: string; url: string } | undefined>)[XHR_INFO];
    if (info && st.listeners.size > 0) {
      const started = performance.now();
      let aborted = false;
      this.addEventListener('abort', () => { aborted = true; }, { once: true });
      this.addEventListener('loadend', () => {
        if (aborted) return;
        const elapsed = performance.now() - started;
        for (const l of st.listeners) l(info.method, info.url, this.status, elapsed);
      }, { once: true });
    }
    return originalSend.call(this, body);
  };
  proto.open = patchedOpen;
  proto.send = patchedSend;
  st.patched = true;
  st.restore = () => {
    // Only undo what is still ours. If a later wrapper (error tracking, analytics) sits on top, restoring
    // would remove it, so leave the chain alone. Our wrappers stay installed and inert, and are reused.
    if (win.fetch !== patchedFetch || proto.open !== patchedOpen || proto.send !== patchedSend) return;
    win.fetch = originalFetch;
    proto.open = originalOpen;
    proto.send = originalSend;
    st.patched = false;
    st.restore = null;
  };
}

function subscribe(listener: RequestListener): () => void {
  const st = state();
  st.listeners.add(listener);
  install(st);
  return () => {
    st.listeners.delete(listener);
    if (st.listeners.size === 0) st.restore?.();
  };
}

export interface EvidenceCapture {
  snapshot(): Evidence;
  /** Call as the report opens. Drops interactions from the last 1.5 s that targeted the rBug widget. */
  markOpened(trigger?: Element | null): void;
  clear(): void;
  stop(): void;
}

export interface StartEvidenceOptions extends CollectorOptions {
  /** Path of the rBug endpoint, for example /api/bug-report. Requests to it are not recorded. */
  ignorePath?: string;
  /** Path words allowed in routes and endpoints, from GET /config. Other words become ":id". */
  pathWords?: string[];
}

const WIDGET = '[data-rbug-slot],[data-rbug-overlay],[data-rbug-trigger]';
const OPENING_MS = 1_500;

/** Starts recording in the browser. Everything it installs is removed by stop(). */
export function startEvidence(options: StartEvidenceOptions = {}): EvidenceCapture {
  const collector = createCollector(options);
  const origin = location.origin;
  const words = pathWordSet(options.pathWords);
  const ignore = (() => {
    try {
      return options.ignorePath ? new URL(options.ignorePath, origin).pathname.replace(/\/+$/, '') : null;
    } catch {
      return null;
    }
  })();
  // rBug's own requests are recognized on the raw path, before ids and unknown words are masked.
  const isOwn = (url: string) => {
    if (!ignore) return false;
    try {
      const parsed = new URL(url, origin);
      return parsed.origin === origin && (parsed.pathname === ignore || parsed.pathname.startsWith(`${ignore}/`));
    } catch {
      return false;
    }
  };
  const recent: Array<{ at: number; target: Element | null; token: InteractionToken }> = [];

  const syncRoute = () => {
    const route = normalizeRoute(location.pathname, origin, words);
    if (route) collector.navigation(route);
  };
  syncRoute();

  const unsubscribe = subscribe((method, url, status, ms) => {
    if (isOwn(url)) return;
    const request = normalizeEndpoint(method, url, origin, words);
    if (!request) return;
    syncRoute();
    collector.request(request.method, request.endpoint, status, ms);
  });

  const interaction = (kind: 'click' | 'input' | 'scroll') => (event: Event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest(WIDGET)) return;
    syncRoute();
    const token = collector.interaction(kind);
    recent.push({ at: performance.now(), target, token });
    if (recent.length > 20) recent.shift();
  };
  const onClick = interaction('click');
  const onInput = interaction('input');
  const onScroll = interaction('scroll');
  const onPop = () => syncRoute();
  const onError = (event: ErrorEvent) => {
    if (!(event instanceof ErrorEvent)) return;
    // For a thrown Error use its own message, as evidenceFromError does. The event's message carries a
    // browser prefix such as "Uncaught Error: ".
    let { message_hash, frames } = event.error instanceof Error
      ? errorParts(event.error)
      : { message_hash: hashMessage(event.message || 'error'), frames: [] as Array<{ file: string; line: number }> };
    if (frames.length === 0 && event.filename) {
      const file = normalizeFrameFile(event.filename);
      if (file) frames = [{ file, line: event.lineno || 0 }];
    }
    syncRoute();
    collector.error(message_hash, frames);
  };
  const onRejection = (event: PromiseRejectionEvent) => {
    syncRoute();
    const { message_hash, frames } = errorParts(event.reason);
    collector.error(message_hash, frames);
  };

  document.addEventListener('click', onClick, { capture: true, passive: true });
  document.addEventListener('input', onInput, { capture: true, passive: true });
  document.addEventListener('scroll', onScroll, { capture: true, passive: true });
  window.addEventListener('popstate', onPop);
  window.addEventListener('hashchange', onPop);
  window.addEventListener('error', onError);
  window.addEventListener('unhandledrejection', onRejection);

  return {
    snapshot() {
      syncRoute();
      return collector.snapshot(collector.currentRoute());
    },
    markOpened(trigger) {
      const cutoff = performance.now() - OPENING_MS;
      for (const entry of recent) {
        if (entry.at >= cutoff && trigger && entry.target && trigger.contains(entry.target)) {
          collector.retract(entry.token);
          entry.at = -Infinity;
        }
      }
    },
    clear() {
      collector.clear();
      recent.length = 0;
    },
    stop() {
      unsubscribe();
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('input', onInput, true);
      document.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('popstate', onPop);
      window.removeEventListener('hashchange', onPop);
      window.removeEventListener('error', onError);
      window.removeEventListener('unhandledrejection', onRejection);
    },
  };
}
