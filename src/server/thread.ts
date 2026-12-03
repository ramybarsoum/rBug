import { isSlackUserId } from './slack.js';
import { constantTimeEqual, hmacHex } from './util.js';

/**
 * Everything rBug needs to find its way back from a Linear issue is stored in one trailing block of the
 * issue description: the Slack thread, a proof of who filed the report, and the component. The block is
 * signed with an HMAC keyed by the Linear API key and the issue id, and only a block with a valid
 * signature is ever used. Text a reporter writes, or a description someone edits, cannot redirect posts.
 */
export interface ThreadRef {
  channelId: string;
  threadTs: string;
  /** Slack user id of the reporter, mentioned when the issue is completed. */
  reporterSlackId?: string | null;
}

export interface IssueMeta {
  thread: ThreadRef | null;
  /** HMAC of the issue id and the reporter id. Present when follow-ups or duplicates are on. */
  reporterRef: string | null;
  componentId: string | null;
  /** Host-supplied account of the reporter, such as an organization id. Signed, so it cannot be edited in. */
  accountId?: string | null;
}

const HEADING = '## rBug metadata';
/** What the writer may emit and the reader accepts. Component ids are validated against the same set. */
const COMPONENT = '[a-z0-9][a-z0-9._-]*';

function permalink(ref: ThreadRef, workspaceUrl: string): string {
  return `${workspaceUrl.replace(/\/$/, '')}/archives/${ref.channelId}/p${ref.threadTs.replace('.', '')}`;
}

const b64url = (text: string) => {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const fromB64url = (text: string): string | null => {
  try {
    const bin = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
    return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
};

/** Account ids are stored base64url encoded, so any id the host uses fits the block. */
export const MAX_ACCOUNT_ID = 128;

function canonical(issueId: string, m: IssueMeta): string {
  // The account is appended only when present, so blocks written before accounts existed still verify.
  const account = m.accountId ? [`acct:${b64url(m.accountId)}`] : [];
  return [
    'rbug-meta-v1',
    issueId,
    m.thread?.channelId ?? '',
    m.thread?.threadTs ?? '',
    m.thread?.reporterSlackId ?? '',
    m.componentId ?? '',
    m.reporterRef ?? '',
    ...account,
  ].join('|');
}

/** Appends the signed block. Call once, after the issue exists, so the signature can cover its id. */
export async function appendMeta(
  description: string,
  issueId: string,
  key: string,
  meta: IssueMeta,
  workspaceUrl?: string | null,
): Promise<string> {
  const thread = meta.thread && isSlackUserId(meta.thread.reporterSlackId)
    ? meta.thread
    : meta.thread && { ...meta.thread, reporterSlackId: null };
  const clean: IssueMeta = { ...meta, thread: thread ?? null };
  const lines = [HEADING];
  if (clean.thread) {
    lines.push(`**Slack channel:** \`${clean.thread.channelId}\``, `**Slack thread ts:** \`${clean.thread.threadTs}\``);
    if (clean.thread.reporterSlackId) lines.push(`**Reporter Slack:** \`${clean.thread.reporterSlackId}\``);
    if (workspaceUrl) lines.push(`**Slack thread:** ${permalink(clean.thread, workspaceUrl)}`);
  }
  if (clean.componentId && !new RegExp(`^${COMPONENT}$`).test(clean.componentId)) clean.componentId = null;
  if (clean.componentId) lines.push(`**Component:** \`${clean.componentId}\``);
  if (clean.accountId) lines.push(`**Account:** \`${b64url(clean.accountId)}\``);
  if (clean.reporterRef) lines.push(`**rBug reporter ref:** \`${clean.reporterRef}\``);
  lines.push(`**rBug signature:** \`${await hmacHex(key, canonical(issueId, clean))}\``);
  return `${description.trimEnd()}\n\n---\n\n${lines.join('\n')}`;
}

function field(block: string, label: string, value: string): string | null {
  return block.match(new RegExp(`^\\*\\*${label}:\\*\\* \`(${value})\`$`, 'm'))?.[1] ?? null;
}

/**
 * Reads only the last metadata block, and only when its signature verifies. Returns null for issues
 * without a valid block, including anything planted in the report text or added by editing.
 */
export async function readMeta(
  description: string | null | undefined,
  issueId: string,
  keys: string | string[],
): Promise<IssueMeta | null> {
  if (!description) return null;
  const at = description.lastIndexOf(`\n${HEADING}\n`);
  if (at === -1) return null;
  const block = description.slice(at + 1);
  const signature = field(block, 'rBug signature', '[a-f0-9]{64}');
  if (!signature) return null;

  const channel = field(block, 'Slack channel', '[A-Z0-9]+');
  const ts = field(block, 'Slack thread ts', '\\d+\\.\\d+');
  const reporterSlack = field(block, 'Reporter Slack', '[A-Z0-9]+');
  const meta: IssueMeta = {
    thread: channel && ts
      ? { channelId: channel, threadTs: ts, reporterSlackId: isSlackUserId(reporterSlack) ? reporterSlack : null }
      : null,
    reporterRef: field(block, 'rBug reporter ref', '[a-f0-9]{64}'),
    componentId: field(block, 'Component', COMPONENT),
  };
  const account = field(block, 'Account', '[A-Za-z0-9_-]+');
  const accountId = account ? fromB64url(account) : null;
  if (accountId) meta.accountId = accountId;
  // The first key signs new blocks. The rest are accepted for verification only, so a key can be rotated.
  for (const key of Array.isArray(keys) ? keys : [keys]) {
    if (constantTimeEqual(signature, await hmacHex(key, canonical(issueId, meta)))) return meta;
  }
  return null;
}

/**
 * Report text is embedded in the description. A line that looks like one of rBug's own markers is
 * escaped so it cannot be mistaken for one.
 */
export function neutralize(text: string): string {
  return text.replace(
    /^([ \t]*)(\*\*(?:Slack|Reporter|rBug|Component|Severity|Page|URL|Browser|Layer|Assignee|Reason|Signals)\b|##\s*rBug|---\s*$)/gm,
    '$1\\$2',
  );
}

/**
 * Reads the Slack thread from the unsigned block that rBug 0.4 and earlier, and some hosts' own
 * integrations, wrote:
 *
 *     **Slack channel:** `C0123ABCD`
 *     **Slack thread ts:** `1700000000.000100`
 *
 * Pass it as `features.linearSync.legacyThread` so status changes on issues filed before the signed block
 * existed still reach their threads. The last occurrence wins, because the block is appended after the
 * report text. rBug uses it only when the issue has no signed block, only for status sync, and only when
 * the channel is the configured one.
 */
export function legacySlackThread(description: string): { channelId: string; threadTs: string } | null {
  const last = (re: RegExp) => [...description.matchAll(re)].at(-1)?.[1] ?? null;
  const channelId = last(/^\*\*Slack channel:\*\*\s+`([A-Z0-9]+)`\s*$/gm);
  const threadTs = last(/^\*\*Slack thread ts:\*\*\s+`(\d{9,12}\.\d{4,8})`\s*$/gm);
  return channelId && threadTs ? { channelId, threadTs } : null;
}
