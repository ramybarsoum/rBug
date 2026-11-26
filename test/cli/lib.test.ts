import { describe, expect, it, vi } from 'vitest';
import {
  createLinearWebhook, getLinearTeamOptions, getLinearViewer, linearQuery, listLinearTeams,
  listSlackChannels, mask, pickDefault, renderEnv, slackAuthTest, upsertEnv,
} from '../../src/cli/lib.js';

function fakeFetch(...bodies: unknown[]) {
  const mock = vi.fn<typeof fetch>();
  for (const body of bodies) mock.mockResolvedValueOnce(Response.json(body));
  return mock;
}

describe('Linear', () => {
  it('sends the key without Bearer and rejects GraphQL errors', async () => {
    const fetchFn = fakeFetch({ data: { viewer: {} }, errors: [{ message: 'Denied' }] });
    await expect(linearQuery(fetchFn, 'lin-example', 'query { viewer { name } }'))
      .rejects.toThrow('Linear rejected');
    expect(fetchFn).toHaveBeenCalledWith('https://api.linear.app/graphql', expect.objectContaining({
      method: 'POST',
      headers: { Authorization: 'lin-example', 'Content-Type': 'application/json' },
    }));
  });

  it('unwraps viewer, team and team option nodes', async () => {
    const viewer = { name: 'example-user', organization: { name: 'acme', urlKey: 'acme' } };
    const teams = [{ id: 'team-example', name: 'Example', key: 'EX' }];
    const projects = [{ id: 'project-example', name: 'Example' }];
    const labels = [{ id: 'label-example', name: 'Bug' }];
    const states = [{ id: 'state-example', name: 'Triage', type: 'triage' }];
    const fetchFn = fakeFetch({ data: { viewer } }, { data: { teams: { nodes: teams } } }, {
      data: { team: { projects: { nodes: projects }, labels: { nodes: labels }, states: { nodes: states } } },
    });
    expect(await getLinearViewer(fetchFn, 'lin-example')).toEqual(viewer);
    expect(await listLinearTeams(fetchFn, 'lin-example')).toEqual(teams);
    expect(await getLinearTeamOptions(fetchFn, 'lin-example', 'team-example')).toEqual({ projects, labels, states });
  });

  it('creates a webhook for Issues and returns its signing secret', async () => {
    const webhook = { id: 'webhook-example', secret: 'secret-example' };
    const fetchFn = fakeFetch({ data: { webhookCreate: { success: true, webhook } } });
    const input = { teamId: 'team-example', url: 'https://app.example.com/api/bug-report/linear-webhook' };
    expect(await createLinearWebhook(fetchFn, 'lin-example', input)).toEqual(webhook);
    expect(JSON.parse(String(fetchFn.mock.calls[0]?.[1]?.body)).variables.input)
      .toEqual({ ...input, resourceTypes: ['Issue'], label: 'bug-app' });
  });
});

describe('Slack', () => {
  it('sends a Bearer token and rejects Slack errors with the code', async () => {
    const fetchFn = fakeFetch({ ok: false, error: 'invalid_auth' });
    await expect(slackAuthTest(fetchFn, 'xoxb-example')).rejects.toThrow('invalid_auth');
    expect(fetchFn).toHaveBeenCalledWith('https://slack.com/api/auth.test', expect.objectContaining({
      method: 'POST', headers: { Authorization: 'Bearer xoxb-example' },
    }));
  });

  it('follows the next cursor and maps membership', async () => {
    const fetchFn = fakeFetch(
      { ok: true, channels: [{ id: 'CEXAMPLE', name: 'example', is_member: true }], response_metadata: { next_cursor: 'cursor-example=' } },
      { ok: true, channels: [{ id: 'GEXAMPLE', name: 'private-example' }] },
    );
    expect(await listSlackChannels(fetchFn, 'xoxb-example')).toEqual([
      { id: 'CEXAMPLE', name: 'example', isMember: true },
      { id: 'GEXAMPLE', name: 'private-example', isMember: false },
    ]);
    const first = new URL(String(fetchFn.mock.calls[0]?.[0]));
    expect(Object.fromEntries(first.searchParams)).toEqual({
      types: 'public_channel,private_channel', exclude_archived: 'true', limit: '200',
    });
    const second = new URL(String(fetchFn.mock.calls[1]?.[0]));
    expect(second.searchParams.get('cursor')).toBe('cursor-example=');
  });

  it('stops after five pages', async () => {
    const page = { ok: true, channels: [], response_metadata: { next_cursor: 'cursor-example' } };
    const fetchFn = fakeFetch(page, page, page, page, page);
    expect(await listSlackChannels(fetchFn, 'xoxb-example')).toEqual([]);
    expect(fetchFn).toHaveBeenCalledTimes(5);
  });

  it('returns null if channel list scopes are missing', async () => {
    expect(await listSlackChannels(fakeFetch({ ok: false, error: 'missing_scope' }), 'xoxb-example')).toBeNull();
  });
});

describe('setup values', () => {
  it('finds the first default or returns -1', () => {
    expect(pickDefault(['Task', 'bUg', 'Bug'], (name) => name.toLowerCase() === 'bug')).toBe(1);
    expect(pickDefault([], () => true)).toBe(-1);
  });

  it('shows four trailing characters only for long enough values', () => {
    expect(mask('lin-example')).toBe('****mple');
    expect(mask('example')).toBe('****');
    expect(mask('')).toBe('****');
  });

  it('sorts keys, skips empty values and quotes spaces and hashes', () => {
    expect(renderEnv({
      BUG_APP_NAME: 'Example #1', BUG_APP_LINEAR_TEAM_ID: '', BUG_APP_AREAS: 'App,Settings',
      BUG_APP_LINEAR_PROJECT_ID: undefined, BUG_APP_SLACK_WORKSPACE_URL: 'https://acme.slack.com/#example',
    })).toBe('BUG_APP_AREAS=App,Settings\nBUG_APP_NAME="Example #1"\nBUG_APP_SLACK_WORKSPACE_URL="https://acme.slack.com/#example"\n');
  });

  it('replaces a key, preserves unrelated bytes and appends new keys', () => {
    const existing = '# example\r\nOTHER = "line one\r\nBUG_APP_NAME=keep here"\r\nBUG_APP_NAME=old\r\nKEEP=value # keep\r\n\r\n';
    expect(upsertEnv(existing, {
      BUG_APP_NAME: 'Example App', BUG_APP_AREAS: 'App', KEEP: 'ignore',
    })).toBe('# example\r\nOTHER = "line one\r\nBUG_APP_NAME=keep here"\r\nBUG_APP_NAME="Example App"\r\nKEEP=value # keep\r\n\r\n# bug-app\r\nBUG_APP_AREAS=App\r\n');
    expect(upsertEnv('KEEP=value', { BUG_APP_NAME: '' })).toBe('KEEP=value');
    expect(upsertEnv('KEEP=value', { BUG_APP_NAME: 'Example' }))
      .toBe('KEEP=value\n# bug-app\nBUG_APP_NAME=Example\n');
  });
});
