import { isSlackUserId } from './slack.js';

/**
 * The Slack thread for a report is stored in the Linear issue description.
 * That lets the Linear webhook reply in the right thread without a database.
 */
export interface ThreadRef {
  channelId: string;
  threadTs: string;
  /** Slack user id of the reporter, mentioned when the issue is completed. */
  reporterSlackId?: string | null;
}

const HEADING = '## Slack thread sync';

function permalink(ref: ThreadRef, workspaceUrl: string): string {
  return `${workspaceUrl.replace(/\/$/, '')}/archives/${ref.channelId}/p${ref.threadTs.replace('.', '')}`;
}

export function appendThreadMetadata(
  description: string,
  ref: ThreadRef,
  workspaceUrl?: string | null,
): string {
  if (extractThreadMetadata(description)) return description;
  const lines = [
    HEADING,
    `**Slack channel:** \`${ref.channelId}\``,
    `**Slack thread ts:** \`${ref.threadTs}\``,
  ];
  if (isSlackUserId(ref.reporterSlackId)) lines.push(`**Reporter Slack:** \`${ref.reporterSlackId}\``);
  if (workspaceUrl) lines.push(`**Slack thread:** ${permalink(ref, workspaceUrl)}`);
  return `${description.trimEnd()}\n\n---\n\n${lines.join('\n')}`;
}

export function extractThreadMetadata(description: string | null | undefined): ThreadRef | null {
  if (!description) return null;
  const channel = description.match(/\*\*Slack channel:\*\*\s+`([A-Z0-9]+)`/);
  const thread = description.match(/\*\*Slack thread ts:\*\*\s+`(\d+\.\d+)`/);
  if (!channel?.[1] || !thread?.[1]) return null;
  const reporter = description.match(/\*\*Reporter Slack:\*\*\s+`([A-Z0-9]+)`/);
  return {
    channelId: channel[1],
    threadTs: thread[1],
    reporterSlackId: isSlackUserId(reporter?.[1]) ? reporter[1] : null,
  };
}

const REPORTER_REF = /\*\*rBug reporter ref:\*\*\s+`([a-f0-9]{64})`/;

/**
 * Proof of who filed a report, stored in the Linear description so follow-ups need no database.
 * The value is an HMAC of the issue id and the reporter id, so it names nobody and cannot be forged.
 */
export function appendReporterRef(description: string, ref: string): string {
  if (extractReporterRef(description)) return description;
  const divider = extractThreadMetadata(description) ? '\n\n' : '\n\n---\n\n';
  return `${description.trimEnd()}${divider}**rBug reporter ref:** \`${ref}\``;
}

export function extractReporterRef(description: string | null | undefined): string | null {
  return description?.match(REPORTER_REF)?.[1] ?? null;
}
