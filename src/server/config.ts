import type { Logger } from './util.js';

/** The person filing the report, resolved by the host app from its own session. */
export interface Reporter {
  /** Stable id, used for rate limiting. */
  id: string;
  name: string;
  /** Verified email. Used to mention the reporter in Slack when the bug is fixed. */
  email?: string | null;
}

export interface BugAppConfig {
  /**
   * Resolve the signed-in user from the request, or return null to reject it.
   * rbug has no auth of its own. This is the only gate on who can file reports.
   */
  getReporter: (request: Request) => Reporter | null | Promise<Reporter | null>;
  linear?: {
    apiKey: string;
    teamId: string;
    projectId?: string;
    /** Workflow state for new reports, usually Triage. */
    stateId?: string;
    /** Label added to every report, usually Bug. */
    labelId?: string;
    /** Signing secret of the Linear webhook. Enables status sync to Slack. */
    webhookSecret?: string;
    /** Optional owner per area: area name to Linear user id. */
    assigneeByArea?: Record<string, string>;
  };
  slack?: {
    botToken: string;
    channelId: string;
    /** For example https://acme.slack.com. Adds a thread link to the Linear issue. */
    workspaceUrl?: string;
  };
  /** Enables the screenshot draft. Without it, people type the description themselves. */
  openai?: { apiKey: string; model?: string };
  /** Product areas people can pick from. Omit for a single-area app. */
  areas?: string[];
  /** Name of your app, used in the draft prompt. */
  appName?: string;
  /** When set, requests with an Origin header outside this list are rejected. */
  allowedOrigins?: string[];
  fetch?: typeof fetch;
  logger?: Logger;
}

type Env = Record<string, string | undefined>;

function list(value: string | undefined): string[] | undefined {
  const items = value?.split(',').map((s) => s.trim()).filter(Boolean);
  return items && items.length > 0 ? items : undefined;
}

/**
 * Builds the destination config from RBUG_* environment variables, as
 * written by `npx rbug setup`. Pass your own getReporter alongside it.
 */
export function configFromEnv(
  env: Env = process.env,
): Omit<BugAppConfig, 'getReporter'> {
  const legacy = (key: string) => env[`BUG_APP_${key}`];
  const renamed = (key: string) => env[`RBUG_${key}`];
  const linear = renamed('LINEAR_API_KEY') !== undefined || renamed('LINEAR_TEAM_ID') !== undefined
    ? renamed : legacy;
  const slack = renamed('SLACK_BOT_TOKEN') !== undefined || renamed('SLACK_CHANNEL_ID') !== undefined
    ? renamed : legacy;
  const setting = (key: string) => renamed(key) ?? legacy(key);
  const config: Omit<BugAppConfig, 'getReporter'> = {};

  const apiKey = linear('LINEAR_API_KEY');
  const teamId = linear('LINEAR_TEAM_ID');
  if (apiKey && teamId) {
    config.linear = {
      apiKey,
      teamId,
      projectId: linear('LINEAR_PROJECT_ID') || undefined,
      stateId: linear('LINEAR_TRIAGE_STATE_ID') || undefined,
      labelId: linear('LINEAR_BUG_LABEL_ID') || undefined,
      webhookSecret: linear('LINEAR_WEBHOOK_SECRET') || undefined,
    };
  }

  const botToken = slack('SLACK_BOT_TOKEN');
  const channelId = slack('SLACK_CHANNEL_ID');
  if (botToken && channelId) {
    config.slack = {
      botToken,
      channelId,
      workspaceUrl: slack('SLACK_WORKSPACE_URL') || undefined,
    };
  }

  const openaiKey = setting('OPENAI_API_KEY');
  if (openaiKey) {
    config.openai = { apiKey: openaiKey, model: setting('OPENAI_MODEL') || undefined };
  }
  config.areas = list(setting('AREAS'));
  config.appName = setting('NAME') || undefined;
  config.allowedOrigins = list(setting('ALLOWED_ORIGINS'));
  return config;
}
