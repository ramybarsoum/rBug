type Named = { id: string; name: string };
type Team = Named & { key: string };
type State = Named & { type: string };
type Nodes<T> = { nodes: T[] };
type Env = Record<string, string | undefined>;

export async function linearQuery<T>(
  fetchFn: typeof fetch,
  apiKey: string,
  query: string,
  variables: Record<string, unknown> = {},
): Promise<T> {
  const response = await fetchFn('https://api.linear.app/graphql', {
    method: 'POST',
    headers: { Authorization: apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(15_000),
    redirect: 'error',
  });
  if (!response.ok) throw new Error(`Linear API returned HTTP ${response.status}.`);
  const body = (await response.json()) as { data?: T; errors?: unknown[] };
  if (body.errors?.length || body.data == null) throw new Error('Linear rejected the request.');
  return body.data;
}

export async function getLinearViewer(fetchFn: typeof fetch, apiKey: string) {
  const { viewer } = await linearQuery<{
    viewer: { name: string; organization: { name: string; urlKey: string } };
  }>(fetchFn, apiKey, 'query { viewer { name organization { name urlKey } } }');
  return viewer;
}

export async function listLinearTeams(fetchFn: typeof fetch, apiKey: string): Promise<Team[]> {
  const { teams } = await linearQuery<{ teams: Nodes<Team> }>(
    fetchFn, apiKey, 'query { teams { nodes { id name key } } }',
  );
  return teams.nodes;
}

export async function getLinearTeamOptions(fetchFn: typeof fetch, apiKey: string, teamId: string) {
  const { team } = await linearQuery<{
    team: { projects: Nodes<Named>; labels: Nodes<Named>; states: Nodes<State> };
  }>(fetchFn, apiKey, `query Team($id: String!) {
    team(id: $id) {
      projects { nodes { id name } }
      labels { nodes { id name } }
      states { nodes { id name type } }
    }
  }`, { id: teamId });
  return { projects: team.projects.nodes, labels: team.labels.nodes, states: team.states.nodes };
}

export async function createLinearWebhook(
  fetchFn: typeof fetch, apiKey: string, input: { url: string; teamId: string },
) {
  const { webhookCreate } = await linearQuery<{
    webhookCreate?: { success: boolean; webhook?: { id: string; secret: string } };
  }>(fetchFn, apiKey, `mutation CreateWebhook($input: WebhookCreateInput!) {
    webhookCreate(input: $input) { success webhook { id secret } }
  }`, { input: { ...input, resourceTypes: ['Issue'], label: 'rBug' } });
  if (!webhookCreate?.success || !webhookCreate.webhook?.secret) {
    throw new Error('Linear webhook creation failed.');
  }
  return webhookCreate.webhook;
}

type SlackResult = { ok: boolean; error?: string };

async function slackRequest<T extends SlackResult>(
  fetchFn: typeof fetch, botToken: string, path: string,
): Promise<T> {
  const response = await fetchFn(`https://slack.com/api/${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${botToken}` },
    signal: AbortSignal.timeout(15_000),
    redirect: 'error',
  });
  if (!response.ok) throw new Error(`Slack API returned HTTP ${response.status}.`);
  return (await response.json()) as T;
}

function slackError(error?: string): Error {
  const code = error && /^[a-z][a-z0-9_]{0,63}$/.test(error) ? error : 'unknown_error';
  return new Error(`Slack API error: ${code}`);
}

export async function slackAuthTest(fetchFn: typeof fetch, botToken: string) {
  const result = await slackRequest<SlackResult & { team: string; url: string; user: string }>(
    fetchFn, botToken, 'auth.test',
  );
  if (!result.ok) throw slackError(result.error);
  return { team: result.team, url: result.url, botUser: result.user };
}

export async function listSlackChannels(fetchFn: typeof fetch, botToken: string) {
  const channels: Array<Named & { isMember: boolean }> = [];
  let cursor = '';
  for (let page = 0; page < 5; page++) {
    const query = new URLSearchParams({
      types: 'public_channel,private_channel', exclude_archived: 'true', limit: '200',
    });
    if (cursor) query.set('cursor', cursor);
    const result = await slackRequest<SlackResult & {
      channels: Array<Named & { is_member?: boolean }>;
      response_metadata?: { next_cursor?: string };
    }>(fetchFn, botToken, `conversations.list?${query}`);
    if (!result.ok) {
      if (result.error === 'missing_scope') return null;
      throw slackError(result.error);
    }
    for (const { id, name, is_member } of result.channels) {
      channels.push({ id, name, isMember: is_member === true });
    }
    cursor = result.response_metadata?.next_cursor ?? '';
    if (!cursor) break;
  }
  return channels;
}

export function pickDefault<T>(items: readonly T[], predicate: (item: T) => boolean): number {
  return items.findIndex(predicate);
}

export function mask(secret: string): string {
  return secret.length < 8 ? '****' : `****${secret.slice(-4)}`;
}

export function renderEnv(values: Env): string {
  return Object.keys(values).sort().flatMap((key) => {
    const value = values[key];
    if (!value) return [];
    if (!/[\s#'"`]/.test(value)) return [`${key}=${value}\n`];
    const quote = ['"', "'", '`'].find((candidate) => !value.includes(candidate));
    if (!quote) throw new Error(`Cannot quote ${key} in an env file.`);
    return [`${key}=${quote}${value}${quote}\n`];
  }).join('');
}

export function upsertEnv(existingText: string, values: Env): string {
  const pending: Env = {};
  for (const [key, value] of Object.entries(values)) {
    if (/^(?:RBUG|BUG_APP)_[A-Z0-9_]+$/.test(key) && value) pending[key] = value;
  }
  // Match complete assignments so a line inside a quoted value is never edited.
  const assignment = /^(?:[ \t]*)(?:export[ \t]+)?([\w.-]+)[ \t]*=[ \t]*(?:"[^"]*"|'[^']*'|`[^`]*`|[^\r\n]*)[^\r\n]*/gm;
  let text = existingText.replace(assignment, (line: string, key: string) => {
    if (!Object.hasOwn(pending, key)) return line;
    return renderEnv({ [key]: pending[key] }).slice(0, -1);
  });
  for (const match of existingText.matchAll(assignment)) delete pending[match[1]!];
  const newEntries = renderEnv(pending);
  if (!newEntries) return text;
  const eol = existingText.includes('\r\n') ? '\r\n' : '\n';
  if (text && !text.endsWith('\n')) text += eol;
  return text + '# rBug' + eol + newEntries.replace(/\n/g, eol);
}
