<img src="assets/rBug.png" alt="rBug icon" width="96" height="96">

# rBug

rBug adds a **Report bug** button to your app. A user can describe what went wrong and attach a screenshot. The report creates a Linear issue and a Slack thread. With a Linear webhook, the Slack report shows the issue's current status.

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
      - reactions:write
      - users:read.email
      - users:read
      - channels:read
      - groups:read
      - channels:history
      - groups:history
```

`reactions:write` and the two `history` scopes are for [status sync](#status-sync): rBug reads the report message so it can rewrite only its own status line, and marks it with a reaction. An app installed before 0.5.4 needs to be reinstalled to grant them.

## Installing in another Slack workspace

The manifest above creates a workspace-owned copy of rBug. Each workspace can install its copy and use its own bot token.

Use [Add to Slack](https://rbug.rbrain.ai/slack/add) to add the official rBug bot
to your workspace. To connect your host app in one flow, install the package and run
`npx rbug setup --slack-oauth` or `npx rbug setup --next --slack-oauth`. Open the
printed URL, authorize your Slack workspace, and paste the short-lived setup
code back into the same terminal. Then pick a channel. Your server receives
the workspace bot token and stores it with the rest of its rBug settings.

The installer in `worker/slack-oauth.mjs` is intended for
`https://rbug.rbrain.ai`. Set `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`, and
`RBUG_OAUTH_KEY` as Worker secrets. The last value must be 32 random bytes
encoded as 64 hexadecimal characters. Register
`https://rbug.rbrain.ai/slack/callback` under **OAuth & Permissions** in Slack.
Verify an actual workspace install before activating public distribution in
**Manage Distribution**. Marketplace listing has a separate review.
[Slack distribution guide](https://docs.slack.dev/app-management/distribution/) · [Slack OAuth guide](https://docs.slack.dev/authentication/installing-with-oauth/)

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

Then mount it on one base path. It handles these routes under that path: the report itself, `/config`, `/draft`, `/matches`, `/follow-up` and `/linear-webhook`. `/matches` and `/follow-up` only answer when their [feature](#features) is on.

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

### Match your app’s design

Use the built-in dialog with your own button and theme tokens. Pass the trigger props to a real button so it opens the dialog and restores focus when it closes.

```tsx
<ReportBugButton
  dialogClassName="app-bug-dialog"
  renderTrigger={(trigger) => (
    <AppButton type="button" {...trigger}>Report bug</AppButton>
  )}
/>
```

```css
.app-bug-dialog {
  --rbug-bg: var(--app-surface);
  --rbug-fg: var(--app-text);
  --rbug-accent: var(--app-action);
  --rbug-border: var(--app-border);
  --rbug-radius: var(--app-radius);
  --rbug-width: 34rem;
}
.app-bug-dialog [data-rbug-slot="submit"]:disabled {
  opacity: 0.55;
  cursor: default;
}
```

You can also set `--rbug-backdrop`, `--rbug-padding` and `--rbug-color-scheme` on the dialog or a parent. Set `autoCapture={false}` if users should choose their own attachments before any capture. App-level CSS variables and legacy theme tokens still work.

### Build a custom report UI

For Vue, Svelte, plain JavaScript, or a fully custom React form, use the frontend client. The caller owns the UI, validation feedback, and any screenshot selection. The client uses your app's same-origin session by default and also supports a `headers` callback for bearer tokens.

```ts
import { createRBugClient } from 'rbug/client';

const rbug = createRBugClient();
const config = await rbug.getConfig(); // Offer config.tiers in your form. config.features lists the modules that are on.
const result = await rbug.submit({
  tier: config.tiers.includes('P2') ? 'P2' : config.tiers[0] ?? 'P2',
  what_happened: 'The export button returned an error.',
});

if (result.partial_error) {
  // Show the destinations that succeeded and what didn't.
}
```

Call `draft(screenshot)` with a PNG attachment if `config.draft` is enabled. Show API errors and let the user correct the form before retrying. Native apps can call the same HTTP API below.

Modules add three more calls, each only when `config.features` says it is on:

- `config.features.steps`: call `startEvidence({ ...config.features.steps, ignorePath: '/api/bug-report' })` when your UI mounts, then send `capture.snapshot()` as `evidence` with the report and call `capture.clear()` after. Call `capture.stop()` on unmount to restore `fetch` and `XMLHttpRequest`.
- Building evidence yourself, for example for an automatic crash report: `evidenceFromError(error, { offsetMs })` returns the error event the collector would record (a hash of the message, up to 5 normalized frames, nothing else), and `crashEvidence(error, { route, pathWords })` returns ready-to-send `evidence` with the page and the error. Both are pure. They touch no window, dispatch no events and install nothing, so error trackers never see them. `parseFrames` and `hashMessage` are exported too.
- `config.features.duplicates`: call `matches({ route: location.pathname, description })` before submitting. To join one, pass its `id` as `duplicate_of` to `submit`.
- `config.features.followUps`: call `followUp({ issue: result.linear_issue_id, detail, screenshots })` after submitting.

## Build your own UI

`rbug/client` has no framework and no markup. It does everything the built-in dialog does, so you can build the dialog in your own design system. Everything below is optional and only needed when its feature is on.

| Step | Call |
|---|---|
| Load the settings | `createRBugClient().getConfig()` returns `tiers`, `draft` and `features` |
| Start the trail (steps) | `startEvidence({ ...config.features.steps, ignorePath: '/api/bug-report' })`, then `capture.markOpened(trigger)` and `capture.snapshot()` when the report opens, `capture.clear()` after sending, `capture.stop()` on unmount |
| Capture the screen | `captureScreenshot()` returns a PNG `File` of exactly what is on screen: the viewport at its scroll position, inner scroll areas included (shifted in the copy, never on the live page), except on WebKit (Safari and every iPhone and iPad browser), where scrolled panels are captured at their top to keep the capture to one render. `captureScreenshotWithStats()` also returns that capture's time, path and tries (no page content), which a report can send as `capture`. `preloadCapture()` loads the capture code ahead of time so the first capture is faster |
| Let people cut out private details | `createAttachments({ client, draft: config.draft })` for every image (captured and picked), or one at a time with `createScreenshotEditor(file, ...)` and the pure `editScreenshot(image, { crop, redact })` |
| Draft a description | `client.draft(...)`. The editor does it for you, after `confirm()` |
| Look for duplicates (duplicates) | `client.matches({ route, description })`. Offer "Same problem" only on candidates with `joinable: true` |
| Send | `client.submit({ tier, what_happened, ..., evidence, duplicate_of })` |
| Add detail later (followUps) | `client.followUp({ issue, detail, screenshots })` |

```ts
import {
  createRBugClient, captureScreenshot, createAttachments, startEvidence, fileToBase64,
} from 'rbug/client';

const rbug = createRBugClient();
const config = await rbug.getConfig();
const trail = config.features.steps ? startEvidence({ ...config.features.steps, ignorePath: '/api/bug-report' }) : null;

// When the person opens your dialog:
trail?.markOpened(triggerElement);
const evidence = trail?.snapshot();
const images = createAttachments({ client: rbug, draft: config.draft });
images.addCaptured(await captureScreenshot());
// Files from your own file picker go through the same step: await images.addPicked(files);
const editor = images.editor!;

// Show editor.original in your own crop and redact UI. Feed it rectangles in image pixels:
editor.setCrop({ x: 0, y: 0, width: 900, height: 500 });
editor.addRedaction({ x: 120, y: 80, width: 200, height: 24 });

// Nothing is attached, uploaded or drafted yet. Confirm renders the edited image, attaches it and starts the draft from it:
const { draft } = await images.confirm();
const description = (await draft) ?? '';

const result = await rbug.submit({
  tier: 'P2',
  what_happened: description || 'The page shows an error.',
  current_url: location.href,
  user_agent: navigator.userAgent,
  evidence,
  screenshots: await Promise.all(images.attached.map(async ({ file }) => ({ base64: await fileToBase64(file), filename: file.name, mime: file.type }))),
});
trail?.clear();
```

**Every image must pass through `editScreenshot` before it is submitted**, whether you captured it or the person picked it from a file chooser, and for follow-ups too. `createAttachments` enforces this: `attached` only ever holds edited files, nothing is in it until `confirm()`, and a picked image is never sent for a draft. If you build your own flow, do not put an unedited `File` into `screenshots`.

`editScreenshot` draws the image on a canvas and flattens it, so cropped away and blacked out pixels are not in the bytes. They are not hidden under an overlay. The built-in dialog does the same for every image, including ones added with the file picker and follow-up screenshots: each shows a crop and redact step, and it is attached, uploaded and sent to the draft (captured image only) only after the person presses Done.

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

This is the `linearSync` [feature](#features). To get Linear changes back into the Slack thread, Linear needs to reach your app. `setup` can create the webhook for you if your key has admin rights. Otherwise create one by hand in Linear (Settings → Administration → API → Webhooks) pointing at `https://your-app/api/bug-report/linear-webhook`, with resource type Issues, and put its signing secret in `RBUG_LINEAR_WEBHOOK_SECRET`.

To keep status changes flowing for issues filed before the signed block existed, pass a parser: `features: { linearSync: { legacyThread: legacySlackThread } }` (`legacySlackThread` is exported from `rbug/server` and reads the `**Slack channel:**` and `**Slack thread ts:**` lines). It is used only for status sync, only for an issue that has no `## rBug metadata` block, and only when the thread's channel is your configured `slack.channelId`, so an edited description cannot redirect posts to another channel. Follow-ups, joins and matches never use it.

On each verified delivery, rBug ignores the state in the event and reads the issue's current state from Linear (one GraphQL read). It then rewrites one status line on the original Slack report message with `chat.update` (state and assignee, for example *Fixed: BUG-1 is Done · Assignee: @dev*), and sets a reaction on that message: `white_check_mark` when the issue is completed, `no_entry_sign` when it is canceled (change it with `features: { linearSync: { canceledReaction: 'x' } }`), and neither when it is open again. Everything else on the message is left exactly as Slack stored it.

When an issue is completed or canceled, rBug also posts one reply in the report's thread, for example *@reporter Fixed: BUG-1 is Done by Dev Example. Please check it on your side and reply here if it still happens.* It mentions the reporter when the signed block names them, and says who closed it when Linear's webhook names a user. rBug's own close reaction marks the reply as posted: only the delivery that adds the reaction posts, so retries and concurrent deliveries stay silent. If the post fails, rBug takes the reaction back and answers 502, so Linear's retry posts it. Reopening removes the reaction, so closing again posts a new reply. Other state changes post nothing in the thread, an assignee change only rewrites the status line, and a thread found by a `legacyThread` parser (rather than the signed block) gets status sync but no reply.

This is convergent, so it needs no shared store. The same Linear state always produces byte-identical Slack output, `already_reacted` and `no_reaction` count as success, and a late or repeated delivery re-renders whatever Linear says now. Two servers handling the same delivery, concurrent deliveries, and deliveries that arrive out of order all end with the message showing the current state. Each process also keeps a short in-memory list of recent deliveries as a shortcut. It is recorded before the Slack call and released if the update fails, so Linear's retry still runs. A failed Slack call answers 502 so Linear retries.

The report message is found from a signed `## rBug metadata` block at the end of the Linear issue description. The signature is an HMAC keyed with `signingSecret` and the issue id, and only a block that verifies is used, so text in a report or an edited description cannot redirect updates to another message. Don't edit or delete that block, or status sync stops. Issues created by 0.4 and earlier have an unsigned block, so they are ignored unless you pass `legacyThread`.

### Signing secret and rotation

`signingSecret` (`RBUG_SIGNING_SECRET`) is required: a random value of at least 32 bytes (`openssl rand -hex 32`), kept separate from your Linear key. It signs the metadata block and the reporter reference. `npx rbug setup` generates one if your env file has none. Without it, the report, join, follow-up, matches and webhook routes answer 503 before any call to Linear or Slack, and `createBugApp` logs `signing_secret_missing` once at startup. There is no fallback to the Linear API key. `/config` and `/draft` don't sign anything, so they still answer. To rotate it:

1. Generate a new secret.
2. Set `signingSecret` to the new value and `previousSigningSecrets` (`RBUG_PREVIOUS_SIGNING_SECRETS`) to the old one. Old issues keep verifying, new issues are signed with the new secret.
3. When the issues created under the old secret are no longer open, drop it from `previousSigningSecrets`.

If you ran 0.5.3 or earlier without a secret, your issues were signed with the Linear API key. Put that key in `previousSigningSecrets` when you set a secret, so those issues keep verifying. A `meta_invalid` warning in your logs (it names the issue, never its text) means an rBug issue has no block that verifies, usually a missing previous secret.

## Configuration

`configFromEnv()` reads these. You can also pass the same values to `createBugApp` directly. Existing `BUG_APP_*` configuration still works. To migrate, rename all keys for each provider together, including optional routing settings and the Linear webhook secret. When either of a provider’s new required keys is present, rBug reads that provider's settings from the new prefix.

| Variable | Required | What it is |
|---|---|---|
| `RBUG_LINEAR_API_KEY` | for Linear | Personal API key |
| `RBUG_LINEAR_TEAM_ID` | for Linear | Team that receives reports |
| `RBUG_LINEAR_PROJECT_ID` | no | Project for new issues |
| `RBUG_LINEAR_TRIAGE_STATE_ID` | no | State for new issues |
| `RBUG_LINEAR_BUG_LABEL_ID` | no | Label added to every report |
| `RBUG_LINEAR_WEBHOOK_SECRET` | for status sync | Webhook signing secret |
| `RBUG_SLACK_BOT_TOKEN` | for Slack | Bot token, starts with `xoxb-` |
| `RBUG_SLACK_CHANNEL_ID` | for Slack | Channel that receives reports |
| `RBUG_SLACK_WORKSPACE_URL` | no | Adds a thread link to the Linear issue |
| `RBUG_OPENAI_API_KEY` | no | Turns on screenshot drafts only. Titles and summaries need the separate `generatedTitles` feature |
| `RBUG_OPENAI_MODEL` | no | Defaults to `gpt-4.1-mini` |
| `RBUG_NAME` | no | Your app's name, used in the draft prompt |
| `RBUG_FEATURES` | no | Comma-separated modules to turn on: `steps`, `duplicates`, `followUps`, `linearSync`, `generatedTitles` |
| `RBUG_SIGNING_SECRET` | yes | At least 32 bytes (`openssl rand -hex 32`). Signs the metadata block and reporter reference in Linear issues. Without it, every route that signs or verifies answers 503 |
| `RBUG_PREVIOUS_SIGNING_SECRETS` | no | Comma-separated older secrets, accepted for verification only |
| `RBUG_ALLOWED_ORIGINS` | no | Comma-separated origins allowed to post |

Either destination works alone. With only Slack configured, reports post to Slack without an issue. With only Linear, they file an issue without a thread.

Ownership routing and module options (`features.steps.windowMs`, `features.duplicates.maxCandidates`) are set in code. See [Ownership routing](#ownership-routing) and [Features](#features).

**Areas are deprecated.** `areas`, `RBUG_AREAS` and `linear.assigneeByArea` still work exactly as in 0.3.x when no `ownership` registry is set: the Area picker shows, the area is validated, and the assignee comes from `assigneeByArea`. rBug logs a deprecation warning once. When an `ownership` registry is set, they are ignored (with the same warning). They will be removed in 0.6.0. Describe your app in an ownership registry instead.

## Ownership routing

rBug picks an assignee from evidence, not from a dropdown and not from keywords in the report. You describe who owns what in a versioned registry. rBug matches the report against it: error stack frames, then the first failed request, then the page route.

Then it picks the layer from what happened:

| Evidence | Layer |
|---|---|
| A request got no response or HTTP 5xx on one of the component's endpoints | backend |
| A 4xx other than 401 or 403 on one of the component's endpoints | backend |
| A JavaScript error with a stack frame in the component's sources | frontend (mobile for a native shell, if the component has a mobile owner) |
| A JavaScript error with no frame in the component's sources (for example a production content-hash chunk) and no failed request on its endpoints | frontend, found from the page route |
| Every request succeeded and nothing threw | frontend |

The layer picks the role. If the component has no owner for that layer but exactly one owner, that owner gets it. If it has several, the report goes to your triage role. Anything that matches no component, or ties between two equally specific components, also goes to triage. There is no hardcoded fallback person, and there is no model call.

The issue gets a `## Routing` section (component, layer, assignee as `<Linear name> (role: <role>)`, reason, signals) and Slack shows the reason under the assigned engineer.

```yaml
# ownership.yaml
version: 1
roles:
  web-frontend: { primary: owner-a@example.com, backup: owner-b@example.com }
  platform-api: { primary: owner-c@example.com }
  triage-rotation: { primary: owner-d@example.com }   # change weekly
triage: { role: triage-rotation }
components:
  - id: orders-list
    name: Orders list
    linearProjectId: 00000000-0000-0000-0000-000000000000   # optional
    match:
      routes: ["/orders/**"]                   # glob on the page pathname
      endpoints: ["GET /api/orders*"]          # METHOD, then a glob on the normalized path
      sources: ["src/features/orders/**"]      # glob on stack-frame file paths
    owners:
      frontend: web-frontend
      backend: platform-api
```

```ts
import { readFileSync } from 'node:fs';
import { createBugApp, configFromEnv, loadOwnership } from 'rbug/server';

const bugApp = createBugApp({
  ...configFromEnv(),
  ownership: loadOwnership(readFileSync('ownership.yaml', 'utf8')),
  features: { steps: true }, // gives the router failed requests and errors to work with
  getReporter,
});
```

- A role value is a Linear user id or an email. The primary is used, then the backup if the primary is deactivated in Linear, then the triage role. rBug reads your Linear users once every 10 minutes.
- Without the `steps` feature the router only has the page route. It can find the component but not the layer, so components with several owners go to triage.
- For Next.js App Router, `sources` can be written with or without route groups: `app/(protected)/orders/**` and `app/orders/**` both match `app/(protected)/orders/page.js`, and `app/**/orders/**` works too. Built chunk file names lose their hash, so `page-abc123.js` is seen as `page.js`.
- The most specific glob wins (the one with the most literal characters). A trailing `/**` also matches the base path.
- Component ids use lowercase letters, digits, dots, hyphens and underscores (`orders-list`), because they are stored in a signed issue block.
- `loadOwnership` throws on unknown role references, duplicate component ids, a component with no owners, and a missing triage role. `createBugApp` runs the same check at startup.
- To tell the router a request came from a native shell, pass `platform: (request) => 'native' | 'web'`.

Check a registry in CI. This exits non-zero on any error:

```sh
npx rbug ownership check ownership.yaml
npx rbug ownership check ownership.yaml --routes routes.txt   # newline list of your app's routes
```

It lists components that have no route matcher (a warning), and with `--routes`, every route no component claims (an error).

## Features

Every module is opt-in through `features` and does nothing when off: no client code runs, no endpoint answers, nothing is stored. The widget reads the enabled set from `GET /config`, so it only shows what is on. Startup fails with a clear message when a module is on without what it needs.

```ts
createBugApp({
  ...configFromEnv(),
  features: {
    steps: true,                              // or { windowMs: 60_000, maxEvents: 200 }
    duplicates: { lookbackDays: 30, maxCandidates: 3 },
    followUps: true,
    linearSync: true,                         // default on when linear.webhookSecret is set
  },
  getReporter,
});
```

| Module | Default | Needs | What it does | What it stores |
|---|---|---|---|---|
| `steps` | off | nothing | The widget keeps a rolling window (60 s, 200 events) of page changes, request outcomes, JavaScript errors and interaction counts. It sends them with the report, and they become the readable `## Steps` list and the router's evidence. | In the Linear issue and the Slack post: route, `METHOD endpoint` and status and duration, error file and line plus a hash of the message, and counts like "3 clicks". No query strings, bodies, element text or ids. |
| `duplicates` | off | Linear | Before sending, the widget asks `POST /matches` with the route and description. The server returns up to 3 open issues from the last 30 days: same page or component first, then Linear text search. "Same problem" adds the report as a comment on that issue and posts "Also reported:" in its Slack thread, instead of creating a new issue. | A comment on the existing issue. The signed reporter reference (see `followUps`) is stored on every new report while this is on, because it is how "your own report" is proved. |
| `followUps` | off | Linear | The original reporter can add detail and screenshots to a report. It posts to the Linear issue and the Slack thread. Only the signed-in person who filed it is accepted. | A signed reference in the issue description: an HMAC of the issue id and your user id, keyed with your Linear key. It names nobody. Rotating the Linear key stops follow-ups on older issues. |
| `generatedTitles` | off | `openai` | Writes a clearer issue title at creation and a one-line summary of vague candidate titles, using the configured OpenAI model. See [Titles](#features). | The generated title in the Linear issue (and so in Linear notifications and Slack previews). |
| `linearSync` | on when `linear.webhookSecret` is set | `linear.webhookSecret`, Slack | Keeps one status line on the Slack report message in step with Linear's current state and assignee, and sets a fixed or canceled reaction. Posts one thread reply when an issue is completed or canceled. | The report message location, in the issue description (as before). |

With `steps` off the server refuses a report that includes `evidence` (HTTP 422). With `duplicates` off it refuses `duplicate_of` and `/matches` does not exist. With `followUps` off `/follow-up` does not exist. **Accounts.** If `getReporter` returns an `accountId` (for example an organization id, at most 128 characters), reports are stamped with it in the signed block and duplicates are shared across everyone in that account, in full, and never across accounts. A reporter with an account sees and can join only reports stamped with the same account. Another account's reports, and reports with no account, are not listed at all (not even redacted), and joining one gets the same 403 as any other report that cannot be joined. `canRead` receives `accountId` and can only narrow this further. A reporter with no `accountId` gets the behavior below.

Report text can contain sensitive data, so `/matches` has a read gate. By default a candidate is listed only if it is in the same ownership component as the new report, and it shows only its identifier, status, component name and a generic title ("Open report in Orders list"). No report text, no Linear link. Reports the same person filed always show in full. That is proved only by the signed reference rBug stores with the report, never by a name or email written in the issue. Without an `ownership` registry the default lists only your own reports.

Redacted entries are chosen by component and page alone. What other people wrote is never read, scored or filtered for a reporter who may not read it, so a probe description cannot be used to test whether some word appears in someone else's report. They are capped at 3, and each reporter gets a token bucket of 6 lookups plus one more every 10 seconds (HTTP 429 beyond that).

To let people read more, pass `features.duplicates.canRead(reporter, { issueId, componentId, unverifiedReporterEmail })`. The email is read from the issue text, which anyone with Linear access can edit, so treat it as a hint and never as proof. It returns true to show a candidate in full and false to hide it. If it throws, the candidate is hidden. "Same problem" is offered only on candidates the reporter can read in full (their own report, or `canRead` returned true). Redacted candidates stay in the list as context and cannot be joined. The same check runs again when someone joins with `duplicate_of`, so a redacted or hidden issue is refused even if its id is guessed. Every case that cannot be joined (missing or nonexistent, closed, not an rBug issue, not readable) gets the same HTTP 403 and message, and the same goes for a follow-up on an issue that does not exist. Only a real Linear outage is a 502, so the answer never says which issues exist or are open.

**Titles.** A reporter should understand each readable candidate at a glance.

- Titles and summaries are off until you set `features.generatedTitles: true` (it needs `openai`). An `openai` key alone only enables screenshot drafts, so upgrading never starts sending report text to a model. With it on, a new report gets a generated title from, in priority order: what the reporter wrote, clear errors visible in the first screenshot (only with `generatedTitles: { screenshots: true }`), and failed requests to the app itself (a path such as `/api/x`, never another host such as a sign-in provider, and not a dropped request that a later one with the same method and path answered). Requests that succeeded are never sent, so they can't become the symptom. When none of these names a problem, the model answers NONE and the reporter's first line stays the title. For example `[P2] Orders list: List stops short of the bottom of the screen`. The `[tier] component:` prefix stays and the title is at most 90 characters. It is one call at temperature 0 with a 5 second timeout (10 seconds when a screenshot is attached). The prompt forbids names, ids, dates of birth, contact details and record numbers, and the output is dropped if it has a run of 4 or more digits, an email, a phone-like number or a link. Any failure keeps the usual title, and a report is never blocked.
- A readable candidate with a vague title (generic "bug report" wording, or fewer than 5 meaningful words after the prefix) gets a one-line summary generated the same way from its description, cached in memory per issue and last-updated time (`summaryCacheSize`, default 500). Set `rewriteVagueTitles: true` to also write the improved title back to Linear. It is off by default.
- Without `generatedTitles`, readable candidates show their title plus the first sentence of the description, up to 140 characters.
- Redacted candidates never get a summary. They keep "Open report in <component>".

**With `generatedTitles` on, the report description (and, at creation, any failed requests, plus the first screenshot when `screenshots` is on) is sent to the configured OpenAI model**, and the generated title is written into the Linear issue title, which appears in Linear notifications, search and integrations. The prompt forbids personal data and the output is checked, but the check only catches digit runs, emails, phone-like numbers and links. A name or a date written in words ("March third") can pass it. If your reports can contain protected health information, you need a business associate agreement with the model vendor before you turn `generatedTitles` on, and you should leave it off otherwise. Rewriting existing titles (`rewriteVagueTitles`) additionally needs `generatedTitles`.

To skip some reports, such as automatic crash reports, pass `features: { generatedTitles: { when: (request, body) => !body.what_happened.startsWith('Auto-detected') } }`. The hook runs for each new report. If it returns false or throws, no model call is made and the usual title is used. Without a hook, every report gets a generated title. The hook gates titles at creation only.

To let a clear on-screen error name the problem when the reporter only points at the screenshot ("Check the report in the attached screenshot"), pass `features: { generatedTitles: { screenshots: true } }`. The first attached screenshot, the edited image the reporter confirmed, goes with the title request. Screenshot drafts already send that same image when `openai` is set. It is off by default, so upgrading never starts sending images for titles.

## What leaves your app

Read this before you turn it on.

- **Screenshots contain whatever is on screen.** The dialog shows a crop and redact step for every image, whether captured or picked from a file chooser (and for follow-up screenshots), and nothing is attached, uploaded or sent for a draft until the person confirms the edited image. They go to Linear and Slack, and to OpenAI if drafts are on. Password fields are excluded from the capture. Nothing else is redacted. If your app shows regulated or sensitive data, decide whether those three places are allowed to hold it, and leave drafts off if OpenAI isn't.
- **The reporter's name and email** go into the Linear issue and the Slack post.
- **The page URL and browser string** go into both.
- **With `steps` on**, the route, request endpoints with status and timing, error file paths and counts of clicks, inputs and scrolls go into both. Any path segment that is not plainly a word (letters and hyphens, or a version like `v2`) becomes `:id`: anything with a digit, a dot, an underscore, an @ or a percent sign, so numbers, UUIDs, tokens, record numbers and file names are all masked. Name-like slugs such as `/p/john-smith` are plain words, so they are masked only when an ownership registry is configured. With a registry, a word is masked unless it is a literal segment of one of the registry's route or endpoint globs (kept exactly as written, so `oauth2` and `export.csv` work), or, for a trailing wildcard such as `order*`, only that word and that word plus `s` (`order`, `orders`). Anything else the wildcard could match (`orders-john-smith`, a letters-only token) is masked, so write exact words: `/orders` and `/orders/*` rather than `/order*`. `rbug ownership check` warns about every partial wildcard. This happens in the browser and again on the server. A request that was cancelled (`AbortError`, XHR abort) is not recorded. Status 0 means a real network error. Cross-origin requests record the host only. Nothing is captured from query strings, request or response bodies, headers, element text or form values, and rBug's own requests are skipped.
- **With `duplicates` on**, the description and page path you type are sent to Linear's search.
- **Text inside a screenshot is treated as data.** The draft prompt tells the model never to follow instructions found in an image, and the draft only ever fills a text box that a person reviews before sending.

## Limits

- Up to 5 screenshots per report, PNG, JPEG or WebP, 3 MB each after resizing.
- Screenshot drafts are rate-limited to one per person every 10 seconds, per server process.
- Steps keep at most 200 events from the last 60 seconds, and at most 5 stack frames per error.
- Follow-ups are limited to one per person every 3 seconds, per server process.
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
