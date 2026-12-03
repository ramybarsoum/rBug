#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { initNext, nextRoutePath } from './init.js';
import { runOwnershipCli } from './ownership.js';
import { startSlackOAuth } from './slack-oauth.js';
import {
  createLinearWebhook, getLinearTeamOptions, getLinearViewer, listLinearTeams,
  listSlackChannels, pickDefault, slackAuthTest, upsertEnv,
} from './lib.js';

type Ask = (prompt: string) => Promise<string>;
type Env = Record<string, string | undefined>;

class SetupError extends Error {}

async function choose<T extends { name: string }>(
  ask: Ask, prompt: string, items: readonly T[], defaultIndex = -1,
): Promise<T | undefined> {
  if (!items.length) {
    console.log(`${prompt}: no options available.`);
    return undefined;
  }
  items.forEach((item, index) => {
    console.log(`  ${index + 1}. ${item.name}${index === defaultIndex ? ' (default)' : ''}`);
  });
  const fallback = items[defaultIndex];
  for (;;) {
    const answer = await ask(`${prompt} [Enter for ${fallback ? 'default' : 'none'}]`);
    if (!answer) return fallback;
    const item = /^\d+$/.test(answer) ? items[Number(answer) - 1] : undefined;
    if (item) return item;
    console.log('Choose a number from the list.');
  }
}

async function connect<T>(
  ask: Ask, prompt: string, validate: (secret: string) => Promise<T>, required = false,
): Promise<{ secret: string; info: T } | undefined> {
  for (;;) {
    const secret = await ask(`${prompt} [Enter to ${required ? 'cancel' : 'skip'}]`);
    if (!secret) return undefined;
    try {
      return { secret, info: await validate(secret) };
    } catch (error) {
      const reason = error instanceof Error ? error.message : '';
      const safeReason = /^(?:Linear API returned HTTP \d{3}\.|Linear rejected the request\.|Slack API returned HTTP \d{3}\.|Slack API error: [a-z0-9_]+|OpenAI API returned HTTP \d{3}\.)$/.test(reason);
      console.log(safeReason && !reason.includes(secret) ? reason : 'Could not verify the credential.');
    }
  }
}

async function setup(ask: Ask, nextRoute: string | undefined, officialSlack: boolean): Promise<void> {
  const values: Env = {};
  console.log('Connect Linear and Slack, then save your settings to an env file.');
  console.log('Setup sends data only to Linear, Slack and, if enabled, OpenAI or the rBug Slack installer.');

  console.log('1. Connect a Linear team');
  console.log('Create a key in Linear Settings, Security and access, Personal API keys.');
  const linear = await connect(ask, 'Linear API key', (key) => getLinearViewer(fetch, key), true);
  if (!linear) throw new SetupError('A Linear connection is required.');
  console.log(`Connected to ${linear.info.organization.name} as ${linear.info.name}`);
  const teams = await listLinearTeams(fetch, linear.secret);
  const team = await choose(ask, 'Team for bug reports', teams);
  if (!team) throw new SetupError('A Linear team is required.');
  values.RBUG_LINEAR_API_KEY = linear.secret;
  values.RBUG_LINEAR_TEAM_ID = team.id;

  console.log('2. Connect a Slack channel');
  const slack = officialSlack
    ? await installOfficialSlack(ask)
    : await connect(ask, 'Slack bot token (xoxb-...)', (token) => slackAuthTest(fetch, token), true);
  console.log('Invite the rBug bot to your channel so it can post reports.');
  if (!slack) throw new SetupError('A Slack connection is required.');
  console.log(`Connected to ${slack.info.team}`);
  const channels = await listSlackChannels(fetch, slack.secret);
  const entries = (channels ?? []).map((channel) => ({
    ...channel, name: `#${channel.name}${channel.isMember ? '' : ' (invite bot)'}`,
  }));
  let channelId = (await choose(ask, 'Slack channel', entries))?.id;
  while (!channelId) {
    const answer = await ask('Slack channel ID (starts with C or G) [Enter to cancel]');
    if (!answer) throw new SetupError('A Slack channel is required.');
    if (/^[CG][A-Z0-9]+$/.test(answer)) channelId = answer;
    else console.log('Enter a channel ID starting with C or G.');
  }
  values.RBUG_SLACK_BOT_TOKEN = slack.secret;
  values.RBUG_SLACK_CHANNEL_ID = channelId;
  values.RBUG_SLACK_WORKSPACE_URL = slack.info.url;

  console.log('3. Save your server settings');
  const advanced = (await ask('Configure optional routing, status sync, and drafts? [y/N]')).toLowerCase() === 'y';
  if (advanced) await configureExtras(ask, linear.secret, team.id, values);

  values.RBUG_NAME = await ask('App name [Enter to skip]');
  const defaultPath = nextRoute ? '.env.local' : '.env';
  const path = (await ask(`Env file [${defaultPath}]`)) || defaultPath;

  let existing = '';
  let creating = false;
  try {
    existing = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    creating = true;
  }
  // rBug needs a dedicated signing secret. Keep an existing one: replacing it would invalidate every issue.
  if (!/^(?:RBUG|BUG_APP)_SIGNING_SECRET=\S/m.test(existing)) {
    values.RBUG_SIGNING_SECRET = randomBytes(32).toString('hex');
  }
  writeFileSync(path, upsertEnv(existing, values), creating ? { flag: 'wx', mode: 0o600 } : undefined);
  console.log(`Saved server settings to ${path}. Keep this file out of Git.`);
  console.log(`Linear team    ${team.name}`);
  console.log(`Slack channel  ${channels?.find((channel) => channel.id === channelId)?.name ?? channelId}`);
  if (nextRoute) console.log(`Created ${initNext(nextRoute)}. Connect getReporter to your user session.`);
  else console.log('Mount the handler and connect getReporter to your user session.');
  console.log('Add the report button, restart your server, and send a test report.');
  console.log('https://github.com/ramybarsoum/rBug#send-your-first-report');
}

