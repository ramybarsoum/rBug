import { expect, test, vi } from 'vitest';
import { draftDescription, openaiApi, png, post, setup } from './fixtures.js';

const openai = { apiKey: 'openai-example', model: 'model-example' };

test('rejects base64 that does not contain a PNG', async () => {
  const { app, calls } = setup({ openai });
  const screenshot = Buffer.from('Example text').toString('base64');
  expect((await app.handleDraft(post({ screenshot }, '/draft'))).status).toBe(422);
  expect(calls).toEqual([]);
});

test('returns no description when OpenAI is absent', async () => {
  const { app, calls } = setup();
  const response = await app.handleDraft(post({ screenshot: png }, '/draft'));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ description: null });
  expect(calls).toEqual([]);
});

test('returns the OpenAI description for a valid PNG', async () => {
  const { app, calls } = setup({ openai });
  const response = await app.handleDraft(post({ screenshot: png }, '/draft'));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ description: draftDescription });
  expect(calls.map(({ url }) => url.href)).toEqual([openaiApi]);
  expect(calls[0]?.body).toMatchObject({
    model: openai.model,
    messages: expect.arrayContaining([
      { role: 'user', content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${png}` } }] },
    ]),
  });
});

test('rate limits a second draft from the same reporter during the cooldown', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
  try {
    const { app, calls } = setup({ openai });
    expect((await app.handleDraft(post({ screenshot: png }, '/draft'))).status).toBe(200);
    now.mockReturnValue(1_700_000_009_999);
    expect((await app.handleDraft(post({ screenshot: png }, '/draft'))).status).toBe(429);
    expect(calls.map(({ url }) => url.href)).toEqual([openaiApi]);
  } finally {
    now.mockRestore();
  }
});
