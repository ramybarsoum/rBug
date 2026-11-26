import type { BugAppConfig, Reporter } from './config.js';
import { draftFromScreenshot, isBoundedPng } from './draft.js';
import {
  buildDescription,
  createIssue,
  getIssue,
  updateDescription,
  uploadScreenshot,
  type LinearCtx,
  type Screenshot,
} from './linear.js';
import {
  isSlackUserId,
  lookupUserByEmail,
  postReport,
  postThreadReply,
  uploadToThread,
  type SlackCtx,
} from './slack.js';
import { appendThreadMetadata, extractThreadMetadata } from './thread.js';
import {
  consoleLogger,
  externalErrorMessage,
  json,
  routeOnly,
  slackEscape,
  TIER_PRIORITY,
  TIERS,
  truncate,
  type Tier,
} from './util.js';

export { configFromEnv } from './config.js';
export type { BugAppConfig, Reporter } from './config.js';
export type { Logger } from './util.js';

const MAX_SCREENSHOTS = 5;
const MAX_BASE64 = 4 * 1024 * 1024;
const MAX_BODY_BYTES = MAX_SCREENSHOTS * MAX_BASE64 + 64 * 1024;
const ALLOWED_MIME = ['image/png', 'image/jpeg', 'image/webp'];
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const MAX_WEBHOOK_AGE_MS = 10 * 60 * 1000;
const DRAFT_COOLDOWN_MS = 10_000;

/** What the browser sends to POST <base>. */
export interface BugReportBody {
  tier: Tier;
  area?: string | null;
  what_happened: string;
  expected_behavior?: string | null;
  current_url?: string | null;
  user_agent?: string | null;
  screenshots?: Screenshot[];
}

/** What POST <base> returns on success (201) or total failure (502). */
export interface BugReportResult {
  linear_issue_id: string | null;
  linear_issue_url: string | null;
  slack_posted: boolean;
  partial_error: string | null;
  error?: string;
}

/** What GET <base>/config returns to the widget. */
export interface BugAppClientConfig {
  tiers: readonly Tier[];
  areas: string[];
  draft: boolean;
}

export interface BugApp {
  /**
   * Routes a request by the last segment of its path:
   * GET .../config, POST .../draft, POST .../linear-webhook, POST anything else.
   * Mount it on one base path, for example /api/bug-report and /api/bug-report/*.
   */
  fetch(request: Request): Promise<Response>;
  handleReport(request: Request): Promise<Response>;
  handleDraft(request: Request): Promise<Response>;
  handleLinearWebhook(request: Request): Promise<Response>;
  handleConfig(request: Request): Promise<Response>;
}

async function readBody(request: Request, maxBytes: number): Promise<unknown | undefined> {
  const reader = request.body?.getReader();
  if (!reader) return undefined;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new RangeError('body too large');
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(all));
}

function validScreenshots(value: unknown): value is Screenshot[] {
  return (
    Array.isArray(value) &&
    value.length <= MAX_SCREENSHOTS &&
    value.every(
      (s) =>
        !!s &&
        typeof s.base64 === 'string' &&
        s.base64.length > 0 &&
        s.base64.length <= MAX_BASE64 &&
        BASE64.test(s.base64) &&
        ALLOWED_MIME.includes(s.mime) &&
        typeof s.filename === 'string' &&
        s.filename.length > 0 &&
        s.filename.length <= 120,
    )
  );
}

