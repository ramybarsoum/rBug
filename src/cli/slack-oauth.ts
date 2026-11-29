import { createHash, randomBytes } from 'node:crypto';

const origin = 'https://rbug.rbrain.ai';

export function startSlackOAuth() {
  const verifier = randomBytes(32).toString('hex');
  const challenge = createHash('sha256').update(verifier).digest('hex');
  const url = new URL('/slack/install', origin);
  url.searchParams.set('challenge', challenge);

  return {
    url,
    async claim(handoff: string, fetcher: typeof fetch = fetch): Promise<string> {
      const result = await fetcher(new URL('/slack/claim', origin), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ handoff, verifier }),
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      });
      if (!result.ok) throw new Error('Slack setup code rejected.');
      const { botToken } = await result.json();
      if (typeof botToken !== 'string' || !/^xoxb-[A-Za-z0-9-]+$/.test(botToken)) {
        throw new Error('Invalid Slack install response.');
      }
      return botToken;
    },
  };
}
