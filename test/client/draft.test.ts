import { expect, test } from 'vitest';
import { createRBugClient } from '../../src/client/index.js';
import { baseUrl, draftDescription, png, setup } from '../server/fixtures.js';

test('the frontend client sends a PNG draft through the actual report handler', async () => {
  const { app } = setup({ openai: { apiKey: 'fixture-key' } });
  const client = createRBugClient({
    endpoint: baseUrl,
    fetch: (input, init) => app.fetch(new Request(input, init)),
  });
  const description = await client.draft({ base64: png, filename: 'fixture.png', mime: 'image/png' });
  expect(description).toBe(draftDescription);
});
