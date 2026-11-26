import { expect, test } from 'vitest';
import {
  assetUrl, baseUrl, channelId, issue, linear, linearUpload, post, reporter,
  screenshot, setup, slackApi, slackUpload, threadTs,
} from './fixtures.js';

const report = { tier: 'P2', what_happened: 'The save button shows an error.' };

test('rejects a signed-out report without contacting providers', async () => {
  const { app, calls } = setup({ getReporter: () => null });
  expect((await app.handleReport(post(report))).status).toBe(401);
  expect(calls).toEqual([]);
});

test.each([
  { field: 'tier', input: { tier: 'P4' } },
  { field: 'what_happened', input: { what_happened: 'Too short' } },
  { field: 'area', input: { area: 'Unknown' } },
  { field: 'screenshot MIME type', input: { screenshots: [{ ...screenshot, mime: 'image/gif' }] } },
])('rejects an invalid $field', async ({ input }) => {
  const { app, calls } = setup({ areas: ['Settings'] });
  const response = await app.handleReport(post({ ...report, area: 'Settings', ...input }));
  expect(response.status).toBe(422);
  expect(calls).toEqual([]);
});

test('rejects malformed JSON', async () => {
  const { app, calls } = setup();
  const response = await app.handleReport(new Request(baseUrl, { method: 'POST', body: '{' }));
  expect(response.status).toBe(400);
  expect(calls).toEqual([]);
});

test('rejects an origin outside the allowlist', async () => {
  const { app, calls } = setup({ allowedOrigins: ['https://app.example'] });
  const request = post(report);
  request.headers.set('Origin', 'https://other.example');
  expect((await app.handleReport(request)).status).toBe(403);
  expect(calls).toEqual([]);
});

test('creates a Linear issue and Slack thread with the screenshot and saves the thread reference', async () => {
  const { app, calls } = setup();
  const response = await app.handleReport(post({ ...report, screenshots: [screenshot] }));
  expect(response.status).toBe(201);
  expect(await response.json()).toEqual({
    linear_issue_id: 'BUG-1',
    linear_issue_url: issue.url,
    slack_posted: true,
    partial_error: null,
  });

  const bytes = Uint8Array.from(Buffer.from(screenshot.base64, 'base64'));
  expect(calls.map(({ url, operation }) => operation ?? url.origin + url.pathname)).toEqual([
    'FileUpload', linearUpload, 'CreateIssue',
    slackApi + '/users.lookupByEmail', slackApi + '/chat.postMessage',
    slackApi + '/files.getUploadURLExternal', slackUpload,
    slackApi + '/files.completeUploadExternal', slackApi + '/users.lookupByEmail', 'UpdateIssue',
  ]);
  expect(calls[0]?.body).toMatchObject({
    variables: { contentType: screenshot.mime, filename: screenshot.filename, size: bytes.length },
  });
  expect(calls[1]).toMatchObject({ method: 'PUT', body: bytes });
  expect(calls[2]?.body).toMatchObject({
    variables: {
      input: {
        teamId: linear.teamId,
        priority: 3,
        labelIds: [linear.labelId],
        description: expect.stringContaining(`![screenshot 1](${assetUrl})`),
      },
    },
  });
  expect(calls[3]?.url.searchParams.get('email')).toBe(issue.assignee.email);
  expect(calls[4]?.body).toMatchObject({
    channel: channelId,
    text: expect.stringContaining('<@U123ABC>'),
  });
  expect(Object.fromEntries(calls[5]?.url.searchParams ?? [])).toEqual({
    filename: screenshot.filename,
    length: String(bytes.length),
  });
  expect(calls[6]).toMatchObject({ method: 'POST', body: bytes });
  expect(calls[7]?.body).toEqual({
    files: [{ id: 'F1', title: screenshot.filename }],
    channel_id: channelId,
    thread_ts: threadTs,
  });
  expect(calls[9]?.body).toMatchObject({
    variables: {
      id: issue.id,
      input: {
        description: expect.stringContaining(
          `**Slack channel:** \`${channelId}\`\n**Slack thread ts:** \`${threadTs}\``,
        ),
      },
    },
  });
});

test('returns partial success when only Slack is configured', async () => {
  const { app, calls } = setup({ linear: undefined });
  const response = await app.handleReport(post(report));
  expect(response.status).toBe(201);
  expect(await response.json()).toMatchObject({
    linear_issue_id: null,
    slack_posted: true,
    partial_error: 'Linear: not configured',
  });
  expect(calls.map(({ url }) => url.href)).toEqual([slackApi + '/chat.postMessage']);
});

test('returns 502 when both providers reject the report', async () => {
  const { app, calls } = setup({}, { rejectDestinations: true });
  const response = await app.handleReport(post(report));
  expect(response.status).toBe(502);
  expect(await response.json()).toMatchObject({
    linear_issue_id: null,
    slack_posted: false,
    partial_error: 'Linear: Linear API 503; Slack: post failed',
  });
  expect(calls.map(({ operation, url }) => operation ?? url.href)).toEqual([
    'CreateIssue', slackApi + '/chat.postMessage',
  ]);
});

test('uses the session reporter name and email for both destinations', async () => {
  const { app, calls } = setup({ getReporter: async () => reporter });
  const name = 'Example Override';
  const email = 'override@example.com';
  const response = await app.handleReport(post({
    ...report, name, email, reporter_name: name, reporter_email: email, reporter: { name, email },
  }));

  expect(response.status).toBe(201);
  const create = calls.find(({ operation }) => operation === 'CreateIssue');
  const slack = calls.find(({ url }) => url.href === slackApi + '/chat.postMessage');
  expect(create?.body).toMatchObject({
    variables: { input: { description: expect.stringContaining(`**Reporter:** ${reporter.name} (${reporter.email})`) } },
  });
  expect(slack?.body).toMatchObject({
    blocks: expect.arrayContaining([
      expect.objectContaining({
        text: expect.objectContaining({ text: expect.stringContaining(`*Reporter:* ${reporter.name}`) }),
      }),
      expect.objectContaining({
        text: expect.objectContaining({ text: expect.stringContaining(`*Email:* ${reporter.email}`) }),
      }),
    ]),
  });
  const outgoing = JSON.stringify(calls);
  expect(outgoing).not.toContain(name);
  expect(outgoing).not.toContain(email);
});
