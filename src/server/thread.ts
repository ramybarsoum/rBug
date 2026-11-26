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