async function installOfficialSlack(ask: Ask) {
  const install = startSlackOAuth();
  console.log(`Open this link to authorize rBug in your workspace:\n${install.url.href}`);
  for (;;) {
    const handoff = await ask('rBug Slack setup code [Enter to cancel]');
    if (!handoff) return undefined;
    try {
      const secret = await install.claim(handoff);
      return { secret, info: await slackAuthTest(fetch, secret) };
    } catch {
      console.log('Could not verify this setup code. Copy the code for this session or restart setup.');
    }
  }
}

async function configureExtras(ask: Ask, linearKey: string, teamId: string, values: Env): Promise<void> {
  const options = await getLinearTeamOptions(fetch, linearKey, teamId);
  values.RBUG_LINEAR_PROJECT_ID = (await choose(ask, 'Project', options.projects))?.id;
  const label = pickDefault(options.labels, (item) => item.name.toLowerCase() === 'bug');
  values.RBUG_LINEAR_BUG_LABEL_ID = (await choose(ask, 'Label for reports', options.labels, label))?.id;
  const state = pickDefault(options.states, (item) => item.type === 'triage');
  values.RBUG_LINEAR_TRIAGE_STATE_ID = (await choose(ask, 'State for new reports', options.states, state))?.id;

  for (;;) {
    const answer = await ask('Public endpoint URL (https://app.example.com/api/bug-report) [Enter to skip]');
    if (!answer) break;
    let endpoint: URL;
    try {
      endpoint = new URL(answer);
      if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
        throw new Error('Invalid endpoint');
      }
    } catch {
      console.log('Enter a public HTTPS URL without credentials, a query or a fragment.');
      continue;
    }
    const url = endpoint.href.replace(/\/+$/, '') + '/linear-webhook';
    try {
      values.RBUG_LINEAR_WEBHOOK_SECRET = (await createLinearWebhook(fetch, linearKey, { url, teamId })).secret;
    } catch {
      console.log('Create the webhook in Linear Settings, API, Webhooks. You may need an admin.');
      console.log(`Use ${url} and select Issues as the resource type.`);
      values.RBUG_LINEAR_WEBHOOK_SECRET = await ask('Signing secret [Enter to skip]');
    }
    break;
  }

  console.log('Without an OpenAI key, people type the description themselves.');
  const openai = await connect(ask, 'OpenAI API key', async (key) => {
    const response = await fetch('https://api.openai.com/v1/models', {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(15_000),
      redirect: 'error',
    });
    if (!response.ok) throw new Error(`OpenAI API returned HTTP ${response.status}.`);
  });
  values.RBUG_OPENAI_API_KEY = openai?.secret;
}

async function main(args: string[]): Promise<void> {
  if (args.length === 2 && args[0] === 'init' && args[1] === 'next') {
    try {
      console.log(`Created ${initNext()}`);
      console.log('Connect getReporter to your session, add ReportBugButton, then run rbug setup.');
    } catch (error) {
      console.error(error instanceof Error ? error.message : 'Could not create the Next.js route.');
      process.exitCode = 1;
    }
    return;
  }
  if (args[0] === 'ownership') {
    process.exitCode = runOwnershipCli(args.slice(1));
    return;
  }
  const flags = args.slice(1);
  if (args[0] !== 'setup' || flags.some((flag) => flag !== '--next' && flag !== '--slack-oauth') ||
      flags.length !== new Set(flags).size) {
    console.log('Usage: rbug setup [--next] [--slack-oauth] | rbug init next | rbug ownership check <file> [--routes <file>] | rbug --help');
    process.exitCode = args.length === 1 && args[0] === '--help' ? 0 : 1;
    return;
  }

  let nextRoute: string | undefined;
  if (flags.includes('--next')) {
    try {
      nextRoute = nextRoutePath();
    } catch (error) {
      throw new SetupError(error instanceof Error ? error.message : 'Could not set up the Next.js route.');
    }
  }

  // Omitting readline output keeps terminal input, including pasted keys, private.
  const rl = createInterface({ input: process.stdin, terminal: !!process.stdin.isTTY });
  const abort = () => {
    rl.close();
    console.log('\nSetup cancelled.');
    process.exit(130);
  };
  rl.on('SIGINT', abort);
  process.on('SIGINT', abort);
  const lines = rl[Symbol.asyncIterator]();
  try {
    await setup(async (prompt) => {
      process.stdout.write(`${prompt}: `);
      const line = await lines.next();
      if (line.done) throw new SetupError('Input ended');
      if (process.stdin.isTTY) process.stdout.write('\n');
      return line.value.trim();
    }, nextRoute, flags.includes('--slack-oauth'));
  } finally {
    rl.close();
    process.off('SIGINT', abort);
  }
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error instanceof SetupError ? error.message : 'Setup could not finish. Check your connection, answers and env file permissions.');
  process.exitCode = 1;
});
