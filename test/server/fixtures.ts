import { createBugApp, type BugAppConfig } from '../../src/server/index.js';

export const baseUrl = 'https://app.example/api/bug-report';
export const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
export const screenshot = { base64: png, filename: 'screen.png', mime: 'image/png' };
export const graphql = 'https://api.linear.app/graphql';
export const slackApi = 'https://slack.com/api';
export const openaiApi = 'https://api.openai.com/v1/chat/completions';
export const linearUpload = 'https://uploads.example/put';
export const slackUpload = 'https://uploads.example/slack';
export const assetUrl = 'https://uploads.example/asset.png';
export const channelId = 'C123ABC';
export const threadTs = '1700000000.000100';
export const webhookSecret = 'webhook-example';
export const reporter = { id: 'reporter-example', name: 'Example Reporter', email: 'reporter@example.com' };
export const reporterSlackId = 'U456ABC';
export const issue = {
  id: '11111111-1111-1111-1111-111111111111',
  identifier: 'BUG-1',
  url: 'https://linear.app/acme/issue/BUG-1',
  assignee: { email: 'dev@example.com' },
};
export const linear = { apiKey: 'lin-api-example', teamId: 'team-example', labelId: 'label-example', webhookSecret };
export const draftDescription = 'The page shows a red error banner.';

export function post(body: unknown, suffix = '') {
  return new Request(baseUrl + suffix, { method: 'POST', body: JSON.stringify(body) });
}

interface Call {
  url: URL;
  method: string | undefined;
  body: unknown;
  operation?: string;
}

interface ServiceOptions {
  rejectDestinations?: boolean;
  description?: string;
  state?: { name: string; type: string };
  /** Linear users returned by the `Users` query. */
  users?: Array<{ id: string; email: string | null; active: boolean }>;
  /** Make the `Users` query fail. */
  usersFail?: boolean;
  /** Issues returned by the same-page query and by Linear search. */
  samePage?: unknown[];
  search?: unknown[];
  assignee?: { email: string | null; name?: string } | null;
  /** Reply to title and summary requests: text, or 'fail' for a provider error. */
  titleReply?: string | 'fail';
}

export function setup(config: Partial<BugAppConfig> = {}, options: ServiceOptions = {}) {
  const calls: Call[] = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body;
    const call: Call = { url, method: init?.method, body };
    calls.push(call);
    const endpoint = url.origin + url.pathname;

    switch (endpoint) {
      case graphql:
        call.operation = /(?:mutation|query) (\w+)/.exec(body.query)?.[1];
        switch (call.operation) {
          case 'FileUpload':
            return Response.json({
              data: { fileUpload: { success: true, uploadFile: { uploadUrl: linearUpload, assetUrl, headers: [] } } },
            });
          case 'CreateIssue':
            return options.rejectDestinations
              ? Response.json({}, { status: 503 })
              : Response.json({ data: { issueCreate: { success: true, issue } } });
          case 'UpdateIssue':
            return Response.json({ data: { issueUpdate: { success: true } } });
          case 'Users':
            return options.usersFail
              ? Response.json({}, { status: 503 })
              : Response.json({
                  data: {
                    users: {
                      nodes: options.users ?? [{ id: 'user-a', email: 'dev@example.com', active: true }],
                      pageInfo: { hasNextPage: false, endCursor: null },
                    },
                  },
                });
          case 'UpdateIssueTitle':
            return Response.json({ data: { issueUpdate: { success: true } } });
          case 'AddComment':
            return Response.json({ data: { commentCreate: { success: true } } });
          case 'SamePageIssues':
            return Response.json({ data: { issues: { nodes: options.samePage ?? [] } } });
          case 'SimilarIssues':
            return Response.json({ data: { searchIssues: { nodes: options.search ?? [] } } });
          case 'Issue':
            return Response.json({
              data: {
                issue: {
                  ...issue,
                  ...(options.assignee !== undefined ? { assignee: options.assignee } : {}),
                  team: { id: linear.teamId },
                  project: null,
                  title: 'Example issue',
                  description: options.description ?? 'Example issue description',
                  state: options.state ?? { name: 'In progress', type: 'started' },
                },
              },
            });
        }
        break;
      case linearUpload:
      case slackUpload:
        return new Response(null, { status: 200 });
      case slackApi + '/chat.postMessage':
        return options.rejectDestinations
          ? Response.json({ ok: false, error: 'channel_not_found' })
          : Response.json({ ok: true, ts: threadTs });
      case slackApi + '/users.lookupByEmail': {
        const email = url.searchParams.get('email');
        if (email === issue.assignee.email) return Response.json({ ok: true, user: { id: 'U123ABC' } });
        if (email === reporter.email) return Response.json({ ok: true, user: { id: reporterSlackId } });
        return Response.json({ ok: false, error: 'users_not_found' });
      }
      case slackApi + '/files.getUploadURLExternal':
        return Response.json({ ok: true, upload_url: slackUpload, file_id: 'F1' });
      case slackApi + '/files.completeUploadExternal':
        return Response.json({ ok: true });
      case openaiApi:
        if (/^Write a/.test(body.messages?.[0]?.content ?? '')) {
          if (options.titleReply === undefined || options.titleReply === 'fail') return Response.json({}, { status: 503 });
          return Response.json({ choices: [{ message: { content: options.titleReply } }] });
        }
        return Response.json({
          choices: [{ message: { content: JSON.stringify({ clearVisualBug: true, description: draftDescription }) } }],
        });
    }
    throw new Error(`Unexpected test request to ${url.href}`);
  };

  const app = createBugApp({
    getReporter: () => reporter,
    linear,
    slack: { botToken: 'xoxb-example', channelId },
    fetch: fakeFetch,
    logger: { warn() {}, error() {} },
    ...config,
  });

  return { app, calls };
}

/** A description shaped like one rBug writes, with a saved Slack thread. */
export function rbugDescription(extra: string[] = []): string {
  return [
    '**Reporter:** Example Reporter',
    '**Severity:** P2',
    '',
    '## What happened',
    '',
    'The concierge list is cut off on small screens',
    '',
    '---',
    '## Slack thread sync',
    '**Slack channel:** `' + channelId + '`',
    '**Slack thread ts:** `' + threadTs + '`',
    '**Reporter Slack:** `' + reporterSlackId + '`',
    ...extra,
  ].join('\n');
}

import { createHmac } from 'node:crypto';

export function reporterRefFor(issueId: string, reporterId: string): string {
  return createHmac('sha256', linear.apiKey).update(`reporter:${issueId}:${reporterId}`).digest('hex');
}
