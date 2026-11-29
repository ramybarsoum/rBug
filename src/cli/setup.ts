#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { initNext } from './init.js';
import {
  createLinearWebhook, getLinearTeamOptions, getLinearViewer, listLinearTeams,
  listSlackChannels, pickDefault, slackAuthTest, upsertEnv,
} from './lib.js';

type Ask = (prompt: string) => Promise<string>;
type Env = Record<string, string | undefined>;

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
  ask: Ask, prompt: string, validate: (secret: string) => Promise<T>,
): Promise<{ secret: string; info: T } | undefined> {
  for (;;) {
    const secret = await ask(`${prompt} [Enter to skip]`);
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

async function setup(ask: Ask): Promise<void> {
  const values: Env = {};
  console.log('Connect Linear and Slack, then save your settings to an env file.');
  console.log('Setup sends data only to Linear, Slack and, if enabled, OpenAI.');

  console.log('Create a key in Linear Settings, Security and access, Personal API keys.');
  const linear = await connect(ask, 'Linear API key', (key) => getLinearViewer(fetch, key));
  if (!linear) throw new Error('A Linear connection is required.');
  console.log(`Connected to ${linear.info.organization.name} as ${linear.info.name}`);
  const teams = await listLinearTeams(fetch, linear.secret);
  const team = await choose(ask, 'Team for bug reports', teams);
  if (!team) throw new Error('A Linear team is required.');
  values.BUG_APP_LINEAR_API_KEY = linear.secret;
  values.BUG_APP_LINEAR_TEAM_ID = team.id;

  console.log('Create a Slack app with a bot token and chat:write, files:write, users:read.email.');
  console.log('Add channels:read and groups:read to list channels. Invite the bot to your channel.');
  const slack = await connect(ask, 'Slack bot token (xoxb-...)', (token) => slackAuthTest(fetch, token));
  if (!slack) throw new Error('A Slack connection is required.');
  console.log(`Connected to ${slack.info.team}`);
  const channels = await listSlackChannels(fetch, slack.secret);
  const entries = (channels ?? []).map((channel) => ({
    ...channel, name: `#${channel.name}${channel.isMember ? '' : ' (invite bot)'}`,
  }));
  let channelId = (await choose(ask, 'Slack channel', entries))?.id;
  while (!channelId) {
    const answer = await ask('Slack channel ID (starts with C or G) [Enter to cancel]');
    if (!answer) throw new Error('A Slack channel is required.');
    if (/^[CG][A-Z0-9]+$/.test(answer)) channelId = answer;
    else console.log('Enter a channel ID starting with C or G.');
  }
  values.BUG_APP_SLACK_BOT_TOKEN = slack.secret;
  values.BUG_APP_SLACK_CHANNEL_ID = channelId;
  values.BUG_APP_SLACK_WORKSPACE_URL = slack.info.url;

  const advanced = (await ask('Configure optional routing, status sync, and drafts? [y/N]')).toLowerCase() === 'y';
  if (advanced) await configureExtras(ask, linear.secret, team.id, values);

  values.BUG_APP_NAME = await ask('App name [Enter to skip]');
  values.BUG_APP_AREAS = await ask('Product areas, comma-separated [Enter to skip]');
  const path = (await ask('Env file [.env]')) || '.env';

  let existing = '';
  let creating = false;
  try {
    existing = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    creating = true;
  }
  writeFileSync(path, upsertEnv(existing, values), creating ? { flag: 'wx', mode: 0o600 } : undefined);
  console.log('Linear team and Slack channel saved.');
  console.log('1. Mount the handler and connect your user session.');
  console.log('2. Add the report button.');
  console.log('3. Restart the server.');
}

async function configureExtras(ask: Ask, linearKey: string, teamId: string, values: Env): Promise<void> {
  const options = await getLinearTeamOptions(fetch, linearKey, teamId);
  values.BUG_APP_LINEAR_PROJECT_ID = (await choose(ask, 'Project', options.projects))?.id;
  const label = pickDefault(options.labels, (item) => item.name.toLowerCase() === 'bug');
  values.BUG_APP_LINEAR_BUG_LABEL_ID = (await choose(ask, 'Label for reports', options.labels, label))?.id;
  const state = pickDefault(options.states, (item) => item.type === 'triage');
  values.BUG_APP_LINEAR_TRIAGE_STATE_ID = (await choose(ask, 'State for new reports', options.states, state))?.id;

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
      values.BUG_APP_LINEAR_WEBHOOK_SECRET = (await createLinearWebhook(fetch, linearKey, { url, teamId })).secret;
    } catch {
      console.log('Create the webhook in Linear Settings, API, Webhooks. You may need an admin.');
      console.log(`Use ${url} and select Issues as the resource type.`);
      values.BUG_APP_LINEAR_WEBHOOK_SECRET = await ask('Signing secret [Enter to skip]');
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
  values.BUG_APP_OPENAI_API_KEY = openai?.secret;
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
  if (args.length !== 1 || args[0] !== 'setup') {
    console.log('Usage: rbug setup | rbug init next | rbug --help');
    process.exitCode = args.length === 1 && args[0] === '--help' ? 0 : 1;
    return;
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
      if (line.done) throw new Error('Input ended');
      if (process.stdin.isTTY) process.stdout.write('\n');
      return line.value.trim();
    });
  } finally {
    rl.close();
    process.off('SIGINT', abort);
  }
}

main(process.argv.slice(2)).catch(() => {
  console.error('Setup could not finish. Check your connection, answers and env file permissions.');
  process.exitCode = 1;
});
