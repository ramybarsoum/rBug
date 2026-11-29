# rBug

A report-a-bug button for your web app. Screenshot in, Linear issue and Slack thread out.

Someone on your team hits a bug. They click **Report bug**. rBug captures the page, drafts a description from the screenshot, files a Linear issue, and posts it to a Slack channel with the assigned engineer mentioned. When the issue moves in Linear, the Slack thread gets a reply. When it's fixed, the person who reported it gets pinged.

No database. No separate service. It's one request handler and one React button that live inside the app you already run.

## What you need

- A web app with signed-in users and a server you control (Node 20+, or any runtime with standard `Request` and `Response`).
- A Linear workspace and a personal API key.
- A Slack app with a bot token.
- Optional: an OpenAI API key for screenshot drafts.

## Install

Run these commands from your host app's project directory.

```sh
npm install https://github.com/ramybarsoum/rBug/releases/download/v0.2.0/rbug-0.2.0.tgz
npx rbug setup
```

`setup` checks your Linear key and Slack bot token and asks you to choose a Linear team and Slack channel. It saves both connections to your local server env file. Routing, status sync and AI drafts are optional. Keep the env file out of Git and load it in the server runtime. For a deployed app, set those same variables in your hosting provider's secret store.

For a TypeScript Next.js App Router project, run `npx rbug init next` to generate the API route. Wire its `getReporter` to your existing session lookup, then add the button. The generated route rejects reports until you connect the session. Existing routes are preserved.

### Slack app scopes

Create a Slack app, add a bot user, and give it these scopes:

| Scope | Why |
|---|---|
| `chat:write` | Post the report and status replies |
| `files:write` | Attach screenshots to the thread |
| `users:read.email` | Mention the assigned engineer and the reporter |
| `channels:read`, `groups:read` | Optional. Lets `setup` list channels for you to pick from |

Invite the bot to the channel you choose.

## Add the server handler

rBug has no auth of its own. You tell it who the signed-in user is with `getReporter`. Return `null` and the request is rejected.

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

## Status sync

To get Linear status changes back into the Slack thread, Linear needs to reach your app. `setup` can create the webhook for you if your key has admin rights. Otherwise create one by hand in Linear (Settings, API, Webhooks) pointing at `https://your-app/api/bug-report/linear-webhook`, with resource type Issues, and put its signing secret in `BUG_APP_LINEAR_WEBHOOK_SECRET`.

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
