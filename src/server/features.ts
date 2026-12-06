import type { BugAppConfig, FeaturesConfig } from './config.js';
import { DEFAULT_EVIDENCE_LIMITS, type EvidenceLimits } from './evidence.js';

type DuplicatesOptions = Exclude<NonNullable<FeaturesConfig['duplicates']>, boolean>;

export interface ResolvedFeatures {
  steps: EvidenceLimits | false;
  duplicates: { lookbackDays: number; maxCandidates: number; canRead?: DuplicatesOptions['canRead']; summaryCacheSize: number; rewriteVagueTitles: boolean } | false;
  followUps: boolean;
  linearSync: boolean;
  legacyThread?: (description: string) => { channelId: string; threadTs: string } | null;
  /** Reaction added to the Slack report when the issue is canceled. */
  canceledReaction: string;
  generatedTitles: boolean;
  /** Per-report gate for generated titles. Absent means always. */
  titleWhen?: NonNullable<Exclude<FeaturesConfig['generatedTitles'], boolean>>['when'];
  /** Send the report's first screenshot with the title request. */
  titleScreenshots: boolean;
}

/** What GET /config tells the widget. Only what is on is usable. */
export interface ClientFeatures {
  steps: EvidenceLimits | false;
  duplicates: boolean;
  followUps: boolean;
  linearSync: boolean;
}

export class FeatureConfigError extends Error {
  constructor(message: string) {
    super(`rbug: ${message}`);
    this.name = 'FeatureConfigError';
  }
}

function bounded(name: string, value: number | undefined, fallback: number, min: number, max: number): number {
  const v = value ?? fallback;
  if (!Number.isInteger(v) || v < min || v > max) {
    throw new FeatureConfigError(`${name} must be a whole number from ${min} to ${max}`);
  }
  return v;
}

/**
 * Turns config into the enabled set and fails fast when a module is on without what it needs.
 * Off means off: nothing runs, no endpoint answers, nothing is stored.
 */
export function resolveFeatures(config: BugAppConfig): ResolvedFeatures {
  const f = config.features ?? {};
  const secret = config.linear?.webhookSecret;

  const steps = !f.steps ? false : {
    windowMs: bounded('features.steps.windowMs', typeof f.steps === 'object' ? f.steps.windowMs : undefined, DEFAULT_EVIDENCE_LIMITS.windowMs, 1_000, 300_000),
    maxEvents: bounded('features.steps.maxEvents', typeof f.steps === 'object' ? f.steps.maxEvents : undefined, DEFAULT_EVIDENCE_LIMITS.maxEvents, 1, 500),
  };

  let duplicates: ResolvedFeatures['duplicates'] = false;
  if (f.duplicates) {
    if (!config.linear) throw new FeatureConfigError('features.duplicates needs Linear. Set linear.apiKey and linear.teamId, or turn duplicates off.');
    const o = typeof f.duplicates === 'object' ? f.duplicates : {};
    duplicates = {
      lookbackDays: bounded('features.duplicates.lookbackDays', o.lookbackDays, 30, 1, 365),
      maxCandidates: bounded('features.duplicates.maxCandidates', o.maxCandidates, 3, 1, 10),
      canRead: o.canRead,
      summaryCacheSize: bounded('features.duplicates.summaryCacheSize', o.summaryCacheSize, 500, 1, 10_000),
      rewriteVagueTitles: o.rewriteVagueTitles === true,
    };
  }

  if (f.generatedTitles && !config.openai) {
    throw new FeatureConfigError('features.generatedTitles needs openai. Set openai.apiKey or turn generatedTitles off.');
  }
  if (typeof f.duplicates === 'object' && f.duplicates.rewriteVagueTitles && !f.generatedTitles) {
    throw new FeatureConfigError('features.duplicates.rewriteVagueTitles needs features.generatedTitles.');
  }

  if (f.followUps && !config.linear) {
    throw new FeatureConfigError('features.followUps needs Linear. Set linear.apiKey and linear.teamId, or turn followUps off.');
  }

  if (f.linearSync) {
    if (!secret) throw new FeatureConfigError('features.linearSync needs linear.webhookSecret.');
    if (!config.slack) throw new FeatureConfigError('features.linearSync needs Slack. Set slack.botToken and slack.channelId.');
  }
  const linearSync = f.linearSync === undefined ? !!secret : !!f.linearSync;
  const canceledReaction = (typeof f.linearSync === 'object' ? f.linearSync.canceledReaction : undefined) ?? 'no_entry_sign';
  if (!/^[a-z0-9_+'-]{1,64}$/.test(canceledReaction) || canceledReaction === 'white_check_mark') {
    throw new FeatureConfigError('features.linearSync.canceledReaction must be a Slack emoji name such as no_entry_sign, other than white_check_mark.');
  }

  return { steps, duplicates, followUps: !!f.followUps, linearSync,
    generatedTitles: !!f.generatedTitles,
    legacyThread: typeof f.linearSync === 'object' ? f.linearSync.legacyThread : undefined,
    canceledReaction,
    titleWhen: typeof f.generatedTitles === 'object' ? f.generatedTitles.when : undefined,
    titleScreenshots: typeof f.generatedTitles === 'object' && f.generatedTitles.screenshots === true,
  };
}

export function clientFeatures(features: ResolvedFeatures): ClientFeatures {
  return {
    steps: features.steps,
    duplicates: !!features.duplicates,
    followUps: features.followUps,
    linearSync: features.linearSync,
  };
}
