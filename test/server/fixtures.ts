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
/** The dedicated signing secret every fixture app uses unless a test overrides or removes it. */
export const signingSecret = 'test-signing-secret-example-0123456789abcdef';

/** The Slack report message and its reactions, as the fake Slack stores them. Share one between apps. */
export interface SlackStore {
  message: { ts: string; text: string; blocks: unknown[] };
  reactions: Set<string>;
}

export function slackStore(): SlackStore {
  return {
    message: {
      ts: threadTs,
      text: 'P2 bug report submitted',
      blocks: [
        { type: 'header', block_id: 'h1', text: { type: 'plain_text', text: 'P2 bug report' } },
        { type: 'section', block_id: 'm1', text: { type: 'mrkdwn', text: '*Reporter:* Example Reporter' } },
      ],
    },
    reactions: new Set(),
  };
}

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
  /** The stored Slack report message and reactions. A fresh one per setup unless shared. */
  slack?: SlackStore;
  /** Slack error codes to answer per method, for example { 'chat.update': 'cant_update_message' }. */
  slackErrors?: Record<string, string>;
}

export function setup(config: Partial<BugAppConfig> = {}, options: ServiceOptions = {}) {
  const calls: Call[] = [];
  const store = options.slack ?? slackStore();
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
            return Response.json({ data: { issues: { nodes: ((options.samePage ?? []) as Array<{ id: string; description?: string }>).map(signNode) } } });
          case 'SimilarIssues':
            return Response.json({ data: { searchIssues: { nodes: ((options.search ?? []) as Array<{ id: string; description?: string }>).map(signNode) } } });
          case 'Issue':
            return Response.json({
              data: {
                issue: signNode({
                  ...issue,
                  ...(options.assignee !== undefined ? { assignee: options.assignee } : {}),
                  team: { id: linear.teamId },
                  project: null,
                  title: 'Example issue',
                  description: options.description ?? 'Example issue description',
                  state: options.state ?? { name: 'In progress', type: 'started' },
                }),
              },
            });
        }
        break;
      case linearUpload:
      case slackUpload:
        return new Response(null, { status: 200 });
      case slackApi + '/chat.postMessage':
        if (options.slackErrors?.['chat.postMessage']) return Response.json({ ok: false, error: options.slackErrors['chat.postMessage'] });
        return options.rejectDestinations
          ? Response.json({ ok: false, error: 'channel_not_found' })
          : Response.json({ ok: true, ts: threadTs });
      case slackApi + '/conversations.history': {
        if (options.slackErrors?.['conversations.history']) return Response.json({ ok: false, error: options.slackErrors['conversations.history'] });
        const ts = url.searchParams.get('latest');
        return Response.json({ ok: true, messages: ts === store.message.ts ? [structuredClone(store.message)] : [] });
      }
      case slackApi + '/chat.update': {
        if (options.slackErrors?.['chat.update']) return Response.json({ ok: false, error: options.slackErrors['chat.update'] });
        if (body.ts !== store.message.ts) return Response.json({ ok: false, error: 'message_not_found' });
        store.message = { ts: body.ts, text: body.text, blocks: body.blocks ?? [] };
        return Response.json({ ok: true });
      }
      case slackApi + '/reactions.add':
        if (options.slackErrors?.['reactions.add']) return Response.json({ ok: false, error: options.slackErrors['reactions.add'] });
        if (store.reactions.has(body.name)) return Response.json({ ok: false, error: 'already_reacted' });
        store.reactions.add(body.name);
        return Response.json({ ok: true });
      case slackApi + '/reactions.remove':
        if (options.slackErrors?.['reactions.remove']) return Response.json({ ok: false, error: options.slackErrors['reactions.remove'] });
        if (!store.reactions.has(body.name)) return Response.json({ ok: false, error: 'no_reaction' });
        store.reactions.delete(body.name);
        return Response.json({ ok: true });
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
    signingSecret,
    ...config,
  });

  return { app, calls, store };
}

const SIGN = '__SIGN__';

/**
 * A description shaped like one rBug writes, with a signed metadata block. The signature is a
 * placeholder that the fake Linear replaces with the real HMAC for the issue it returns, so a test can
 * build a description before it knows the issue id.
 */
export function rbugDescription(extra: string[] = [], options: { thread?: boolean; signed?: boolean } = {}): string {
  const { thread = true, signed = true } = options;
  return [
    '**Reporter:** Example Reporter',
    '**Severity:** P2',
    '',
    '## What happened',
    '',
    'The concierge list is cut off on small screens',
    ...(signed
      ? [
          '',
          '---',
          '## rBug metadata',
          ...(thread
            ? [
                '**Slack channel:** `' + channelId + '`',
                '**Slack thread ts:** `' + threadTs + '`',
                '**Reporter Slack:** `' + reporterSlackId + '`',
              ]
            : []),
          ...extra,
          '**rBug signature:** `' + SIGN + '`',
        ]
      : extra),
  ].join('\n');
}

import { createHmac } from 'node:crypto';

export function reporterRefFor(issueId: string, reporterId: string): string {
  return createHmac('sha256', signingSecret).update(`reporter:${issueId}:${reporterId}`).digest('hex');
}

/** The signature rBug computes for a metadata block, for tests that need a valid or tampered one. */
export function metaSignature(issueId: string, block: { channel?: string; ts?: string; slack?: string; component?: string; ref?: string; account?: string }): string {
  return createHmac('sha256', signingSecret)
    .update(['rbug-meta-v1', issueId, block.channel ?? '', block.ts ?? '', block.slack ?? '', block.component ?? '', block.ref ?? '', ...(block.account ? [`acct:${block.account}`] : [])].join('|'))
    .digest('hex');
}

/** Replaces the placeholder with the signature of the block as written, for the issue id it is returned under. */
export function signNode<T extends { id: string; description?: string | null }>(node: T): T {
  if (!node.description?.includes(SIGN)) return node;
  const at = node.description.lastIndexOf('## rBug metadata');
  const block = node.description.slice(at);
  const pick = (label: string) => new RegExp(`^\\*\\*${label}:\\*\\* \`([^\`]+)\``, 'm').exec(block)?.[1];
  const signature = metaSignature(node.id, {
    channel: pick('Slack channel'), ts: pick('Slack thread ts'), slack: pick('Reporter Slack'),
    component: pick('Component'), ref: pick('rBug reporter ref'), account: pick('Account'),
  });
  return { ...node, description: node.description.replace(SIGN, signature) };
}

/** The base64url form of an account id, as stored in the block. */
export const accountBlock = (id: string) => `**Account:** \`${Buffer.from(id).toString('base64url')}\``;