async function hmacHex(secret: string, message: string): Promise<string> {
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

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function createBugApp(config: BugAppConfig): BugApp {
  const doFetch: typeof fetch = config.fetch ?? ((input, init) => fetch(input, init));
  const log = config.logger ?? consoleLogger;
  const areas = config.areas ?? [];
  const appName = config.appName ?? 'a web app';
  const linear: LinearCtx | null = config.linear
    ? { apiKey: config.linear.apiKey, fetch: doFetch }
    : null;
  const slack: SlackCtx | null = config.slack
    ? { botToken: config.slack.botToken, fetch: doFetch }
    : null;
  const recentDrafts = new Map<string, number>();

  function originAllowed(request: Request): boolean {
    if (!config.allowedOrigins) return true;
    const origin = request.headers.get('origin');
    return !origin || config.allowedOrigins.includes(origin);
  }

  async function reporterFor(request: Request): Promise<Reporter | null> {
    try {
      return await config.getReporter(request);
    } catch {
      log.error('reporter_lookup_failed');
      return null;
    }
  }

  async function slackIdFor(email: string | null | undefined): Promise<string | null> {
    if (!slack || !email) return null;
    try {
      return await lookupUserByEmail(slack, email);
    } catch {
      // Provider errors can carry identity details. Do not log them.
      return null;
    }
  }

  async function handleConfig(request: Request): Promise<Response> {
    if (!(await reporterFor(request))) return json({ error: 'Unauthorized' }, 401);
    const body: BugAppClientConfig = { tiers: TIERS, areas, draft: !!config.openai };
    return json(body);
  }

  async function handleReport(request: Request): Promise<Response> {
    if (!originAllowed(request)) return json({ error: 'Invalid origin' }, 403);
    const reporter = await reporterFor(request);
    if (!reporter) return json({ error: 'Unauthorized' }, 401);

    let body: BugReportBody;
    try {
      body = (await readBody(request, MAX_BODY_BYTES)) as BugReportBody;
    } catch (err) {
      return err instanceof RangeError
        ? json({ error: 'Report too large' }, 413)
        : json({ error: 'Invalid JSON' }, 400);
    }

    if (!body || typeof body !== 'object' || !TIERS.includes(body.tier)) {
      return json({ error: `tier must be one of ${TIERS.join(', ')}` }, 422);
    }
    const area = typeof body.area === 'string' && body.area.trim() ? body.area.trim() : null;
    if (areas.length > 0 && (!area || !areas.includes(area))) {
      return json({ error: `area must be one of ${areas.join(', ')}` }, 422);
    }
    if (areas.length === 0 && area) return json({ error: 'area is not configured' }, 422);
    if (
      typeof body.what_happened !== 'string' ||
      body.what_happened.trim().length < 10 ||
      body.what_happened.length > 10_000
    ) {
      return json({ error: 'what_happened must be 10 to 10000 characters' }, 422);
    }
    if (
      body.expected_behavior != null &&
      (typeof body.expected_behavior !== 'string' || body.expected_behavior.length > 10_000)
    ) {
      return json({ error: 'expected_behavior must be text when supplied' }, 422);
    }
    const screenshots = body.screenshots ?? [];
    if (!validScreenshots(screenshots)) {
      return json(
        { error: 'Attach up to 5 PNG, JPEG or WebP screenshots, maximum 3 MB each' },
        422,
      );
    }

    const url = typeof body.current_url === 'string' ? truncate(body.current_url, 500) : null;
    const route = routeOnly(url);
    const userAgent = typeof body.user_agent === 'string' ? truncate(body.user_agent, 300) : null;
    const expected = body.expected_behavior?.trim() || null;
    const errors: string[] = [];

    log.warn('received', { tier: body.tier, area, screenshot_count: screenshots.length });

    // 1) Linear: upload screenshots, then create the issue with them embedded.
    let issue: { id: string; identifier: string; url: string; assigneeEmail: string | null } | null =
      null;
    let description: string | null = null;
    if (linear && config.linear) {
      const uploaded = await Promise.all(
        screenshots.map(async (shot) => {
          try {
            return await uploadScreenshot(linear, shot);
          } catch {
            return null;
          }
        }),
      );
      const screenshotUrls = uploaded.filter((u): u is string => !!u);
      if (screenshotUrls.length < screenshots.length) errors.push('Linear screenshot upload failed');

      description = buildDescription({
        reporterName: reporter.name,
        reporterEmail: reporter.email ?? null,
        tier: body.tier,
        area,
        whatHappened: body.what_happened,
        expected,
        route,
        url,
        userAgent,
        screenshotUrls,
      });
      try {
        issue = await createIssue(linear, {
          teamId: config.linear.teamId,
          title: `[${body.tier}] ${area ? `${area}: ` : ''}${truncate(body.what_happened.trim().split('\n')[0], 80)}`,
          description,
          priority: TIER_PRIORITY[body.tier],
          projectId: config.linear.projectId,
          stateId: config.linear.stateId,
          labelId: config.linear.labelId,
          assigneeId: area ? config.linear.assigneeByArea?.[area] : undefined,
        });
      } catch (err) {
        log.error('linear_error', { message: externalErrorMessage(err) });
        errors.push(`Linear: ${externalErrorMessage(err)}`);
      }
    } else {
      errors.push('Linear: not configured');
    }

    // 2) Slack: post the report, mention Linear's actual assignee, attach screenshots in the thread.
    let slackOk = false;
    let threadTs: string | null = null;
    if (slack && config.slack) {
      const assigneeSlackId = await slackIdFor(issue?.assigneeEmail);
      try {
        const posted = await postReport(slack, config.slack.channelId, {
          tier: body.tier,
          area,
          reporterName: reporter.name,
          reporterEmail: reporter.email ?? null,
          whatHappened: body.what_happened,
          expected,
          route,
          url,
          issue: issue ? { identifier: issue.identifier, url: issue.url } : null,
          assigneeSlackId,
        });
        slackOk = posted.ok;
        threadTs = posted.ts;
        if (!posted.ok) {
          log.error('slack_post_failed', { code: posted.error });
          errors.push('Slack: post failed');
        }
      } catch (err) {
        log.error('slack_error', { message: externalErrorMessage(err) });
        errors.push(`Slack: ${externalErrorMessage(err)}`);
      }
      if (threadTs) {
        const ts = threadTs;
        const channelId = config.slack.channelId;
        const sent = await Promise.all(
          screenshots.map((shot) => uploadToThread(slack, channelId, ts, shot).catch(() => false)),
        );
        if (sent.some((ok) => !ok)) errors.push('Slack screenshot upload failed');
      }
    } else {
      errors.push('Slack: not configured');
    }

    // 3) Save the Slack thread on the Linear issue so the webhook can reply there later.
    if (linear && issue && description && config.slack && threadTs) {
      try {
        const reporterSlackId = await slackIdFor(reporter.email);
        const saved = await updateDescription(
          linear,
          issue.id,
          appendThreadMetadata(
            description,
            { channelId: config.slack.channelId, threadTs, reporterSlackId },
            config.slack.workspaceUrl,
          ),
        );
        if (!saved) errors.push('Linear: Slack thread link not saved');
      } catch (err) {
        errors.push(`Linear: Slack thread link not saved (${externalErrorMessage(err)})`);
      }
    }

    const result: BugReportResult = {
      linear_issue_id: issue?.identifier ?? null,
      linear_issue_url: issue?.url ?? null,
      slack_posted: slackOk,
      partial_error: errors.length > 0 ? errors.join('; ') : null,
    };
    log.warn('dispatched', {
      linear_issue: result.linear_issue_id,
      slack_ok: slackOk,
      had_error: errors.length > 0,
    });
    if (!issue && !slackOk) {
      return json({ ...result, error: result.partial_error ?? 'No destination succeeded' }, 502);
    }
    return json(result, 201);
  }

  async function handleDraft(request: Request): Promise<Response> {
    if (!originAllowed(request)) return json({ error: 'Invalid origin' }, 403);
    const reporter = await reporterFor(request);
    if (!reporter) return json({ error: 'Unauthorized' }, 401);

    let body: { screenshot?: unknown } | undefined;
    try {
      body = (await readBody(request, MAX_BASE64 + 1024)) as { screenshot?: unknown } | undefined;
    } catch (err) {
      return err instanceof RangeError
        ? json({ error: 'Screenshot too large' }, 413)
        : json({ error: 'Invalid request' }, 400);
    }
    const shot = body?.screenshot;
    if (typeof shot !== 'string' || !BASE64.test(shot) || !isBoundedPng(shot)) {
      return json({ error: 'A PNG screenshot up to 1600 pixels per side is required' }, 422);
    }
    if (!config.openai) return json({ description: null });

    // Per-process guard against cost abuse. Use a shared limiter if you run many replicas.
    const now = Date.now();
    for (const [id, at] of recentDrafts) if (now - at >= DRAFT_COOLDOWN_MS) recentDrafts.delete(id);
    if (recentDrafts.has(reporter.id) || recentDrafts.size >= 1000) {
      return json({ error: 'Please wait before trying again' }, 429);
    }
    recentDrafts.set(reporter.id, now);

    const description = await draftFromScreenshot(shot, {
      apiKey: config.openai.apiKey,
      model: config.openai.model ?? 'gpt-4.1-mini',
      appName,
      fetch: doFetch,
      signal: request.signal,
    });
    return json({ description });
  }

  async function handleLinearWebhook(request: Request): Promise<Response> {
    const secret = config.linear?.webhookSecret;
    if (!secret || !linear || !slack) return json({ error: 'Webhook not configured' }, 503);

    const raw = await request.text();
    const received = (request.headers.get('linear-signature') ?? '').replace(/^sha256=/i, '');
    if (!received || !constantTimeEqual(received, await hmacHex(secret, raw))) {
      return json({ error: 'Invalid signature' }, 401);
    }

    let payload: {
      action?: string;
      type?: string;
      webhookTimestamp?: number | string;
      data?: { id?: string };
      updatedFrom?: { stateId?: string };
    };
    try {
      payload = JSON.parse(raw);
    } catch {
      return json({ error: 'Invalid JSON' }, 400);
    }
    const stamp = Number(payload.webhookTimestamp);
    if (!Number.isFinite(stamp) || Math.abs(Date.now() - stamp) > MAX_WEBHOOK_AGE_MS) {
      return json({ error: 'Stale webhook' }, 401);
    }
    if (
      payload.type !== 'Issue' ||
      payload.action !== 'update' ||
      !payload.updatedFrom?.stateId ||
      !payload.data?.id
    ) {
      return json({ ok: true, ignored: true });
    }

    // Read the issue from Linear rather than trusting the payload's copy.
    let issue;
    try {
      issue = await getIssue(linear, payload.data.id);
    } catch {
      return json({ error: 'Issue lookup failed' }, 502);
    }
    const thread = extractThreadMetadata(issue?.description);
    if (!issue || !thread) return json({ ok: true, skipped: true });

    const link = `<${issue.url}|${slackEscape(issue.identifier)}>`;
    const done = issue.state.type === 'completed';
    const mention = done && isSlackUserId(thread.reporterSlackId) ? `<@${thread.reporterSlackId}> ` : '';
    const mrkdwn = done
      ? `${mention}Fixed: ${link} is now *${slackEscape(issue.state.name)}*.`
      : `Status update: ${link} is now *${slackEscape(issue.state.name)}*.`;
    try {
      const posted = await postThreadReply(
        slack,
        thread.channelId,
        thread.threadTs,
        `${issue.identifier} is now ${issue.state.name}`,
        mrkdwn,
      );
      if (!posted) return json({ error: 'Slack post failed' }, 502);
    } catch {
      return json({ error: 'Slack post failed' }, 502);
    }
    return json({ ok: true });
  }

  async function route(request: Request): Promise<Response> {
    const last = new URL(request.url).pathname.replace(/\/+$/, '').split('/').pop();
    if (request.method === 'GET' && last === 'config') return handleConfig(request);
    if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
    if (last === 'draft') return handleDraft(request);
    if (last === 'linear-webhook') return handleLinearWebhook(request);
    return handleReport(request);
  }

  return { fetch: route, handleReport, handleDraft, handleLinearWebhook, handleConfig };
}
