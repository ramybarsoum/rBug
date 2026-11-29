# rBug

rBug adds a **Report bug** button to your app. A user can describe what went wrong and attach a screenshot. The report creates a Linear issue and a Slack thread. With a Linear webhook, status updates go back to the same thread.

Run rBug on your own backend with your app's existing sign-in. It uses your Slack workspace and Linear team. You need access to the host app's code and server configuration.

## Install

Run this from the package directory of the app you want to add rBug to. You need Node.js 20 or later.

```sh
npm install https://github.com/ramybarsoum/rBug/releases/latest/download/rbug.tgz
```

The tarball is an npm package. If you downloaded it first, run `npm install /path/to/rbug.tgz` from the same directory.

## Get your two connections

1. **Linear.** Open **Settings → Account → Security & Access** and create a personal API key. Limit it to your reporting team if your workspace allows it. The key needs read and write access so rBug can find the team, create issues and write the Slack thread reference. Keep the key ready to paste into the setup prompt. [Linear API key guide](https://linear.app/docs/api-and-webhooks#api-keys)
2. **Slack.** Open **Create an App**, choose **From an app manifest**, select your workspace and paste the manifest below. Install the app to that workspace, copy its **Bot User OAuth Token** from **OAuth & Permissions**, and invite the bot to the channel you want. [Slack app creation](https://api.slack.com/apps) · [Slack manifest guide](https://docs.slack.dev/app-manifests/configuring-apps-with-app-manifests/)

```yaml
display_information:
  name: rBug
features:
  bot_user:
    display_name: rBug
oauth_config:
  scopes:
    bot:
      - chat:write
      - files:write
      - users:read.email
      - channels:read
      - groups:read
```

## Run onboarding

| Host app | Command | What it creates |
| --- | --- | --- |
| Next.js App Router with TypeScript | `npx rbug setup --next` | `.env.local` and an API route under `app/` or `src/app/` |
| Hono, another web server, or a native app backend | `npx rbug setup` | `.env`. Mount the handler on your server after setup. |

Paste each credential when prompted. Type the number beside your **Linear team**, then the number beside your **Slack channel**. When channel listing is unavailable, use the channel ID from Slack's channel details. Keep the default for optional routing, status sync, and AI drafts on your first pass.

The wizard validates the credentials, prints the selected destinations, and writes a local env file. Keep that file out of Git. Load it in your server runtime, then set the same variables in your hosting provider's secret settings for deployment. To rerun connection setup for an existing Next.js route, use `npx rbug setup` and enter `.env.local` when asked where to save.

### Connect a Next.js app

1. Open the generated `app/api/bug-report/[[...path]]/route.ts`, or the equivalent under `src/app/`. Replace the stub in `getReporter` with your existing server-side session lookup. Return the signed-in user's ID and name, and optionally their verified email. Return `null` for signed-out requests.
2. Import `ReportBugButton` from `rbug/react` and render it in a shared page or layout where signed-in users can reach it. See [Add the button](#add-the-button).
3. Restart the dev server and [send your first report](#send-your-first-report).

## Add the server handler

For servers without a generated route, create the handler in a server-only module. Use `getReporter` to check the host app's session. Requests with no signed-in user receive HTTP 401.

```ts
import { createBugApp, configFromEnv } from 'rbug/server';

const bugApp = createBugApp({
  ...configFromEnv(),
  getReporter: async (request) => {
    const user = await yourAuth(request); // your session, your rules
    return user ? { id: user.id, name: user.name, email: user.email } : null;
  },
});
```

Then mount it on one base path. It handles four routes under that path: the report itself, `/config`, `/draft` and `/linear-webhook`.

**Hono**

```ts
app.all('/api/bug-report', (c) => bugApp.fetch(c.req.raw));
app.all('/api/bug-report/*', (c) => bugApp.fetch(c.req.raw));
```

**Next.js (App Router)**, in `app/api/bug-report/[[...path]]/route.ts`

```ts
export const GET = (request: Request) => bugApp.fetch(request);
export const POST = (request: Request) => bugApp.fetch(request);
```

**Other servers** can mount `bugApp.fetch(request)` using the standard `Request` and `Response` interfaces.

## Add the button

```tsx
import { ReportBugButton } from 'rbug/react';

<ReportBugButton />
```

If your API uses bearer tokens instead of cookies:

```tsx
<ReportBugButton headers={async () => ({ Authorization: `Bearer ${await getToken()}` })} />
```

Theme it with CSS custom properties: `--bug-app-bg`, `--bug-app-fg`, `--bug-app-accent`, `--bug-app-border`, `--bug-app-radius`.

## Add reporting to a desktop or mobile app

Run the server handler in a backend you control. In your native app, add a **Report bug** action that sends an authenticated HTTPS request to that backend using the app's existing user credentials. For example:

```http
POST /api/bug-report
Authorization: Bearer <host app user token>
Content-Type: application/json
```

```json
{
  "tier": "P2",
  "what_happened": "The export button returned an error."
}
```

Optionally include `screenshots`, an array of objects with `filename`, `mime` and `base64`. A `201` means at least one destination accepted the report. Read `linear_issue_url`, `slack_posted` and `partial_error` to show the outcome. Keep the Slack and Linear credentials on the backend.

## Send your first report

1. Sign in to your app. Open **Report bug**, remove the captured screenshot if it contains private data, and submit a test description with at least 10 characters.
2. Check the selected Linear team for a new issue. Check the Slack channel for a thread linking to it.
3. If you see **Unauthorized**, check that `getReporter` resolves your current session and that the browser is sending the host app's cookie or token. If Slack rejects the report, check the bot's channel membership and scope grants. If Linear rejects it, check the key can write to the selected team.

## Status sync

To get Linear status changes back into the Slack thread, Linear needs to reach your app. `setup` can create the webhook for you if your key has admin rights. Otherwise create one by hand in Linear (Settings → Administration → API → Webhooks) pointing at `https://your-app/api/bug-report/linear-webhook`, with resource type Issues, and put its signing secret in `BUG_APP_LINEAR_WEBHOOK_SECRET`.

The thread location is stored in the Linear issue description under a "Slack thread sync" heading. Don't delete that block, or replies stop.

## Configuration

`configFromEnv()` reads these. You can also pass the same values to `createBugApp` directly.

| Variable | Required | What it is |
|---|---|---|
| `BUG_APP_LINEAR_API_KEY` | for Linear | Personal API key |
| `BUG_APP_LINEAR_TEAM_ID` | for Linear | Team that receives reports |
| `BUG_APP_LINEAR_PROJECT_ID` | no | Project for new issues |
| `BUG_APP_LINEAR_TRIAGE_STATE_ID` | no | State for new issues |
| `BUG_APP_LINEAR_BUG_LABEL_ID` | no | Label added to every report |
| `BUG_APP_LINEAR_WEBHOOK_SECRET` | for status sync | Webhook signing secret |
| `BUG_APP_SLACK_BOT_TOKEN` | for Slack | Bot token, starts with `xoxb-` |
| `BUG_APP_SLACK_CHANNEL_ID` | for Slack | Channel that receives reports |
| `BUG_APP_SLACK_WORKSPACE_URL` | no | Adds a thread link to the Linear issue |
| `BUG_APP_OPENAI_API_KEY` | no | Turns on screenshot drafts |
| `BUG_APP_OPENAI_MODEL` | no | Defaults to `gpt-4.1-mini` |
| `BUG_APP_NAME` | no | Your app's name, used in the draft prompt |
| `BUG_APP_AREAS` | no | Comma-separated product areas to pick from |
| `BUG_APP_ALLOWED_ORIGINS` | no | Comma-separated origins allowed to post |

Either destination works alone. With only Slack configured, reports post to Slack without an issue. With only Linear, they file an issue without a thread.

To route areas to owners, pass `linear.assigneeByArea` in code: a map of area name to Linear user id.

## What leaves your app

Read this before you turn it on.

- **Screenshots contain whatever is on screen.** They go to Linear and Slack, and to OpenAI if drafts are on. Password fields are excluded from the capture. Nothing else is redacted. If your app shows regulated or sensitive data, decide whether those three places are allowed to hold it, and leave drafts off if OpenAI isn't.
- **The reporter's name and email** go into the Linear issue and the Slack post.
- **The page URL and browser string** go into both.
- **Text inside a screenshot is treated as data.** The draft prompt tells the model never to follow instructions found in an image, and the draft only ever fills a text box that a person reviews before sending.

## Limits

- Up to 5 screenshots per report, PNG, JPEG or WebP, 3 MB each after resizing.
- Screenshot drafts are rate-limited to one per person every 10 seconds, per server process.
- Linear and Slack calls time out after 10 seconds. If one destination fails, the other still gets the report and the response says what went wrong.

## Development

```sh
npm install
npm test
npm run typecheck
npm run build
```

## License

MIT
