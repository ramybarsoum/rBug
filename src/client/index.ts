import type { BugAppClientConfig, BugReportBody, BugReportResult } from '../server/index.js';

export type { BugAppClientConfig, BugReportBody, BugReportResult };
export type ReportScreenshot = NonNullable<BugReportBody['screenshots']>[number];

export interface RBugClientOptions {
  endpoint?: string;
  headers?: () => HeadersInit | Promise<HeadersInit>;
  credentials?: RequestCredentials;
  fetch?: typeof fetch;
}

export class RBugRequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'RBugRequestError';
  }
}

export function createRBugClient({
  endpoint = '/api/bug-report',
  headers,
  credentials = 'same-origin',
  fetch: fetcher = (input, init) => globalThis.fetch(input, init),
}: RBugClientOptions = {}) {
  const base = endpoint.replace(/\/+$/, '');

  async function request(path: string, status: number, body?: object, signal?: AbortSignal) {
    const requestHeaders = new Headers(await headers?.());
    if (body) requestHeaders.set('Content-Type', 'application/json');
    const response = await fetcher(base + path, {
      method: body ? 'POST' : 'GET',
      headers: requestHeaders,
      credentials,
      body: body ? JSON.stringify(body) : undefined,
      signal,
    });
    const result = await response.json().catch(() => null);
    if (response.status !== status || !result || typeof result !== 'object') {
      const fallback = path ? 'Could not load rBug settings.' : 'Could not send report. Try again.';
      throw new RBugRequestError(typeof result?.error === 'string' ? result.error : fallback, response.status);
    }
    return result;
  }

  return {
    async getConfig(signal?: AbortSignal): Promise<BugAppClientConfig> {
      return request('/config', 200, undefined, signal);
    },
    async draft(screenshot: ReportScreenshot, signal?: AbortSignal): Promise<string | null> {
      const result = await request('/draft', 200, { screenshot: screenshot.base64 }, signal);
      return typeof result.description === 'string' ? result.description : null;
    },
    async submit(report: BugReportBody, signal?: AbortSignal): Promise<BugReportResult> {
      return request('', 201, report, signal);
    },
  };
}
