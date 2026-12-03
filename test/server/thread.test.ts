import { expect, test } from 'vitest';
import { appendMeta, neutralize, readMeta, type IssueMeta } from '../../src/server/thread.js';
import { buildDescription } from '../../src/server/linear.js';
import { channelId, linear, reporterSlackId, threadTs } from './fixtures.js';

const key = linear.apiKey;
const id = 'issue-1';
const meta: IssueMeta = {
  thread: { channelId, threadTs, reporterSlackId },
  reporterRef: 'a'.repeat(64),
  componentId: 'concierge-requests',
};
const body = 'Example issue description';

test('round-trips the Slack thread, reporter reference and component through a signed block', async () => {
  const description = await appendMeta(body, id, key, meta, 'https://acme.slack.com');
  expect(await readMeta(description, id, key)).toEqual(meta);
  expect(description).toContain('**Slack thread:** https://acme.slack.com/archives/');
});

test('drops reporter ids that do not identify Slack users', async () => {
  const description = await appendMeta(body, id, key, { ...meta, thread: { channelId, threadTs, reporterSlackId: 'C456ABC' } });
  expect(description).not.toContain('**Reporter Slack:**');
  expect((await readMeta(description, id, key))?.thread?.reporterSlackId).toBeNull();
});

test('a block signed for another issue, another key or edited values is not trusted', async () => {
  const description = await appendMeta(body, id, key, meta);
  expect(await readMeta(description, 'issue-2', key)).toBeNull();
  expect(await readMeta(description, id, 'other-key')).toBeNull();
  expect(await readMeta(description.replace(channelId, 'CATTACKER1'), id, key)).toBeNull();
  expect(await readMeta(description.replace('concierge-requests', 'other'), id, key)).toBeNull();
  expect(await readMeta(`${body}\n\n**Slack channel:** \`CATTACKER1\`\n**Slack thread ts:** \`1.2\``, id, key)).toBeNull();
  expect(await readMeta(null, id, key)).toBeNull();
});

test('markers planted in report text are never used, even before a genuine block', async () => {
  const planted = [
    '**Slack channel:** `CATTACKER1`', '**Slack thread ts:** `1700000000.000200`',
    '**Component:** `other`', `**rBug reporter ref:** \`${'b'.repeat(64)}\``,
  ].join('\n');
  const text = buildDescription({
    reporterName: 'Example Reporter', reporterEmail: null, tier: 'P2', whatHappened: `Broken page here\n${planted}\n## rBug metadata`,
    expected: planted, route: null, url: null, userAgent: null, screenshotUrls: [],
  });
  expect(await readMeta(text, id, key)).toBeNull();
  const signed = await appendMeta(text, id, key, meta);
  expect(await readMeta(signed, id, key)).toEqual(meta);
  expect(signed.match(/^\*\*Slack channel:\*\*/gm)).toHaveLength(1);
});

test('a second, forged block appended after the real one is ignored', async () => {
  const real = await appendMeta(body, id, key, meta);
  const forged = `${real}\n\n---\n## rBug metadata\n**Slack channel:** \`CATTACKER1\`\n**Slack thread ts:** \`1.2\`\n**rBug signature:** \`${'c'.repeat(64)}\``;
  expect(await readMeta(forged, id, key)).toBeNull();
});

test('neutralize escapes lines that look like rBug markers and leaves other text alone', () => {
  expect(neutralize('**Slack channel:** `C1`\nplain **bold** text\n  ## rBug metadata\n---')).toBe(
    '\\**Slack channel:** `C1`\nplain **bold** text\n  \\## rBug metadata\n\\---',
  );
});
