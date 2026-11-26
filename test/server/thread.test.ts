import { expect, test } from 'vitest';
import { appendThreadMetadata, extractThreadMetadata } from '../../src/server/thread.js';
import { channelId, reporterSlackId, threadTs } from './fixtures.js';

const ref = { channelId, threadTs, reporterSlackId };
const description = 'Example issue description';

test('round-trips the Slack channel, timestamp and reporter', () => {
  expect(extractThreadMetadata(appendThreadMetadata(description, ref))).toEqual(ref);
});

test('does not duplicate an existing thread block', () => {
  const updated = appendThreadMetadata(description, ref);
  expect(appendThreadMetadata(updated, ref)).toBe(updated);
  expect(updated.match(/## Slack thread sync/g)).toHaveLength(1);
});

test('drops reporter IDs that do not identify Slack users', () => {
  const updated = appendThreadMetadata(description, { ...ref, reporterSlackId: 'C456ABC' });
  expect(updated).not.toContain('**Reporter Slack:**');
  expect(extractThreadMetadata(updated)).toEqual({ ...ref, reporterSlackId: null });
});
