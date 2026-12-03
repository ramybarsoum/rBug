import { expect, test } from 'vitest';
import * as client from '../../src/client/index.js';
import { baseUrl, issue, linear, rbugDescription, reporterRefFor, reporter, setup } from '../server/fixtures.js';
import { registry } from '../server/registry-fixture.js';

test('rbug/client exports everything the widget uses, with no framework', () => {
  for (const name of [
    'createRBugClient', 'RBugRequestError',
    'captureScreenshot', 'normalizeImage', 'fileToBase64', 'editScreenshot', 'createScreenshotEditor', 'createAttachments', 'planEdit',
    'startEvidence', 'evidenceFromError', 'crashEvidence', 'parseFrames', 'hashMessage',
  ]) expect(typeof (client as Record<string, unknown>)[name], name).toBe('function');
  const api = client.createRBugClient({ endpoint: baseUrl });
  for (const method of ['getConfig', 'draft', 'matches', 'submit', 'followUp']) {
    expect(typeof (api as unknown as Record<string, unknown>)[method], method).toBe('function');
  }
});

test('a host-built UI can run the whole flow through the client alone', async () => {
  const mine = rbugDescription([`**rBug reporter ref:** \`${reporterRefFor(issue.id, reporter.id)}\``]);
  const { app, calls } = setup(
    { ownership: registry, features: { duplicates: true, followUps: true } },
    { description: mine, samePage: [{ id: issue.id, identifier: 'BUG-1', title: '[P2] concierge list cut off narrow', url: issue.url, description: mine.replace('The concierge list is cut off on small screens', 'concierge list cut off narrow'), state: { name: 'Todo', type: 'unstarted' }, team: { id: linear.teamId } }] },
  );
  const api = client.createRBugClient({ endpoint: baseUrl, fetch: (input, init) => app.fetch(new Request(input, init)) });

  const config = await api.getConfig();
  expect(config.features).toMatchObject({ duplicates: true, followUps: true });
  const matches = await api.matches({ route: '/concierge', description: 'The concierge list is cut off on a narrow screen' });
  expect(matches).toHaveLength(1);
  expect(matches[0]).toMatchObject({ joinable: true });

  const joined = await api.submit({ tier: 'P2', what_happened: 'Same thing on my screen too', current_url: 'https://app.example/concierge', duplicate_of: matches[0]!.id });
  expect(joined).toMatchObject({ joined_existing: true, linear_issue_id: 'BUG-1' });
  expect(calls.map((c) => c.operation)).toContain('AddComment');

  const detail = await api.followUp({ issue: 'BUG-1', detail: 'It also fails on the second tab' });
  expect(detail.linear_issue_id).toBe('BUG-1');
});
