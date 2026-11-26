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
   * bug-app has no auth of its own. This is the only gate on who can file reports.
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
 * Builds the destination config from BUG_APP_* environment variables, as
 * written by `npx bug-app setup`. Pass your own getReporter alongside it.
 */
export function configFromEnv(
  env: Env = process.env,
): Omit<BugAppConfig, 'getReporter'> {
  const config: Omit<BugAppConfig, 'getReporter'> = {};
  if (env.BUG_APP_LINEAR_API_KEY && env.BUG_APP_LINEAR_TEAM_ID) {
    config.linear = {
      apiKey: env.BUG_APP_LINEAR_API_KEY,
      teamId: env.BUG_APP_LINEAR_TEAM_ID,
      projectId: env.BUG_APP_LINEAR_PROJECT_ID || undefined,
      stateId: env.BUG_APP_LINEAR_TRIAGE_STATE_ID || undefined,
      labelId: env.BUG_APP_LINEAR_BUG_LABEL_ID || undefined,
      webhookSecret: env.BUG_APP_LINEAR_WEBHOOK_SECRET || undefined,
    };
  }
  if (env.BUG_APP_SLACK_BOT_TOKEN && env.BUG_APP_SLACK_CHANNEL_ID) {
    config.slack = {
      botToken: env.BUG_APP_SLACK_BOT_TOKEN,
      channelId: env.BUG_APP_SLACK_CHANNEL_ID,
      workspaceUrl: env.BUG_APP_SLACK_WORKSPACE_URL || undefined,
    };
  }
  if (env.BUG_APP_OPENAI_API_KEY) {
    config.openai = { apiKey: env.BUG_APP_OPENAI_API_KEY, model: env.BUG_APP_OPENAI_MODEL || undefined };
  }
  config.areas = list(env.BUG_APP_AREAS);
  config.appName = env.BUG_APP_NAME || undefined;
  config.allowedOrigins = list(env.BUG_APP_ALLOWED_ORIGINS);
  return config;
}
