import type { Screenshot } from './linear.js';
import { b64ToBytes, slackEscape, timeoutSignal, TIER_EMOJI, type Tier } from './util.js';

const SLACK_API = 'https://slack.com/api';
const SECTION_MAX = 2_900;
const SLACK_USER_ID = /^[UW][A-Z0-9]+$/;

export interface SlackCtx {
  botToken: string;
  fetch: typeof fetch;
}

export function isSlackUserId(value: string | null | undefined): value is string {
  return !!value && SLACK_USER_ID.test(value);
}

async function slackCall<T extends { ok?: boolean; error?: string }>(
  ctx: SlackCtx,
  method: string,
  init: { body?: unknown; query?: Record<string, string> } = {},
): Promise<T> {
  const qs = init.query ? `?${new URLSearchParams(init.query)}` : '';
  const res = await ctx.fetch(`${SLACK_API}/${method}${qs}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${ctx.botToken}`,
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(init.body ? { body: JSON.stringify(init.body) } : {}),
    signal: timeoutSignal(),
  });
  if (!res.ok) throw new Error(`Slack ${method} ${res.status}`);
  return (await res.json()) as T;
}

/** Splits long text into Slack section blocks, which cap at 3000 characters each. */
function sectionBlocks(label: string, text: string): unknown[] {
  const escaped = slackEscape(text);
  const prefix = `*${label}:*\n`;
  const size = SECTION_MAX - prefix.length;
  const blocks: unknown[] = [];
  for (let start = 0; start < escaped.length; start += size) {
    blocks.push({
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `${start === 0 ? prefix : `*${label} (continued):*\n`}${escaped.slice(start, start + size)}`,
      },
    });
  }
  return blocks;
}

export interface SlackReport {
  tier: Tier;
  area?: string | null;
  reporterName: string;
  reporterEmail: string | null;
  whatHappened: string;
  expected: string | null;
  route: string | null;
  url: string | null;
  issue: { identifier: string; url: string } | null;
  assigneeSlackId: string | null;
  /** One line from the router, shown under "Assigned engineer". */
  routingReason?: string | null;
  /** At most 8 formatted step lines plus a pointer to Linear. Omitted when the steps module is off. */
  steps?: string[] | null;
}

export async function postReport(
  ctx: SlackCtx,
  channelId: string,
  r: SlackReport,
): Promise<{ ok: boolean; ts: string | null; error?: string }> {
  const mention = r.assigneeSlackId ? `<@${r.assigneeSlackId}>` : null;
  const heading = r.area ? `${r.tier}: ${r.area}` : `${r.tier} bug report`;
  const meta = [`*Reporter:* ${slackEscape(r.reporterName)}`];
  if (mention) meta.push(`*Assigned engineer:* ${mention}`);
  if (r.routingReason) meta.push(`*Routing:* ${slackEscape(r.routingReason.length > 300 ? `${r.routingReason.slice(0, 299)}…` : r.routingReason)}`);
  if (r.reporterEmail && r.reporterEmail !== r.reporterName) {
    meta.push(`*Email:* ${slackEscape(r.reporterEmail)}`);
  }
  // The link carries the whole address; the label is cut, so a long address can't push the section
  // over Slack's 3000-character limit.
  if (r.url) meta.push(`*URL:* <${r.url}|${slackEscape(r.url.length > 80 ? `${r.url.slice(0, 79)}…` : r.url)}>`);
  if (r.route) meta.push(`*Route:* ${slackEscape(r.route.length > 200 ? `${r.route.slice(0, 199)}…` : r.route)}`);
  meta.push(
    r.issue
      ? `*Linear:* <${r.issue.url}|${slackEscape(r.issue.identifier)}>`
      : '*Linear:* issue not created',
  );

  const blocks: unknown[] = [
    { type: 'header', text: { type: 'plain_text', text: `${TIER_EMOJI[r.tier]} ${heading}` } },
    { type: 'section', text: { type: 'mrkdwn', text: meta.join('\n') } },
    { type: 'divider' },
    ...sectionBlocks('What happened', r.whatHappened.trim()),
    ...(r.expected?.trim() ? sectionBlocks('Expected', r.expected.trim()) : []),
    ...(r.steps?.length ? sectionBlocks('Steps', r.steps.join('\n')) : []),
  ];

  const body = await slackCall<{ ok?: boolean; error?: string; ts?: string }>(
    ctx,
    'chat.postMessage',
    {
      body: {
        channel: channelId,
        text: `${heading} submitted${mention ? ` · Assigned engineer: ${mention}` : ''}`,
        blocks,
      },
    },
  );
  return body.ok ? { ok: true, ts: body.ts ?? null } : { ok: false, ts: null, error: body.error };
}

/** Uploads a file into a thread with Slack's three-step external upload flow. */
export async function uploadToThread(
  ctx: SlackCtx,
  channelId: string,
  threadTs: string,
  shot: Screenshot,
): Promise<boolean> {
  const bytes = b64ToBytes(shot.base64);
  const target = await slackCall<{
    ok?: boolean;
    error?: string;
    upload_url?: string;
    file_id?: string;
  }>(ctx, 'files.getUploadURLExternal', {
    query: { filename: shot.filename, length: String(bytes.length) },
  });
  if (!target.ok || !target.upload_url || !target.file_id) return false;

  const put = await ctx.fetch(target.upload_url, {
    method: 'POST',
    body: bytes,
    signal: timeoutSignal(),
  });
  if (!put.ok) return false;

  const done = await slackCall<{ ok?: boolean; error?: string }>(
    ctx,
    'files.completeUploadExternal',
    {
      body: {
        files: [{ id: target.file_id, title: shot.filename }],
        channel_id: channelId,
        thread_ts: threadTs,
      },
    },
  );
  return !!done.ok;
}

