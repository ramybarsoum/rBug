import type { BugAppConfig, Reporter } from './config.js';
import { draftFromScreenshot, isBoundedPng } from './draft.js';
import {
  findSimilarIssues,
  isJoinable,
  issueComponentId,
  issueReporterEmail,
  parseMatchInput,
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
import {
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
  type OwnershipRegistry,
} from './ownership.js';
import { routeOwner } from './route-owner.js';
import {
  firstSentence,
  generatePhrase,
  isVagueTitle,
  SummaryCache,
  type TitleModel,
} from './titles.js';
import {
  isSlackUserId,
  lookupUserByEmail,
  postReport,
  postThreadReply,
  uploadToThread,
  type SlackCtx,
} from './slack.js';
import {
  appendReporterRef,
  appendThreadMetadata,
  extractReporterRef,
  extractThreadMetadata,
} from './thread.js';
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
const SLACK_STEP_LINES = 8;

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
  const linear: LinearCtx | null = config.linear
    ? { apiKey: config.linear.apiKey, fetch: doFetch }
    : null;
  const slack: SlackCtx | null = config.slack
    ? { botToken: config.slack.botToken, fetch: doFetch }
    : null;
  const directory = linear && ownership ? createUserDirectory(linear) : null;
  const recentDrafts = new Map<string, number>();
  const recentFollowUps = new Map<string, number>();
  const titleModel: TitleModel | null = config.openai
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
    return ownership && route ? routeOwner(ownership, null, { text: '', route }).componentId : null;
  }

  /**
   * The read gate for duplicates. 'full': reports the reporter filed, or that canRead allows.
   * 'redacted': without canRead, same component as the new report, no report text. null: not visible.
   */
  async function readAccess(
    reporter: Reporter,
    issue: LinearIssue,
    newComponentId: string | null,
  ): Promise<'full' | 'redacted' | null> {
    const gate = features.duplicates;
    if (!gate) return null;
    const email = issueReporterEmail(issue.description);
    const stored = extractReporterRef(issue.description);
    const own =
      (!!email && !!reporter.email && email.toLowerCase() === reporter.email.toLowerCase()) ||
      (!!stored && constantTimeEqual(stored, await reporterRef(issue.id, reporter.id)));
    if (own) return 'full';
    const componentId = issueComponentId(issue.description);
    if (gate.canRead) {
      try {
        return (await gate.canRead(reporter, { issueId: issue.id, componentId, reporterEmail: email })) ? 'full' : null;
      } catch {
        return null;
      }
    }
    return componentId && componentId === newComponentId ? 'redacted' : null;
  }

  /** One plain line for a readable candidate. Only vague titles get a generated summary, once per change. */
  async function summaryFor(issue: LinearIssue): Promise<string | null> {
    const gate = features.duplicates;
    if (!gate) return null;
    const own = firstSentence(issue.description?.split('## What happened\n')[1]?.split('\n## ')[0]);
    if (!titleModel) return own;
    if (!isVagueTitle(issue.title)) return null;
    const key = `${issue.id}:${issue.updatedAt ?? ''}`;
    let phrase = summaries.get(key);
    if (phrase === undefined) {
      phrase = await generatePhrase(titleModel, 'summary', { description: own ? issue.description!.split('## What happened\n')[1]!.split('\n## ')[0]!.trim() : issue.title }, 140);
      summaries.set(key, phrase);
      if (phrase && gate.rewriteVagueTitles && linear) {
        const tier = issue.description?.match(/^\*\*Severity:\*\* (P\d)/m)?.[1];
        const component = issueComponentId(issue.description);
        const name = ownership?.components.find((c) => c.id === component)?.name;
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
      features: clientFeatures(features),
    };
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
      if (!features.steps) return json({ error: 'steps is not enabled' }, 422);
      const parsed = parseEvidence(body.evidence, features.steps);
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

    const url = typeof body.current_url === 'string' ? truncate(body.current_url, 500) : null;
    const route = routeOnly(url);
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
    if (linear && config.linear) {
      const uploaded = await uploadAll(screenshots);
      if (uploaded.failed) errors.push('Linear screenshot upload failed');
      const owner = await decideOwner(request, route, summary, body.what_happened);

      // A clear title from the description and a short evidence summary (never the screenshot).
      // Any failure keeps today's title, and nothing here can block the report.
      const label = owner?.routing.componentName ?? (areas.length && area ? area : null);
      const labelled = `[${body.tier}] ${label ? `${label}: ` : ''}`;
      let title = `[${body.tier}] ${areas.length && area ? `${area}: ` : ''}${truncate(body.what_happened.trim().split('\n')[0], 80)}`;
      if (titleModel) {
        const budget = 90 - labelled.length;
        const phrase = budget >= 20
          ? await generatePhrase(titleModel, 'title', {
              description: [body.what_happened, expected].filter(Boolean).join('\n'),
              evidence: steps,
            }, budget)
          : null;
        if (phrase) title = `${labelled}${phrase}`;
      }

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
      const owner = await decideOwner(request, route, summary, body.what_happened);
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

    // 3) Save the Slack thread and reporter reference on the Linear issue, so later events need no database.
    if (linear && issue && description) {
      const hasThread = !!(config.slack && threadTs);
      if (hasThread || features.followUps) {
        try {
          let updated = description;
          if (config.slack && threadTs) {
            const reporterSlackId = await slackIdFor(reporter.email);
            updated = appendThreadMetadata(
              updated,
              { channelId: config.slack.channelId, threadTs, reporterSlackId },
              config.slack.workspaceUrl,
            );
          }
          if (features.followUps) {
            updated = appendReporterRef(updated, await reporterRef(issue.id, reporter.id));
          }
          const saved = await updateDescription(linear, issue.id, updated);
          if (!saved) errors.push(hasThread ? 'Linear: Slack thread link not saved' : 'Linear: reporter reference not saved');
        } catch (err) {
          errors.push(
            `Linear: ${hasThread ? 'Slack thread link' : 'reporter reference'} not saved (${externalErrorMessage(err)})`,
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
    return hmacHex(config.linear?.apiKey ?? '', `reporter:${issueId}:${reporterId}`);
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
    if (!linear || !config.linear) return json({ error: 'Linear is not configured' }, 503);
    let target;
    try {
      target = await getIssue(linear, input.issueId);
    } catch {
      return json({ error: 'Issue lookup failed' }, 502);
    }
    if (!target || !isJoinable(target, config.linear.teamId)) {
      return json({ error: 'That report is closed or unavailable. Send a new report instead.' }, 409);
    }

    // Joining needs full read access. Redacted candidates are context only. Enforced here, not just in the UI.
    if ((await readAccess(reporter, target, componentFor(input.route))) !== 'full') {
      return json({ error: 'You cannot add to that report' }, 403);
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
    const thread = extractThreadMetadata(target.description);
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

    const componentId = componentFor(input.route);
    try {
      const ranked = await findSimilarIssues(linear, {
        teamId: config.linear.teamId,
        route: input.route,
        componentId,
        description: input.description,
        lookbackDays: features.duplicates.lookbackDays,
      });
      const matches: MatchCandidate[] = [];
      for (const { issue, ...candidate } of ranked) {
        if (matches.length >= features.duplicates.maxCandidates) break;
        const access = await readAccess(reporter, issue, componentId);
        if (!access) continue;
        const name = ownership?.components.find((c) => c.id === candidate.component)?.name ?? candidate.component;
        if (access === 'redacted') {
          matches.push({
            ...candidate,
            component: name,
            url: null,
            redacted: true,
            joinable: false,
            summary: null,
            title: `Open report in ${name ?? 'this component'}`,
          });
        } else {
          matches.push({ ...candidate, component: name, summary: await summaryFor(issue) });
        }
      }
      return json({ matches });
    } catch {
      return json({ error: 'Matching unavailable. You can still send a new report.' }, 503);
    }
  }

  async function handleFollowUp(request: Request): Promise<Response> {
    if (!features.followUps || !linear || !config.linear) return json({ error: 'Not found' }, 404);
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
    } catch {
      return json({ error: 'Issue lookup failed' }, 502);
    }
    // Only the person who filed the report, as identified by the host's sign-in, may add to it.
    const stored = extractReporterRef(issue?.description);
    const expectedRef = issue ? await reporterRef(issue.id, reporter.id) : '';
    if (!issue || !stored || !constantTimeEqual(stored, expectedRef)) {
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
    const thread = extractThreadMetadata(issue.description);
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

  async function handleLinearWebhook(request: Request): Promise<Response> {
    const secret = config.linear?.webhookSecret;
    if (!features.linearSync || !secret || !linear || !slack) {
      return json({ error: 'Webhook not configured' }, 503);
    }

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
      updatedFrom?: {
        stateId?: string;
        assigneeId?: string | null;
        completedAt?: string | null;
        canceledAt?: string | null;
      };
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
    const stateName = slackEscape(issue.state.name);
    let text: string;
    let mrkdwn: string;
    if (stateChanged) {
      const done = issue.state.type === 'completed';
      const closed = issue.state.type === 'canceled';
      const reopened = !done && !closed && !!(before?.completedAt || before?.canceledAt);
      const mention = done && isSlackUserId(thread.reporterSlackId) ? `<@${thread.reporterSlackId}> ` : '';
      text = `${issue.identifier} is now ${issue.state.name}`;
      mrkdwn = done
        ? `${mention}Fixed: ${link} is now *${stateName}*.`
        : closed
          ? `Closed: ${link} is now *${stateName}*.`
          : reopened
            ? `Reopened: ${link} is now *${stateName}*.`
            : `Status update: ${link} is now *${stateName}*.`;
    } else {
      const slackId = await slackIdFor(issue.assignee?.email);
      const who = !issue.assignee
        ? 'unassigned'
        : slackId ? `assigned to <@${slackId}>` : `assigned to *${slackEscape(issue.assignee.name ?? issue.assignee.email ?? 'someone')}*`;
      text = `${issue.identifier} is ${issue.assignee ? 'now assigned' : 'now unassigned'}`;
      mrkdwn = `Assignee changed: ${link} is now ${who}.`;
    }
    try {
      const posted = await postThreadReply(slack, thread.channelId, thread.threadTs, text, mrkdwn);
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
    if (last === 'matches') return handleMatches(request);
    if (last === 'follow-up') return handleFollowUp(request);
    if (last === 'linear-webhook') return handleLinearWebhook(request);
    return handleReport(request);
  }

  return {
    fetch: route, handleReport, handleDraft, handleMatches, handleFollowUp, handleLinearWebhook, handleConfig,
  };
}
