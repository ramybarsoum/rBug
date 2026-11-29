import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const nextRoute = `import { configFromEnv, createBugApp, type Reporter } from 'rbug/server';

async function getReporter(_request: Request): Promise<Reporter | null> {
  // Resolve the user through your existing server-side session or token verifier.
  // Return { id, name, email } for a signed-in user, and null otherwise.
  return null;
}

const rbug = createBugApp({ ...configFromEnv(), getReporter });
export const GET = (request: Request) => rbug.fetch(request);
export const POST = (request: Request) => rbug.fetch(request);
`;

export function nextRoutePath(): string {
  const app = ['app', join('src', 'app')].find((path) => existsSync(path));
  if (!app) throw new Error('Run this in a Next.js App Router project with app/ or src/app/.');

  const routeDir = join(app, 'api', 'bug-report');
  if (existsSync(routeDir)) throw new Error('The api/bug-report directory already exists. See the README for manual setup.');

  return join(routeDir, '[[...path]]', 'route.ts');
}

export function initNext(file = nextRoutePath()): string {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, nextRoute, { flag: 'wx' });
  return file;
}
