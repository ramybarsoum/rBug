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
  assignee: { email: string | null } | null;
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
  if (!res.ok) throw new Error(`Linear API ${res.status}`);
  const body = (await res.json()) as { data?: T; errors?: unknown[] };
  if (!body.data || (Array.isArray(body.errors) && body.errors.length > 0)) {
    throw new Error('Linear request failed');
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
        assignee { email }
      }
    }`,
    { id },
  );
  return data.issue ?? null;
}

export interface DescriptionFields {
  reporterName: string;
  reporterEmail: string | null;
  tier: string;
  area: string | null;
  whatHappened: string;
  expected: string | null;
  route: string | null;
  url: string | null;
  userAgent: string | null;
  screenshotUrls: string[];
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

  const parts = [meta.join('\n'), `## What happened\n\n${f.whatHappened.trim()}`];
  if (f.expected?.trim()) parts.push(`## Expected\n\n${f.expected.trim()}`);
  if (f.screenshotUrls.length > 0) {
    parts.push(
      `## Screenshots\n\n${f.screenshotUrls.map((u, i) => `![screenshot ${i + 1}](${u})`).join('\n\n')}`,
    );
  }
  return parts.join('\n\n');
}
