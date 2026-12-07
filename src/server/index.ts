import type { BugAppConfig, Reporter } from './config.js';
import { draftFromScreenshot, isBoundedPng } from './draft.js';
import {
  findCandidates,
  isJoinable,
  isRBugIssue,
  issueReporterEmail,
  matchTerms,
  parseMatchInput,
  scoreIssue,
  toCandidate,
  type MatchCandidate,
} from './duplicates.js';
import {
  formatSteps,
  parseEvidence,
  summarizeEvidence,
  type Evidence,
  type EvidenceSummary,
} from './evidence.js';
import { clientFeatures, resolveFeatures, type ClientFeatures } from './features.js';
import { normalizeRoute as maskRoute, pathWordSet } from '../shared/normalize.js';
import {
  LinearError,
  addComment,
  buildAlsoReported,
  buildDescription,
  buildFollowUp,
  createIssue,
  getIssue,
  updateDescription,
  updateTitle,
  uploadScreenshot,
  type LinearCtx,
  type LinearIssue,
  type RoutingInfo,
  type Screenshot,
} from './linear.js';
import {
  createUserDirectory,
  loadOwnership,
  resolveRole,
  routeWords,
  type OwnershipRegistry,
} from './ownership.js';
import { routeOwner } from './route-owner.js';
import {
  firstSentence,
  generatePhrase,
  isVagueTitle,
  pickTitleFailures,
  SummaryCache,
  type TitleModel,
} from './titles.js';
import {
  addReaction,
  getMessage,
  isSlackUserId,
  lookupUserByEmail,
  postReport,
  postThreadReply,
  removeReaction,
  updateMessage,
  uploadToThread,
  withStatus,
  type SlackCtx,
} from './slack.js';
import { appendMeta, MAX_ACCOUNT_ID, readMeta, type IssueMeta } from './thread.js';
import {
  consoleLogger,
  constantTimeEqual,
  hmacHex,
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
export type { BugAppConfig, FeaturesConfig, Reporter } from './config.js';
export type { Evidence, EvidenceEvent } from './evidence.js';
export { loadOwnership, OwnershipError } from './ownership.js';
export { legacySlackThread } from './thread.js';
export type { OwnershipRegistry } from './ownership.js';
export type { MatchCandidate } from './duplicates.js';
export type { Logger } from './util.js';

const MAX_SCREENSHOTS = 5;
const MAX_BASE64 = 4 * 1024 * 1024;
const MAX_BODY_BYTES = MAX_SCREENSHOTS * MAX_BASE64 + 64 * 1024;
const ALLOWED_MIME = ['image/png', 'image/jpeg', 'image/webp'];
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const MAX_WEBHOOK_AGE_MS = 10 * 60 * 1000;
const DRAFT_COOLDOWN_MS = 10_000;
const FOLLOW_UP_COOLDOWN_MS = 3_000;
const MATCH_BURST = 6;
const MATCH_REFILL_MS = 10_000;
const REDACTED_CAP = 3;
const DELIVERY_TTL_MS = 15 * 60 * 1000;
const SLACK_STEP_LINES = 8;
const DONE_REACTION = 'white_check_mark';

/** What the browser sends to POST <base>. */
export interface BugReportBody {
  tier: Tier;
  /** Legacy (0.3.x). Only accepted when `areas` is set and no ownership registry is configured. */
  area?: string | null;
  what_happened: string;
  expected_behavior?: string | null;
  current_url?: string | null;
  user_agent?: string | null;
  screenshots?: Screenshot[];
  /** Only accepted when features.steps is on. */
  evidence?: Evidence;
  /** Linear issue id from POST /matches. Only accepted when features.duplicates is on. */
  duplicate_of?: string;
  /** How the screen capture went (time, path, tries), shown on the issue to measure it. No content. */
  capture?: CaptureReport;
}

/** How the screen capture went, as a report may send it (see `captureScreenshotWithStats`). */
export interface CaptureReport {
  ms: number;
  path: 'plain' | 'shifted' | 'plain-after-shifted';
  attempts: number;
  /** Every try came out blank: no screenshot was attached. */
  failed?: boolean;
}

/** The fewest tries each path can take: one render, or the shifted copy then a plain one. */
const MIN_TRIES: Record<CaptureReport['path'], number> = { plain: 1, shifted: 1, 'plain-after-shifted': 2 };

/** The capture stats a client sent, kept only when every field is in a possible shape. */
export function captureStats(value: unknown): CaptureReport | null {
  if (!value || typeof value !== 'object') return null;
  const { ms, path, attempts, failed } = value as Record<string, unknown>;
  if (failed !== undefined && typeof failed !== 'boolean') return null;
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0 || ms > 600_000) return null;
  if (path !== 'plain' && path !== 'shifted' && path !== 'plain-after-shifted') return null;
  if (typeof attempts !== 'number' || !Number.isInteger(attempts) || attempts < MIN_TRIES[path] || attempts > 4) {
    return null;
  }
  return { ms: Math.round(ms), path, attempts, ...(failed ? { failed: true } : {}) };
}

/** What POST <base>/matches takes: the page and the description, nothing else. */
export interface MatchesBody {
  route: string;
  description: string;
}

/** What POST <base>/follow-up takes. Only the original reporter is accepted. */
export interface FollowUpBody {
  issue: string;
  detail: string;
  screenshots?: Screenshot[];
}

/** What POST <base> returns on success (201) or total failure (502). */
export interface BugReportResult {
  linear_issue_id: string | null;
  linear_issue_url: string | null;
  slack_posted: boolean;
  partial_error: string | null;
  /** True when the report was added to an existing issue instead of creating a new one. */
  joined_existing?: boolean;
  error?: string;
}