export async function postThreadReply(
  ctx: SlackCtx,
  channelId: string,
  threadTs: string,
  text: string,
  mrkdwn: string,
): Promise<boolean> {
  const body = await slackCall<{ ok?: boolean; error?: string }>(ctx, 'chat.postMessage', {
    body: {
      channel: channelId,
      thread_ts: threadTs,
      text,
      blocks: [{ type: 'section', text: { type: 'mrkdwn', text: mrkdwn } }],
    },
  });
  return !!body.ok;
}

/** Resolves an email to an active, human Slack user id. Needs the users:read.email scope. */
export async function lookupUserByEmail(ctx: SlackCtx, email: string): Promise<string | null> {
  const body = await slackCall<{
    ok?: boolean;
    error?: string;
    user?: { id?: string; deleted?: boolean; is_bot?: boolean };
  }>(ctx, 'users.lookupByEmail', { query: { email } });
  const user = body.user;
  if (!body.ok || !user || user.deleted || user.is_bot || !isSlackUserId(user.id)) return null;
  return user.id;
}

/** The stored parent message: its fallback text and blocks, exactly as Slack returns them. */
export interface SlackMessage {
  text: string;
  blocks: unknown[];
}

export type SlackResult<T = undefined> = { ok: true; value: T } | { ok: false; error: string };

/** Reads one message by its ts. Needs channels:history (public) or groups:history (private). */
export async function getMessage(ctx: SlackCtx, channelId: string, ts: string): Promise<SlackResult<SlackMessage>> {
  const body = await slackCall<{
    ok?: boolean;
    error?: string;
    messages?: Array<{ ts?: string; text?: string; blocks?: unknown[] }>;
  }>(ctx, 'conversations.history', {
    query: { channel: channelId, latest: ts, oldest: ts, inclusive: 'true', limit: '1' },
  });
  if (!body.ok) return { ok: false, error: body.error ?? 'unknown' };
  const message = body.messages?.find((m) => m.ts === ts);
  if (!message) return { ok: false, error: 'message_not_found' };
  return { ok: true, value: { text: message.text ?? '', blocks: Array.isArray(message.blocks) ? message.blocks : [] } };
}

export async function updateMessage(
  ctx: SlackCtx,
  channelId: string,
  ts: string,
  message: SlackMessage,
): Promise<SlackResult> {
  const body = await slackCall<{ ok?: boolean; error?: string }>(ctx, 'chat.update', {
    body: { channel: channelId, ts, text: message.text, ...(message.blocks.length ? { blocks: message.blocks } : {}) },
  });
  return body.ok ? { ok: true, value: undefined } : { ok: false, error: body.error ?? 'unknown' };
}

/**
 * Adds a reaction. Slack's already_reacted means the reaction is there, which is success. `added` is true
 * only when this call put it there: Slack accepts one add per user and message, so exactly one of several
 * concurrent callers sees `added`.
 */
export async function addReaction(
  ctx: SlackCtx,
  channelId: string,
  ts: string,
  name: string,
): Promise<SlackResult<{ added: boolean }>> {
  const body = await slackCall<{ ok?: boolean; error?: string }>(ctx, 'reactions.add', {
    body: { channel: channelId, timestamp: ts, name },
  });
  if (body.ok) return { ok: true, value: { added: true } };
  return body.error === 'already_reacted'
    ? { ok: true, value: { added: false } }
    : { ok: false, error: body.error ?? 'unknown' };
}

/** Removes a reaction. Slack's no_reaction means it is already gone, which is success. */
export async function removeReaction(ctx: SlackCtx, channelId: string, ts: string, name: string): Promise<SlackResult> {
  const body = await slackCall<{ ok?: boolean; error?: string }>(ctx, 'reactions.remove', {
    body: { channel: channelId, timestamp: ts, name },
  });
  return body.ok || body.error === 'no_reaction'
    ? { ok: true, value: undefined }
    : { ok: false, error: body.error ?? 'unknown' };
}

/** The block id that marks rBug's status line on a report message. Only this block is ever rewritten. */
export const STATUS_BLOCK_ID = 'rbug_status';
/** The prefix of rBug's status line in a message that has no blocks. */
export const STATUS_LINE_PREFIX = 'rBug status: ';

/**
 * Rewrites only rBug's status on a stored message. With blocks, the block with id `rbug_status` is
 * removed and a fresh one goes right after the header (or first). Without blocks, the last line starting
 * with the status prefix is replaced, or one is appended. Everything else is passed back untouched, so
 * the same stored message and the same status always give byte-identical output.
 */
export function withStatus(message: SlackMessage, mrkdwn: string, plain: string): SlackMessage {
  if (message.blocks.length > 0) {
    const rest = message.blocks.filter(
      (b) => !(b && typeof b === 'object' && (b as { block_id?: unknown }).block_id === STATUS_BLOCK_ID),
    );
    const status = { type: 'section', block_id: STATUS_BLOCK_ID, text: { type: 'mrkdwn', text: mrkdwn } };
    const first = rest[0] as { type?: unknown } | undefined;
    const at = first && first.type === 'header' ? 1 : 0;
    return { text: message.text, blocks: [...rest.slice(0, at), status, ...rest.slice(at)] };
  }
  const lines = message.text.split('\n').filter((line) => !line.startsWith(STATUS_LINE_PREFIX));
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return { text: [...lines, `${STATUS_LINE_PREFIX}${plain}`].join('\n'), blocks: [] };
}
