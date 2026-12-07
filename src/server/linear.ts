import { neutralize } from './thread.js';
import { b64ToBytes, timeoutSignal } from './util.js';

const LINEAR_API = 'https://api.linear.app/graphql';

export interface LinearCtx {
  apiKey: string;
  fetch: typeof fetch;
}

export interface Screenshot {
  base64: string;
  filename: string;
  mime: string;
}

export interface LinearIssue {
  id: string;
  identifier: string;
  title: string;
  url: string;
  description: string | null;
  state: { name: string; type: string };
  assignee: { email: string | null; name?: string | null } | null;
  team?: { id: string } | null;
  project?: { id: string } | null;
  updatedAt?: string;
}

/** A Linear failure. `notFound` is true when Linear says the entity does not exist or the id is not valid. */
export class LinearError extends Error {
  constructor(message: string, readonly notFound = false, readonly status?: number) {
    super(message);
    this.name = 'LinearError';
  }
}

type GraphQLErrors = Array<{ message?: string; extensions?: { type?: string; code?: string } }>;

function isNotFound(errors: unknown): boolean {
  if (!Array.isArray(errors) || errors.length === 0) return false;
  return (errors as GraphQLErrors).every((e) => {
    const text = `${e.message ?? ''} ${e.extensions?.type ?? ''} ${e.extensions?.code ?? ''}`;
    return !/auth|forbidden|permission|rate/i.test(text) && /not found|invalid input|invalid id|does not exist/i.test(text);
  });
}