/** What GET <base>/config returns to the widget. */
export interface BugAppClientConfig {
  tiers: readonly Tier[];
  /** Legacy picker options. Empty unless `areas` is set and no ownership registry is configured. */
  areas: string[];
  draft: boolean;
  /** The enabled modules. The widget only shows what is on. */
  features: ClientFeatures;
}

export interface BugApp {
  /**
   * Routes a request by the last segment of its path:
   * GET .../config, POST .../draft, .../matches, .../follow-up, .../linear-webhook, POST anything else.
   * Mount it on one base path, for example /api/bug-report and /api/bug-report/*.
   */
  fetch(request: Request): Promise<Response>;
  handleReport(request: Request): Promise<Response>;
  handleDraft(request: Request): Promise<Response>;
  handleMatches(request: Request): Promise<Response>;
  handleFollowUp(request: Request): Promise<Response>;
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

export function createBugApp(config: BugAppConfig): BugApp {
  const features = resolveFeatures(config);
  const ownership: OwnershipRegistry | null = config.ownership ? loadOwnership(config.ownership) : null;
  const doFetch: typeof fetch = config.fetch ?? ((input, init) => fetch(input, init));
  const log = config.logger ?? consoleLogger;
  const appName = config.appName ?? 'a web app';
  if (config.signingSecret !== undefined && new TextEncoder().encode(config.signingSecret).length < 32) {
    throw new Error('rbug: signingSecret must be at least 32 bytes. Generate one with: openssl rand -hex 32');
  }
  // Signs the metadata block and reporter reference. There is no fallback: without a dedicated secret,
  // every route that signs or verifies answers 503 before any vendor call. Older secrets verify but never sign.
  const canSign = !!config.signingSecret;
  const signingKey = config.signingSecret ?? '';
  const verifyKeys = canSign ? [signingKey, ...(config.previousSigningSecrets ?? [])] : [];
  if (!canSign) {
    log.warn('signing_secret_missing', {
      message: 'rbug: signingSecret (RBUG_SIGNING_SECRET) is not set. Reports, joins, follow-ups, matches and the Linear webhook answer 503 until it is.',
    });
  }
  const signingUnavailable = () => json({ error: 'Bug reporting is not configured' }, 503);
  const linear: LinearCtx | null = config.linear
    ? { apiKey: config.linear.apiKey, fetch: doFetch }
    : null;
  const slack: SlackCtx | null = config.slack
    ? { botToken: config.slack.botToken, fetch: doFetch }
    : null;
  const directory = linear && ownership ? createUserDirectory(linear) : null;
  const recentDrafts = new Map<string, number>();
  const recentFollowUps = new Map<string, number>();
  const matchBuckets = new Map<string, { tokens: number; at: number }>();
  const seenDeliveries = new Map<string, number>();
  const pathWords = ownership ? routeWords(ownership) : undefined;
  const words = pathWordSet(pathWords);
  const stepLimits = features.steps ? { ...features.steps, ...(pathWords ? { pathWords } : {}) } : false;
  /** The page as the router and evidence see it: ids and, with a registry, unknown words masked. */
  const maskedRoute = (route: string | null) => (route ? maskRoute(route, 'http://localhost', words) : null);
  // An openai key alone only enables screenshot drafts. Titles and summaries are a separate opt-in.
  const titleModel: TitleModel | null = config.openai && features.generatedTitles
    ? { apiKey: config.openai.apiKey, model: config.openai.model ?? 'gpt-4.1-mini', appName, fetch: doFetch }
    : null;
  const summaries = new SummaryCache(features.duplicates ? features.duplicates.summaryCacheSize : 1);

  // 0.3.x back-compat: without a registry, areas and assigneeByArea keep working. With one, they are ignored.
  const hasLegacy = (config.areas?.length ?? 0) > 0 || !!config.linear?.assigneeByArea;
  const areas = !ownership ? (config.areas ?? []) : [];
  if (hasLegacy) {
    log.warn('deprecated_areas', {
      message: ownership
        ? 'areas and linear.assigneeByArea are ignored because ownership is set. They will be removed in 0.6.0.'
        : 'areas and linear.assigneeByArea still work but are deprecated and will be removed in 0.6.0. Move to ownership routing.',
    });
  }

  function originAllowed(request: Request): boolean {
    if (!config.allowedOrigins) return true;
    const origin = request.headers.get('origin');
    return !origin || config.allowedOrigins.includes(origin);
  }

  async function reporterFor(request: Request): Promise<Reporter | null> {
    try {
      const reporter = await config.getReporter(request);
      // A bad account id would silently turn account scoping off for that person, so it fails the request.
      if (reporter && reporter.accountId !== undefined &&
          (typeof reporter.accountId !== 'string' || !reporter.accountId || reporter.accountId.length > MAX_ACCOUNT_ID)) {
        log.error('reporter_invalid_account');
        return null;
      }
      return reporter;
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

  /** Uploads screenshots to Linear. Returns the asset URLs that succeeded and whether any failed. */
  async function uploadAll(shots: Screenshot[]): Promise<{ urls: string[]; failed: boolean }> {
    if (!linear) return { urls: [], failed: false };
    const uploaded = await Promise.all(
      shots.map(async (shot) => {
        try {
          return await uploadScreenshot(linear, shot);
        } catch {
          return null;
        }
      }),
    );
    const urls = uploaded.filter((u): u is string => !!u);
    return { urls, failed: urls.length < shots.length };
  }

  async function sendToThread(
    channelId: string,
    threadTs: string,
    text: string,
    mrkdwn: string,
    shots: Screenshot[],
    errors: string[],
  ): Promise<boolean> {
    if (!slack) return false;
    let posted = false;
    try {
      posted = await postThreadReply(slack, channelId, threadTs, text, mrkdwn);
      if (!posted) errors.push('Slack: post failed');
    } catch (err) {
      log.error('slack_error', { message: externalErrorMessage(err) });
      errors.push(`Slack: ${externalErrorMessage(err)}`);
    }
    if (posted) {
      const sent = await Promise.all(
        shots.map((shot) => uploadToThread(slack, channelId, threadTs, shot).catch(() => false)),
      );
      if (sent.some((ok) => !ok)) errors.push('Slack screenshot upload failed');
    }
    return posted;
  }

  /** Routes by evidence and resolves the role to a Linear user. Null when no registry is configured. */
  async function decideOwner(
    request: Request,
    route: string | null,
    summary: EvidenceSummary | null,
    text: string,
  ): Promise<{ routing: RoutingInfo; assigneeId: string | null; projectId: string | null } | null> {
    if (!ownership) return null;
    const decision = routeOwner(ownership, summary, {
      text,
      route,
      platform: config.platform?.(request),
    });
    const component = ownership.components.find((c) => c.id === decision.componentId) ?? null;
    let assigneeId: string | null = null;
    let label: string = decision.role;
    let reason = decision.reason;
    const signals = [...decision.signals];
    if (directory) {
      const users = await directory.users();
      const resolved = resolveRole(ownership, decision.role, users);
      assigneeId = resolved.assigneeId;
      const person = users?.find((u) => u.id === resolved.assigneeId);
      const who = person?.name?.trim() || person?.email;
      label = who ? `${who} (role: ${resolved.role})` : `role: ${resolved.role}`;
      if (resolved.via === 'backup') {
        reason += '; primary unavailable, backup assigned';
        signals.push('assignee:backup');
      } else if (resolved.via === 'triage') {
        reason += `; ${decision.role} unavailable, sent to ${resolved.role}`;
        signals.push('assignee:triage-fallback');
      } else if (resolved.via === 'unresolved') {
        reason += '; nobody available, left unassigned';
        signals.push('assignee:none');
      }
    }
    return {
      routing: {
        componentId: decision.componentId,
        componentName: component?.name ?? null,
        layer: decision.layer,
        assignee: label,
        reason,
        signals,
      },
      assigneeId,
      projectId: component?.linearProjectId ?? null,
    };
  }

  function componentFor(route: string | null): string | null {
    const masked = maskedRoute(route);
    return ownership && masked ? routeOwner(ownership, null, { text: '', route: masked }).componentId : null;
  }

  /**
   * The read gate for duplicates. 'full': reports the reporter filed (proved by the signed reference, never
   * by an email in the text), or that canRead allows. 'redacted': without canRead, same component as the new
   * report, no report text. null: not visible. Nothing here looks at what the report says.
   */
  async function readAccess(
    reporter: Reporter,
    issue: LinearIssue,
    newComponentId: string | null,
    meta: IssueMeta | null,
  ): Promise<'full' | 'redacted' | null> {
    const gate = features.duplicates;
    if (!gate) return null;
    const componentId = meta?.componentId ?? null;
    const readHook = async (): Promise<boolean> => {
      try {
        return !!gate.canRead && (await gate.canRead(reporter, {
          issueId: issue.id,
          componentId,
          accountId: meta?.accountId ?? null,
          unverifiedReporterEmail: issueReporterEmail(issue.description),
        })) === true;
      } catch {
        return false;
      }
    };
    // Accounts are a wall. A reporter with an account sees only reports stamped with that account in the
    // signed block, in full. A report from another account, or with no account, is not listed at all, not
    // even redacted. canRead can only narrow this, never widen it.
    if (reporter.accountId) {
      if (!meta?.accountId || meta.accountId !== reporter.accountId) return null;
      return gate.canRead ? ((await readHook()) ? 'full' : null) : 'full';
    }
    if (await isReporterRef(meta?.reporterRef, issue.id, reporter.id)) return 'full';
    if (gate.canRead) return (await readHook()) ? 'full' : null;
    return componentId && componentId === newComponentId ? 'redacted' : null;
  }

  /** The signed metadata of an issue, or null when it has none that verifies. */
  async function metaOf(
    issue: Pick<LinearIssue, 'id' | 'description'> & { identifier?: string },
    where?: string,
  ): Promise<IssueMeta | null> {
    const meta = await readMeta(issue.description, issue.id, verifyKeys);
    // An rBug-looking issue with no valid block usually means a changed signing secret or a tampered edit.
    if (!meta && where && isRBugIssue(issue.description)) {
      log.warn('meta_invalid', { where, issue: issue.identifier ?? issue.id });
    }
    return meta;
  }

  /** The host's per-report gate for generated titles. No hook means yes. A hook that throws means no. */
  async function titleAllowed(request: Request, body: BugReportBody): Promise<boolean> {
    if (!features.titleWhen) return true;
    try {
      return (await features.titleWhen(request, body)) === true;
    } catch {
      return false;
    }
  }

  /** One plain line for a readable candidate. Only vague titles get a generated summary, once per change. */
  async function summaryFor(issue: LinearIssue, meta: IssueMeta | null): Promise<string | null> {
    const gate = features.duplicates;
    if (!gate) return null;
    const text = issue.description?.split('## What happened\n')[1]?.split('\n## ')[0]?.trim() ?? '';
    const own = firstSentence(text);
    if (!titleModel) return own;
    if (!isVagueTitle(issue.title)) return null;
    const key = `${issue.id}:${issue.updatedAt ?? ''}`;
    let phrase = summaries.get(key);
    if (phrase === undefined) {
      phrase = await generatePhrase(titleModel, 'summary', { description: text || issue.title }, 140);
      summaries.set(key, phrase);
      if (phrase && gate.rewriteVagueTitles && linear) {
        const tier = issue.description?.match(/^\*\*Severity:\*\* (P\d)/m)?.[1];
        const name = ownership?.components.find((c) => c.id === meta?.componentId)?.name;
        const title = `${tier ? `[${tier}] ` : ''}${name ? `${name}: ` : ''}${phrase}`.slice(0, 120);
        try {
          await updateTitle(linear, issue.id, title);
        } catch {
          // A failed write-back never affects matching.
        }
      }
    }
    return phrase ?? own;
  }

  async function handleConfig(request: Request): Promise<Response> {
    if (!(await reporterFor(request))) return json({ error: 'Unauthorized' }, 401);
    const body: BugAppClientConfig = {
      tiers: TIERS,
      areas,
      draft: !!config.openai,
      features: { ...clientFeatures(features), steps: stepLimits },
    };
    return json(body);
  }

  async function handleReport(request: Request): Promise<Response> {
    if (!canSign) return signingUnavailable();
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
    if (areas.length === 0 && area && !hasLegacy) return json({ error: 'area is not configured' }, 422);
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

    // Modules that are off accept nothing: their fields are refused, not ignored.
    let evidence: Evidence | null = null;
    if (body.evidence !== undefined) {
      if (!stepLimits) return json({ error: 'steps is not enabled' }, 422);
      const parsed = parseEvidence(body.evidence, stepLimits);
      if (!parsed.ok) return json({ error: parsed.error }, 422);
      evidence = parsed.evidence;
    }
    let duplicateOf: string | null = null;
    if (body.duplicate_of !== undefined) {
      if (!features.duplicates) return json({ error: 'duplicates is not enabled' }, 422);
      if (typeof body.duplicate_of !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(body.duplicate_of)) {
        return json({ error: 'duplicate_of must be an issue id from /matches' }, 422);
      }
      duplicateOf = body.duplicate_of;
    }

    // The full page address, query and fragment included, up to 2000 characters (host decides what it sends).
    const url = typeof body.current_url === 'string' ? truncate(body.current_url, 2_000) : null;
    const route = routeOnly(url);
    // The router and its reason line see the page with ids (and unknown words) masked.
    const routerRoute = maskedRoute(route);
    const userAgent = typeof body.user_agent === 'string' ? truncate(body.user_agent, 300) : null;
    const expected = body.expected_behavior?.trim() || null;
    const summary = evidence ? summarizeEvidence(evidence) : null;
    const steps = evidence ? formatSteps(evidence) : undefined;
    const errors: string[] = [];
    let routingReason: string | null = null;

    log.warn('received', {
      tier: body.tier,
      area: areas.length ? area : null,
      screenshot_count: screenshots.length,
      steps: !!evidence,
      joining: !!duplicateOf,
    });

    if (duplicateOf && linear) {
      return joinExisting({
        issueId: duplicateOf, reporter, body, expected, route, steps, screenshots, errors,
      });
    }

    // 1) Linear: upload screenshots, then create the issue with them embedded.
    let issue: { id: string; identifier: string; url: string; assigneeEmail: string | null } | null =
      null;
    let description: string | null = null;
    let ownerComponentId: string | null = null;
    if (linear && config.linear) {
      const uploaded = await uploadAll(screenshots);
      if (uploaded.failed) errors.push('Linear screenshot upload failed');
      const owner = await decideOwner(request, routerRoute, summary, body.what_happened);

      // A clear title from, in order: what the reporter wrote, clear errors in the screenshot (when the host
      // allows it), failed requests.
      // Any failure keeps today's title, and nothing here can block the report.
      const label = owner?.routing.componentName ?? (areas.length && area ? area : null);
      const labelled = `[${body.tier}] ${label ? `${label}: ` : ''}`;
      let title = `[${body.tier}] ${areas.length && area ? `${area}: ` : ''}${truncate(body.what_happened.trim().split('\n')[0], 80)}`;
      if (titleModel && (await titleAllowed(request, body))) {
        const budget = 90 - labelled.length;
        const phrase = budget >= 20
          ? await generatePhrase(titleModel, 'title', {
              description: [body.what_happened, expected ? `Expected: ${expected}` : null].filter(Boolean).join('\n'),
              screenshot: features.titleScreenshots && screenshots[0]
                ? { base64: screenshots[0].base64, mime: screenshots[0].mime }
                : null,
              // Only the app's own failures: a request that succeeded, a third-party call (sign-in,
              // analytics) or a dropped request that later went through must never become the symptom.
              failures: evidence
                ? pickTitleFailures(evidence.events.flatMap((e) => (e.type === 'request' ? [e] : [])))
                : undefined,
            }, budget)
          : null;
        if (phrase) title = `${labelled}${phrase}`;
      }

      ownerComponentId = owner?.routing.componentId ?? null;

      description = buildDescription({
        reporterName: reporter.name,
        reporterEmail: reporter.email ?? null,
        tier: body.tier,
        area: areas.length ? area : null,
        whatHappened: body.what_happened,
        expected,
        route,
        url,
        userAgent,
        screenshotUrls: uploaded.urls,
        steps,
        routing: owner?.routing ?? null,
        capture: captureStats(body.capture),
      });
      try {
        issue = await createIssue(linear, {
          teamId: config.linear.teamId,
          title,
          description,
          priority: TIER_PRIORITY[body.tier],
          projectId: owner?.projectId ?? config.linear.projectId,
          stateId: config.linear.stateId,
          labelId: config.linear.labelId,
          assigneeId: owner?.assigneeId ?? (areas.length && area ? config.linear.assigneeByArea?.[area] : undefined),
        });
      } catch (err) {
        log.error('linear_error', { message: externalErrorMessage(err) });
        errors.push(`Linear: ${externalErrorMessage(err)}`);
      }
      routingReason = owner?.routing.reason ?? null;
    } else {
      errors.push('Linear: not configured');
      const owner = await decideOwner(request, routerRoute, summary, body.what_happened);
      routingReason = owner?.routing.reason ?? null;
    }

    // 2) Slack: post the report, mention Linear's actual assignee, attach screenshots in the thread.
    let slackOk = false;
    let threadTs: string | null = null;
    if (slack && config.slack) {
      const assigneeSlackId = await slackIdFor(issue?.assigneeEmail);
      try {
        const posted = await postReport(slack, config.slack.channelId, {
          tier: body.tier,
          area: areas.length ? area : null,
          reporterName: reporter.name,
          reporterEmail: reporter.email ?? null,
          whatHappened: body.what_happened,
          expected,
          route,
          url,
          issue: issue ? { identifier: issue.identifier, url: issue.url } : null,
          assigneeSlackId,
          routingReason,
          steps: steps ? formatSteps(evidence as Evidence, { maxLines: SLACK_STEP_LINES }) : null,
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

    // 3) Save one signed metadata block on the Linear issue: the Slack thread, who filed it and the
    // component. Later events (webhook, follow-ups, duplicate checks) trust only a block that verifies.
    if (linear && config.linear && issue && description) {
      const wantRef = features.followUps || !!features.duplicates;
      const hasThread = !!(config.slack && threadTs);
      if (hasThread || wantRef || ownerComponentId || reporter.accountId) {
        try {
          const reporterSlackId = hasThread ? await slackIdFor(reporter.email) : null;
          const updated = await appendMeta(
            description,
            issue.id,
            signingKey,
            {
              thread: config.slack && threadTs
                ? { channelId: config.slack.channelId, threadTs, reporterSlackId }
                : null,
              reporterRef: wantRef ? await reporterRef(issue.id, reporter.id) : null,
              componentId: ownerComponentId,
              ...(reporter.accountId ? { accountId: reporter.accountId } : {}),
            },
            config.slack?.workspaceUrl,
          );
          const saved = await updateDescription(linear, issue.id, updated);
          if (!saved) errors.push(hasThread ? 'Linear: Slack thread link not saved' : 'Linear: report reference not saved');
        } catch (err) {
          errors.push(
            `Linear: ${hasThread ? 'Slack thread link' : 'report reference'} not saved (${externalErrorMessage(err)})`,
          );
        }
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

  function reporterRef(issueId: string, reporterId: string): Promise<string> {
    if (!canSign) throw new Error('rbug: signingSecret is not set');
    return hmacHex(signingKey, `reporter:${issueId}:${reporterId}`);
  }

  /** True when a stored reference proves this reporter filed the issue, under the current or a previous secret. */
  async function isReporterRef(stored: string | null | undefined, issueId: string, reporterId: string): Promise<boolean> {
    if (!stored) return false;
    for (const key of verifyKeys) {
      if (constantTimeEqual(stored, await hmacHex(key, `reporter:${issueId}:${reporterId}`))) return true;
    }
    return false;
  }

  /** "Same problem": comment on the existing issue and post "Also reported:" in its thread. No new issue. */
  async function joinExisting(input: {
    issueId: string;
    reporter: Reporter;
    body: BugReportBody;
    expected: string | null;
    route: string | null;
    steps: string[] | undefined;
    screenshots: Screenshot[];
    errors: string[];
  }): Promise<Response> {
    const { reporter, body, errors } = input;
    if (!canSign) return signingUnavailable();
    if (!linear || !config.linear) return json({ error: 'Linear is not configured' }, 503);
    let target;
    try {
      target = await getIssue(linear, input.issueId);
    } catch (err) {
      // "Not found" and "invalid id" answer like any other issue that cannot be joined. Only a real
      // Linear outage is a 502.
      if (err instanceof LinearError && err.notFound) target = null;
      else return json({ error: 'Issue lookup failed' }, 502);
    }
    // One answer for every case that cannot be joined (missing, closed, not an rBug issue, not readable),
    // so the response never says which identifiers exist or are open.
    const targetMeta = target ? await metaOf(target, 'join') : null;
    if (
      !target || !isJoinable(target, config.linear.teamId) ||
      (await readAccess(reporter, target, componentFor(input.route), targetMeta)) !== 'full'
    ) {
      return json({ error: 'You cannot add to that report. Send a new report instead.' }, 403);
    }

    const uploaded = await uploadAll(input.screenshots);
    if (uploaded.failed) errors.push('Linear screenshot upload failed');
    try {
      const saved = await addComment(
        linear,
        target.id,
        buildAlsoReported({
          reporterName: reporter.name,
          reporterEmail: reporter.email ?? null,
          tier: body.tier,
          whatHappened: body.what_happened,
          expected: input.expected,
          route: input.route,
          steps: input.steps,
          screenshotUrls: uploaded.urls,
        }),
      );
      if (!saved) throw new Error('Linear comment failed');
    } catch (err) {
      log.error('linear_error', { message: externalErrorMessage(err) });
      return json({ error: `Linear: ${externalErrorMessage(err)}` }, 502);
    }

    let slackOk = false;
    const thread = targetMeta?.thread ?? null;
    if (slack && config.slack && thread) {
      const where = input.route ? ` on \`${slackEscape(input.route)}\`` : '';
      slackOk = await sendToThread(
        thread.channelId,
        thread.threadTs,
        `Also reported by ${reporter.name}`,
        `*Also reported:* ${slackEscape(reporter.name)} (${body.tier})${where}\n${slackEscape(truncate(body.what_happened.trim(), 600))}`,
        input.screenshots,
        errors,
      );
    }
    const result: BugReportResult = {
      linear_issue_id: target.identifier,
      linear_issue_url: target.url,
      slack_posted: slackOk,
      partial_error: errors.length > 0 ? errors.join('; ') : null,
      joined_existing: true,
    };
    log.warn('joined', { linear_issue: target.identifier, slack_ok: slackOk, had_error: errors.length > 0 });
    return json(result, 201);
  }

  async function handleMatches(request: Request): Promise<Response> {
    if (!features.duplicates || !linear || !config.linear) return json({ error: 'Not found' }, 404);
    if (!canSign) return signingUnavailable();
    if (!originAllowed(request)) return json({ error: 'Invalid origin' }, 403);
    const reporter = await reporterFor(request);
    if (!reporter) return json({ error: 'Unauthorized' }, 401);

    let raw: unknown;
    try {
      raw = await readBody(request, 64 * 1024);
    } catch (err) {
      return err instanceof RangeError ? json({ error: 'Request too large' }, 413) : json({ error: 'Invalid JSON' }, 400);
    }
    const input = parseMatchInput(raw);
    if (!input) return json({ error: 'route and description are required, and nothing else' }, 422);

    // A token bucket per reporter: 6 lookups, one more every 10 seconds. Caps probing.
    const now = Date.now();
    const bucket = matchBuckets.get(reporter.id) ?? { tokens: MATCH_BURST, at: now };
    bucket.tokens = Math.min(MATCH_BURST, bucket.tokens + (now - bucket.at) / MATCH_REFILL_MS);
    bucket.at = now;
    if (bucket.tokens < 1) return json({ error: 'Please wait before checking again' }, 429);
    bucket.tokens -= 1;
    matchBuckets.set(reporter.id, bucket);
    if (matchBuckets.size > 1000) {
      for (const [id, b] of matchBuckets) if (now - b.at > MATCH_BURST * MATCH_REFILL_MS) matchBuckets.delete(id);
    }

    const componentId = componentFor(input.route);
    const gate = features.duplicates;
    try {
      const found = await findCandidates(linear, {
        teamId: config.linear.teamId,
        route: input.route,
        componentId,
        description: input.description,
        lookbackDays: gate.lookbackDays,
      });
      const terms = matchTerms(input.description);
      const seen = new Set<string>();
      const readable: Array<{ issue: LinearIssue; meta: IssueMeta | null; score: number; samePage: boolean }> = [];
      const context: Array<{ issue: LinearIssue; meta: IssueMeta | null }> = [];
      for (const [issues, samePage, min] of [[found.samePage, true, 1], [found.text, false, 2]] as const) {
        for (const issue of issues) {
          if (seen.has(issue.id)) continue;
          const meta = await metaOf(issue);
          const access = await readAccess(reporter, issue, componentId, meta);
          if (!access) continue;
          if (access === 'full') {
            // Report text is read, scored and filtered only for issues this reporter may read in full.
            const score = scoreIssue(issue, terms);
            if (score < min) continue;
            seen.add(issue.id);
            readable.push({ issue, meta, score, samePage });
          } else if (samePage) {
            // Redacted issues are listed by component and page alone. Their text plays no part.
            seen.add(issue.id);
            context.push({ issue, meta });
          }
        }
      }
      const nameOf = (meta: IssueMeta | null) =>
        ownership?.components.find((c) => c.id === meta?.componentId)?.name ?? meta?.componentId ?? null;
      const matches: MatchCandidate[] = [];
      const full = [
        ...readable.filter((r) => r.samePage).sort((a, b) => b.score - a.score),
        ...readable.filter((r) => !r.samePage).sort((a, b) => b.score - a.score),
      ];
      for (const r of full.slice(0, gate.maxCandidates)) {
        matches.push({ ...toCandidate(r.issue, r.samePage), component: nameOf(r.meta), summary: await summaryFor(r.issue, r.meta) });
      }
      for (const r of context.slice(0, Math.min(REDACTED_CAP, gate.maxCandidates - matches.length))) {
        const name = nameOf(r.meta);
        matches.push({
          ...toCandidate(r.issue, true),
          component: name,
          url: null,
          redacted: true,
          joinable: false,
          summary: null,
          title: `Open report in ${name ?? 'this component'}`,
        });
      }
      return json({ matches });
    } catch {
      return json({ error: 'Matching unavailable. You can still send a new report.' }, 503);
    }
  }

  async function handleFollowUp(request: Request): Promise<Response> {
    if (!features.followUps || !linear || !config.linear) return json({ error: 'Not found' }, 404);
    if (!canSign) return signingUnavailable();
    if (!originAllowed(request)) return json({ error: 'Invalid origin' }, 403);
    const reporter = await reporterFor(request);
    if (!reporter) return json({ error: 'Unauthorized' }, 401);

    let body: Partial<FollowUpBody> | undefined;
    try {
      body = (await readBody(request, MAX_BODY_BYTES)) as Partial<FollowUpBody> | undefined;
    } catch (err) {
      return err instanceof RangeError ? json({ error: 'Follow-up too large' }, 413) : json({ error: 'Invalid JSON' }, 400);
    }
    const keys = body && typeof body === 'object' ? Object.keys(body) : [];
    if (
      !body || typeof body !== 'object' || Array.isArray(body) ||
      keys.some((k) => !['issue', 'detail', 'screenshots'].includes(k)) ||
      typeof body.issue !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(body.issue) ||
      typeof body.detail !== 'string' || body.detail.trim().length < 3 || body.detail.length > 10_000
    ) {
      return json({ error: 'issue and detail (3 to 10000 characters) are required' }, 422);
    }
    const screenshots = body.screenshots ?? [];
    if (!validScreenshots(screenshots)) {
      return json({ error: 'Attach up to 5 PNG, JPEG or WebP screenshots, maximum 3 MB each' }, 422);
    }

    const now = Date.now();
    for (const [id, at] of recentFollowUps) if (now - at >= FOLLOW_UP_COOLDOWN_MS) recentFollowUps.delete(id);
    if (recentFollowUps.has(reporter.id) || recentFollowUps.size >= 1000) {
      return json({ error: 'Please wait before trying again' }, 429);
    }

    let issue;
    try {
      issue = await getIssue(linear, body.issue);
    } catch (err) {
      if (err instanceof LinearError && err.notFound) issue = null;
      else return json({ error: 'Issue lookup failed' }, 502);
    }
    // Only the person who filed the report, as identified by the host's sign-in, may add to it.
    const followMeta = issue ? await metaOf(issue, 'follow-up') : null;
    if (!issue || !(await isReporterRef(followMeta?.reporterRef, issue.id, reporter.id))) {
      return json({ error: 'Only the original reporter can add details to a report' }, 403);
    }
    recentFollowUps.set(reporter.id, now);

    const errors: string[] = [];
    const uploaded = await uploadAll(screenshots);
    if (uploaded.failed) errors.push('Linear screenshot upload failed');
    try {
      const saved = await addComment(
        linear,
        issue.id,
        buildFollowUp({ reporterName: reporter.name, detail: body.detail, screenshotUrls: uploaded.urls }),
      );
      if (!saved) throw new Error('Linear comment failed');
    } catch (err) {
      log.error('linear_error', { message: externalErrorMessage(err) });
      return json({ error: `Linear: ${externalErrorMessage(err)}` }, 502);
    }

    let slackOk = false;
    const thread = followMeta?.thread ?? null;
    if (slack && thread) {
      slackOk = await sendToThread(
        thread.channelId,
        thread.threadTs,
        `Follow-up from ${reporter.name}`,
        `*Follow-up from ${slackEscape(reporter.name)}:*\n${slackEscape(truncate(body.detail.trim(), 2_500))}`,
        screenshots,
        errors,
      );
    }
    const result: BugReportResult = {
      linear_issue_id: issue.identifier,
      linear_issue_url: issue.url,
      slack_posted: slackOk,
      partial_error: errors.length > 0 ? errors.join('; ') : null,
    };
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

  /** The status line for the report's Slack message, from the issue's current state in Linear only. */
  async function renderStatus(issue: LinearIssue): Promise<{ mrkdwn: string; plain: string }> {
    const link = `<${issue.url}|${slackEscape(issue.identifier)}>`;
    const type = issue.state.type;
    const label = type === 'completed' ? 'Fixed' : type === 'canceled' ? 'Closed' : 'Status';
    let who: string;
    let plainWho: string;
    if (!issue.assignee) {
      who = 'unassigned';
      plainWho = 'unassigned';
    } else {
      const slackId = await slackIdFor(issue.assignee.email);
      const name = issue.assignee.name ?? issue.assignee.email ?? 'someone';
      who = slackId ? `<@${slackId}>` : `*${slackEscape(name)}*`;
      plainWho = name;
    }
    return {
      mrkdwn: `*${label}:* ${link} is *${slackEscape(issue.state.name)}* · Assignee: ${who}`,
      plain: `${label}: ${issue.identifier} is ${issue.state.name} · Assignee: ${plainWho}`,
    };
  }

  /** A name as plain text in Slack: one line, no mrkdwn formatting characters, at most 80 characters. */
  function plainName(name: string): string | null {
    return truncate(name.replace(/[\r\n\t]+/g, ' ').replace(/[*_~`|<>&]/g, '').replace(/\s+/g, ' ').trim(), 80) || null;
  }

  /** The thread reply posted once when an issue is completed or canceled. */
  function closeReply(
    issue: LinearIssue,
    reporterSlackId: string | null,
    actor: string | null,
  ): { mrkdwn: string; plain: string } {
    const fixed = issue.state.type === 'completed';
    const label = fixed ? 'Fixed' : 'Closed';
    const link = `<${issue.url}|${slackEscape(issue.identifier)}>`;
    const by = actor ? ` by ${actor}` : '';
    const plainBy = actor ? ` by ${actor}` : '';
    const reporter = reporterSlackId && isSlackUserId(reporterSlackId) ? `<@${reporterSlackId}> ` : '';
    const ask = fixed ? 'Please check it on your side and reply here if it still happens.' : 'Reply here if it still happens.';
    return {
      mrkdwn: `${reporter}*${label}:* ${link} is *${plainName(issue.state.name) ?? 'closed'}*${by}. ${ask}`,
      plain: `${label}: ${issue.identifier} is ${plainName(issue.state.name) ?? 'closed'}${plainBy}. ${ask}`,
    };
  }

  async function handleLinearWebhook(request: Request): Promise<Response> {
    const secret = config.linear?.webhookSecret;
    if (!features.linearSync || !secret || !linear || !slack) {
      return json({ error: 'Webhook not configured' }, 503);
    }
    if (!canSign) return signingUnavailable();

    const raw = await request.text();
    const received = (request.headers.get('linear-signature') ?? '').replace(/^sha256=/i, '');
    if (!received || !constantTimeEqual(received, await hmacHex(secret, raw))) {
      return json({ error: 'Invalid signature' }, 401);
    }

    let payload: {
      action?: string;
      type?: string;
      webhookTimestamp?: number | string;
      data?: { id?: string; state?: { type?: string } };
      updatedFrom?: { stateId?: string; assigneeId?: string | null };
      actor?: { type?: string; name?: string };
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
    const before = payload.updatedFrom;
    const stateChanged = !!before?.stateId;
    const assigneeChanged = !!before && Object.hasOwn(before, 'assigneeId');
    if (
      payload.type !== 'Issue' ||
      payload.action !== 'update' ||
      (!stateChanged && !assigneeChanged) ||
      !payload.data?.id
    ) {
      return json({ ok: true, ignored: true });
    }

    // A local short-circuit only. Correctness does not depend on it: the Slack side is convergent, so a
    // repeat, a concurrent delivery or a delivery to another process renders the same current state and
    // writes the same bytes. Recorded before any vendor call, and released when the update fails so
    // Linear's retry is not dropped.
    const deliveryKeys = [`sig:${received}`];
    const header = request.headers.get('linear-delivery');
    if (header) deliveryKeys.push(`delivery:${header}`);
    const nowMs = Date.now();
    for (const [id, at] of seenDeliveries) if (nowMs - at > DELIVERY_TTL_MS) seenDeliveries.delete(id);
    if (deliveryKeys.some((k) => seenDeliveries.has(k))) return json({ ok: true, duplicate: true });
    for (const k of deliveryKeys) seenDeliveries.set(k, nowMs);
    while (seenDeliveries.size > 5000) seenDeliveries.delete(seenDeliveries.keys().next().value as string);
    const release = (response: Response) => {
      for (const k of deliveryKeys) seenDeliveries.delete(k);
      return response;
    };

    // The event's own state is ignored. One read of the issue from Linear decides what is shown.
    let issue;
    try {
      issue = await getIssue(linear, payload.data.id);
    } catch {
      return release(json({ error: 'Issue lookup failed' }, 502));
    }
    // Only a signed rBug block names the report message. Anything else in the description is ignored.
    const hookMeta = issue ? await metaOf(issue, 'webhook') : null;
    let thread = hookMeta?.thread ?? null;
    // Issues filed before the signed block: the host may supply a parser, for status sync only. Never when
    // a block exists (valid or not), and only for a message in the configured channel, so an edited
    // description cannot send updates to another channel.
    if (!thread && !hookMeta && issue && features.legacyThread && config.slack
        && !issue.description?.includes('## rBug metadata')) {
      try {
        const legacy = features.legacyThread(issue.description ?? '');
        if (legacy && legacy.channelId === config.slack.channelId && /^\d{9,12}\.\d{4,8}$/.test(legacy.threadTs)) {
          thread = { channelId: legacy.channelId, threadTs: legacy.threadTs, reporterSlackId: null };
        }
      } catch {
        // A broken host parser means no sync for that issue, nothing else.
      }
    }
    if (!issue || !thread) return json({ ok: true, skipped: true });

    const { channelId, threadTs: ts } = thread;
    const status = await renderStatus(issue);
    try {
      const stored = await getMessage(slack, channelId, ts);
      if (!stored.ok) {
        log.error('slack_status_failed', { step: 'read', code: stored.error });
        return release(json({ error: 'Slack update failed' }, 502));
      }
      const updated = await updateMessage(slack, channelId, ts, withStatus(stored.value, status.mrkdwn, status.plain));
      if (!updated.ok) {
        log.error('slack_status_failed', { step: 'update', code: updated.error });
        return release(json({ error: 'Slack update failed' }, 502));
      }

      // Reactions and the close reply follow state changes only. An assignee change rewrites the status
      // line above and nothing else, so it can never claim a close (or credit its own actor for one).
      if (!stateChanged) return json({ ok: true });

      const type = issue.state.type;
      const want = type === 'completed' ? DONE_REACTION : type === 'canceled' ? features.canceledReaction : null;
      // Stale reactions go first and the wanted one last, so nothing can fail after rBug's close reaction
      // is added except the reply, which takes the reaction back.
      for (const name of [DONE_REACTION, features.canceledReaction].filter((n) => n !== want)) {
        const result = await removeReaction(slack, channelId, ts, name);
        if (!result.ok) {
          log.error('slack_status_failed', { step: 'unreact', code: result.error });
          return release(json({ error: 'Slack update failed' }, 502));
        }
      }
      if (want) {
        const result = await addReaction(slack, channelId, ts, want);
        if (!result.ok) {
          log.error('slack_status_failed', { step: 'react', code: result.error });
          return release(json({ error: 'Slack update failed' }, 502));
        }
        // One thread reply per close. rBug's own close reaction marks it: only the delivery that added the
        // reaction posts, so retries and concurrent deliveries stay silent, and a reopen (which removes the
        // reaction) followed by a new close posts again. Any failure posting takes the reaction back, so
        // Linear's retry adds it again and posts. Replies go only to a thread named in the signed block,
        // never to one a host parser read from an editable description.
        if (result.value.added && hookMeta?.thread) {
          // Credit the closer only when this event is the close now in Linear. A late delivery of an older
          // change still posts the reply, without a name it may have wrong.
          const actor = payload.actor?.type === 'user' && typeof payload.actor.name === 'string'
            && payload.data?.state?.type === issue.state.type
            ? plainName(payload.actor.name)
            : null;
          const reply = closeReply(issue, hookMeta.thread.reporterSlackId ?? null, actor);
          let posted = false;
          try {
            posted = await postThreadReply(slack, channelId, ts, reply.plain, reply.mrkdwn);
          } catch {
            posted = false;
          }
          if (!posted) {
            log.error('slack_status_failed', { step: 'reply' });
            const undone = await removeReaction(slack, channelId, ts, want).catch(() => null);
            // Without the rollback the retry sees the reaction and stays silent: say so, by code only.
            if (!undone?.ok) log.error('slack_close_reply_lost', { issue: issue.identifier });
            return release(json({ error: 'Slack update failed' }, 502));
          }
        }
      }
    } catch {
      return release(json({ error: 'Slack update failed' }, 502));
    }
    return json({ ok: true });
  }

  async function route(request: Request): Promise<Response> {
    const last = new URL(request.url).pathname.replace(/\/+$/, '').split('/').pop();
    if (request.method === 'GET' && last === 'config') return handleConfig(request);
    if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
    if (last === 'draft') return handleDraft(request);
    if (last === 'matches') return handleMatches(request);
    if (last === 'follow-up') return handleFollowUp(request);
    if (last === 'linear-webhook') return handleLinearWebhook(request);
    return handleReport(request);
  }

  return {
    fetch: route, handleReport, handleDraft, handleMatches, handleFollowUp, handleLinearWebhook, handleConfig,
  };
}
