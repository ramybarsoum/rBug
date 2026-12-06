import type { BugReportBody } from './index.js';
import type { OwnershipRegistry } from './ownership.js';
import type { Logger } from './util.js';

/** The person filing the report, resolved by the host app from its own session. */
export interface Reporter {
  /** Stable id, used for rate limiting. */
  id: string;
  name: string;
  /** Verified email. Used to mention the reporter in Slack when the bug is fixed. */
  email?: string | null;
  /**
   * The account this person belongs to, such as an organization id (at most 128 characters). Reports are
   * stamped with it in the signed issue block. When set, duplicate matching and joining see only reports
   * from the same account, in full, and never another account's. Without it, matching works as before.
   */
  accountId?: string;
}

export interface DuplicateCandidate {
  /** The account that filed the report, from the signed block. Only reports from the reporter's own account reach canRead. */
  accountId?: string | null;
  issueId: string;
  componentId: string | null;
  /** From the issue text, which anyone with Linear access can edit. A hint only, never proof of authorship. */
  unverifiedReporterEmail?: string | null;
}

export interface FeaturesConfig {
  /** Capture a short, anonymized trail of what happened before the report. Default off. */
  steps?: boolean | { windowMs?: number; maxEvents?: number };
  /** Offer open Linear issues that look like this report. Needs Linear. Default off. */
  duplicates?: boolean | {
    lookbackDays?: number;
    maxCandidates?: number;
    /**
     * Who may read a candidate's report text. Without it, candidates are limited to the new report's
     * ownership component and show only identifier, status, component and a generic title. Reports the
     * reporter filed themselves are always readable.
     */
    /** Candidates kept in the in-memory summary cache (default 500). */
    summaryCacheSize?: number;
    /** Write a generated title back to Linear for vague titles. Needs `generatedTitles`. Default false. */
    rewriteVagueTitles?: boolean;
    canRead?: (reporter: Reporter, candidate: DuplicateCandidate) => boolean | Promise<boolean>;
  };
  /**
   * Send the report description (and any failed requests, plus the first screenshot when `screenshots`
   * is on) to the configured OpenAI model to write clearer issue titles and one-line summaries. The title
   * draws on, in order: what the reporter wrote, clear errors visible in the screenshot, failed requests.
   * When none names a problem, the reporter's first line stays the title. Needs `openai`. Default off: an openai key alone only
   * enables screenshot drafts.
   */
  generatedTitles?: boolean | {
    /**
     * Decides per report whether a title is generated, for example to skip automatic crash reports.
     * Without it, every report gets one. A hook that returns false or throws means no model call and the
     * usual title. It gates titles at creation only.
     */
    when?: (request: Request, body: BugReportBody) => boolean | Promise<boolean>;
    /**
     * Also send the report's first screenshot (the edited image the reporter attached) with the title
     * request, so a clear error visible on screen can name the problem when the reporter's words don't.
     * Default false: without it no image leaves for titles.
     */
    screenshots?: boolean;
  };
  /** Let the original reporter add detail to a report. Needs Linear. Default off. */
  followUps?: boolean;
  /**
   * Keep the Slack report's status line in step with Linear. Needs linear.webhookSecret. Default on when the
   * secret is set. Each verified webhook reads the issue's current state from Linear and rewrites the status
   * line on the report's Slack message (chat.update), then sets a reaction: white_check_mark when completed,
   * `canceledReaction` when canceled, none otherwise. When an issue is completed or canceled, one reply is
   * posted in the report's thread ("Fixed" or "Closed", the state, who closed it and the Linear link,
   * mentioning the reporter). rBug's own close reaction marks the reply as posted, so webhook retries and
   * concurrent deliveries post nothing more; reopening and closing again posts a new reply.
   */
  linearSync?: boolean | {
    /** Slack emoji name added when the issue is canceled. Default no_entry_sign. */
    canceledReaction?: string;
    /**
     * Finds the Slack thread of an issue filed before rBug wrote a signed block. Used only by status sync,
     * only for an issue with no signed block, and only when the thread's channel is `slack.channelId`.
     * Use `legacySlackThread` for the common `**Slack channel:**` and `**Slack thread ts:**` block.
     */
    legacyThread?: (description: string) => { channelId: string; threadTs: string } | null;
  };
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
    /** @deprecated Only used with `areas` when no `ownership` registry is set. Removed in 0.6.0. */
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
  /**
   * @deprecated Only used when no `ownership` registry is set (0.3.x behavior): shows an Area picker and
   * routes with `linear.assigneeByArea`. Ignored when `ownership` is set. Removed in 0.6.0.
   */
  areas?: string[];
  /**
   * Secret (at least 32 bytes) that signs the metadata block and the reporter reference in Linear issues.
   * Required by every route that signs or verifies (report, join, follow-up, matches, webhook): without it
   * those routes answer 503 before any vendor call, and createBugApp logs `signing_secret_missing` once.
   * There is no fallback to the Linear API key. Set RBUG_SIGNING_SECRET.
   */
  signingSecret?: string;
  /** Older signing secrets, accepted for verification only. Keep one while old issues are still open. */
  previousSigningSecrets?: string[];
  /** Who owns what. Reports are routed by route, failed requests and errors, with a triage fallback. */
  ownership?: OwnershipRegistry;
  /** Modules. Every one is opt-in and does nothing when off. */
  features?: FeaturesConfig;
  /** Tells the router the request came from a native shell, so client problems go to the mobile owner. */
  platform?: (request: Request) => 'web' | 'native' | undefined;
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
  config.signingSecret = setting('SIGNING_SECRET') || undefined;
  config.previousSigningSecrets = list(setting('PREVIOUS_SIGNING_SECRETS'));
  const features = list(setting('FEATURES'));
  if (features) config.features = featuresFromList(features);
  config.appName = setting('NAME') || undefined;
  config.allowedOrigins = list(setting('ALLOWED_ORIGINS'));
  return config;
}

const FEATURE_NAMES = ['steps', 'duplicates', 'followUps', 'linearSync', 'generatedTitles'] as const;

function featuresFromList(names: string[]): FeaturesConfig {
  const features: FeaturesConfig = {};
  for (const name of names) {
    if (!(FEATURE_NAMES as readonly string[]).includes(name)) {
      throw new Error(`RBUG_FEATURES: unknown feature "${name}". Use ${FEATURE_NAMES.join(', ')}.`);
    }
    features[name as (typeof FEATURE_NAMES)[number]] = true;
  }
  return features;
}