export async function linearRequest<T>(
  ctx: LinearCtx,
  query: string,
  variables: Record<string, unknown> = {},
): Promise<T> {
  const res = await ctx.fetch(LINEAR_API, {
    method: 'POST',
    headers: { Authorization: ctx.apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
    signal: timeoutSignal(),
  });
  if (!res.ok) {
    const failed = (await res.json().catch(() => null)) as { errors?: unknown } | null;
    throw new LinearError(`Linear API ${res.status}`, res.status < 500 && isNotFound(failed?.errors), res.status);
  }
  const body = (await res.json()) as { data?: T; errors?: unknown[] };
  if (!body.data || (Array.isArray(body.errors) && body.errors.length > 0)) {
    throw new LinearError('Linear request failed', isNotFound(body.errors));
  }
  return body.data;
}

/** Uploads one screenshot to Linear's file storage. Returns the asset URL, or null on failure. */
export async function uploadScreenshot(ctx: LinearCtx, shot: Screenshot): Promise<string | null> {
  const bytes = b64ToBytes(shot.base64);
  const data = await linearRequest<{
    fileUpload?: {
      uploadFile?: {
        uploadUrl: string;
        assetUrl: string;
        headers?: Array<{ key: string; value: string }>;
      };
    };
  }>(
    ctx,
    `mutation FileUpload($contentType: String!, $filename: String!, $size: Int!) {
      fileUpload(contentType: $contentType, filename: $filename, size: $size) {
        success
        uploadFile { uploadUrl assetUrl headers { key value } }
      }
    }`,
    { contentType: shot.mime, filename: shot.filename, size: bytes.length },
  );
  const upload = data.fileUpload?.uploadFile;
  if (!upload) return null;

  const headers: Record<string, string> = {
    'Content-Type': shot.mime,
    'Cache-Control': 'public, max-age=31536000',
  };
  for (const h of upload.headers ?? []) headers[h.key] = h.value;

  const put = await ctx.fetch(upload.uploadUrl, {
    method: 'PUT',
    headers,
    body: bytes,
    signal: timeoutSignal(),
  });
  return put.ok ? upload.assetUrl : null;
}

export interface CreateIssueInput {
  teamId: string;
  title: string;
  description: string;
  priority: number;
  projectId?: string;
  stateId?: string;
  labelId?: string;
  assigneeId?: string;
}

export async function createIssue(
  ctx: LinearCtx,
  input: CreateIssueInput,
): Promise<{ id: string; identifier: string; url: string; assigneeEmail: string | null }> {
  const { labelId, ...rest } = input;
  const data = await linearRequest<{
    issueCreate?: {
      issue?: {
        id: string;
        identifier: string;
        url: string;
        assignee?: { email?: string | null } | null;
      };
    };
  }>(
    ctx,
    `mutation CreateIssue($input: IssueCreateInput!) {
      issueCreate(input: $input) {
        success
        issue { id identifier url assignee { email } }
      }
    }`,
    { input: { ...rest, ...(labelId ? { labelIds: [labelId] } : {}) } },
  );
  const issue = data.issueCreate?.issue;
  if (!issue) throw new Error('Linear issue creation failed');
  return {
    id: issue.id,
    identifier: issue.identifier,
    url: issue.url,
    assigneeEmail: issue.assignee?.email ?? null,
  };
}

export async function updateDescription(
  ctx: LinearCtx,
  issueId: string,
  description: string,
): Promise<boolean> {
  const data = await linearRequest<{ issueUpdate?: { success?: boolean } }>(
    ctx,
    `mutation UpdateIssue($id: String!, $input: IssueUpdateInput!) {
      issueUpdate(id: $id, input: $input) { success }
    }`,
    { id: issueId, input: { description } },
  );
  return !!data.issueUpdate?.success;
}

export async function getIssue(ctx: LinearCtx, id: string): Promise<LinearIssue | null> {
  const data = await linearRequest<{ issue?: LinearIssue | null }>(
    ctx,
    `query Issue($id: String!) {
      issue(id: $id) {
        id identifier title url description
        state { name type }
        assignee { email name }
        team { id }
        project { id }
      }
    }`,
    { id },
  );
  return data.issue ?? null;
}

/** The router's decision, as written into the issue. */
export interface RoutingInfo {
  componentId: string | null;
  componentName: string | null;
  layer: string | null;
  /** Role and, when known, who it resolved to. */
  assignee: string;
  reason: string;
  signals: string[];
}

export interface DescriptionFields {
  reporterName: string;
  reporterEmail: string | null;
  tier: string;
  area?: string | null;
  whatHappened: string;
  expected: string | null;
  route: string | null;
  url: string | null;
  userAgent: string | null;
  screenshotUrls: string[];
  /** Formatted steps, one per line. Omitted when the steps module is off. */
  steps?: string[];
  routing?: RoutingInfo | null;
  /** The screen capture's time, path and tries, already validated. */
  capture?: { ms: number; path: 'plain' | 'shifted' | 'plain-after-shifted'; attempts: number; failed?: boolean } | null;
}

function stepsSection(steps: string[] | undefined): string[] {
  if (!steps?.length) return [];
  // A leading "Failed: ..." summary sits above the numbered, chronological steps.
  const failed = steps[0]!.startsWith('Failed: ') ? steps[0]! : null;
  const rest = failed ? steps.slice(1) : steps;
  return [`## Steps\n\n${failed ? `**${failed}**\n\n` : ''}${rest.map((line, i) => `${i + 1}. ${line}`).join('\n')}`];
}

function routingSection(routing: RoutingInfo | null | undefined): string[] {
  if (!routing) return [];
  const lines = [
    `**Component:** ${routing.componentId ? `\`${routing.componentId}\` (${routing.componentName ?? routing.componentId})` : 'none'}`,
    `**Layer:** ${routing.layer ?? 'unknown'}`,
    `**Assignee:** ${routing.assignee}`,
    `**Reason:** ${routing.reason}`,
    `**Signals:** ${routing.signals.join(', ')}`,
  ];
  return [`## Routing\n\n${lines.join('\n')}`];
}

export function buildDescription(f: DescriptionFields): string {
  const reporter = f.reporterEmail && f.reporterEmail !== f.reporterName
    ? `${f.reporterName} (${f.reporterEmail})`
    : f.reporterName;
  const meta = [`**Reporter:** ${reporter}`, `**Severity:** ${f.tier}`];
  if (f.area) meta.push(`**Area:** ${f.area}`);
  if (f.route) meta.push(`**Page:** \`${f.route}\``);
  if (f.url) meta.push(`**URL:** ${f.url}`);
  if (f.userAgent) meta.push(`**Browser:** ${f.userAgent}`);
  if (f.capture) {
    const tries = `${f.capture.attempts} ${f.capture.attempts === 1 ? 'try' : 'tries'}`;
    meta.push(`**Screenshot capture:** ${f.capture.failed ? 'failed after ' : ''}${(f.capture.ms / 1000).toFixed(1)} s, ${f.capture.path}, ${tries}`);
  }

  const parts = [meta.join('\n'), `## What happened\n\n${neutralize(f.whatHappened.trim())}`];
  if (f.expected?.trim()) parts.push(`## Expected\n\n${neutralize(f.expected.trim())}`);
  parts.push(...stepsSection(f.steps), ...routingSection(f.routing));
  if (f.screenshotUrls.length > 0) {
    parts.push(
      `## Screenshots\n\n${f.screenshotUrls.map((u, i) => `![screenshot ${i + 1}](${u})`).join('\n\n')}`,
    );
  }
  return parts.join('\n\n');
}

export async function addComment(ctx: LinearCtx, issueId: string, body: string): Promise<boolean> {
  const data = await linearRequest<{ commentCreate?: { success?: boolean } }>(
    ctx,
    `mutation AddComment($input: CommentCreateInput!) {
      commentCreate(input: $input) { success }
    }`,
    { input: { issueId, body } },
  );
  return !!data.commentCreate?.success;
}

function screenshotsSection(urls: string[]): string[] {
  return urls.length > 0
    ? [`## Screenshots\n\n${urls.map((u, i) => `![screenshot ${i + 1}](${u})`).join('\n\n')}`]
    : [];
}

function whoLine(name: string, email: string | null): string {
  return email && email !== name ? `${name} (${email})` : name;
}

export interface AlsoReportedFields {
  reporterName: string;
  reporterEmail: string | null;
  tier: string;
  whatHappened: string;
  expected: string | null;
  route: string | null;
  steps?: string[];
  screenshotUrls: string[];
}

/** The comment added to an existing issue when someone picks "same problem". */
export function buildAlsoReported(f: AlsoReportedFields): string {
  const meta = [`**Also reported by:** ${whoLine(f.reporterName, f.reporterEmail)}`, `**Severity:** ${f.tier}`];
  if (f.route) meta.push(`**Page:** \`${f.route}\``);
  const parts = [meta.join('\n'), `## What happened\n\n${neutralize(f.whatHappened.trim())}`];
  if (f.expected?.trim()) parts.push(`## Expected\n\n${neutralize(f.expected.trim())}`);
  parts.push(...stepsSection(f.steps), ...screenshotsSection(f.screenshotUrls));
  return parts.join('\n\n');
}

export interface FollowUpFields {
  reporterName: string;
  detail: string;
  screenshotUrls: string[];
}

/** The comment added to an issue when its reporter adds detail. */
export function buildFollowUp(f: FollowUpFields): string {
  return [
    `**Follow-up from the reporter:** ${f.reporterName}`,
    `## Added detail\n\n${neutralize(f.detail.trim())}`,
    ...screenshotsSection(f.screenshotUrls),
  ].join('\n\n');
}

export async function updateTitle(ctx: LinearCtx, issueId: string, title: string): Promise<boolean> {
  const data = await linearRequest<{ issueUpdate?: { success?: boolean } }>(
    ctx,
    `mutation UpdateIssueTitle($id: String!, $input: IssueUpdateInput!) {
      issueUpdate(id: $id, input: $input) { success }
    }`,
    { id: issueId, input: { title } },
  );
  return !!data.issueUpdate?.success;
}
