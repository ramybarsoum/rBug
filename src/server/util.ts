export const TIERS = ['P0', 'P1', 'P2', 'P3'] as const;
export type Tier = (typeof TIERS)[number];

/** Linear priority: 1 = Urgent, 2 = High, 3 = Medium, 4 = Low. */
export const TIER_PRIORITY: Record<Tier, number> = { P0: 1, P1: 2, P2: 3, P3: 4 };
export const TIER_EMOJI: Record<Tier, string> = { P0: '🔴', P1: '🟠', P2: '🟡', P3: '🟢' };

const EXTERNAL_TIMEOUT_MS = 10_000;

export function timeoutSignal(): AbortSignal {
  return AbortSignal.timeout(EXTERNAL_TIMEOUT_MS);
}

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

export function b64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function truncate(text: string | null | undefined, max = 500): string {
  if (!text) return '';
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

export function routeOnly(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).pathname;
  } catch {
    return truncate(url, 120);
  }
}

export function slackEscape(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function isAbortLike(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'name' in err &&
    (err.name === 'AbortError' || err.name === 'TimeoutError')
  );
}

/** A message that is safe to return to the browser: no URLs, no provider payloads. */
export function externalErrorMessage(err: unknown): string {
  if (isAbortLike(err)) return 'request timed out';
  if (err instanceof Error) return err.message.replace(/https?:\/\/\S+/g, '[redacted-url]');
  return 'unknown';
}

export interface Logger {
  warn(event: string, details?: Record<string, unknown>): void;
  error(event: string, details?: Record<string, unknown>): void;
}

export const consoleLogger: Logger = {
  warn: (event, details) => console.warn(`[rbug] ${event}`, details ?? ''),
  error: (event, details) => console.error(`[rbug] ${event}`, details ?? ''),
};

export async function hmacHex(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(message)));
  return [...sig].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
