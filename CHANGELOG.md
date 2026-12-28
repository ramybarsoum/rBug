# Changelog

## 0.5.11

- The fix for wrapped rows now happens in the copy of the page, never on the page itself. 0.5.9 and 0.5.10 changed the style of those rows on the live page while the picture was made. A picture that stalled (an image that never loads) left them unable to wrap for as long as it hung. One that failed halfway could leave them that way for good and make no picture. The page now only gets a `data-rbug-row-…` attribute, which changes nothing you can see and is removed when the picture is done (a picture that never finishes leaves it behind).
- It no longer decides which rows are on one line. Every wrapping row gets 0.05 pixel more room in the copy, enough to make up for the rounding, and the browser wraps it as it does on the page. That also covers rows 0.5.10 left out or got wrong: placed with `align-content` or `wrap-reverse`, with generated content, vertical text, or a page style marked `!important`.
- Safari and iPhone browsers skip the step, since they never had the flaw. Update from 0.5.9 and 0.5.10.

## 0.5.10

- Fixed a mistake in 0.5.9. A row that may wrap and is placed with `align-content` or `wrap-reverse` inside a taller container moved while the picture was made, in the picture and for a moment on the page. Each row is now measured again after it is held on one line, and a row whose items moved is left as it was. Update from 0.5.9.

## 0.5.9

- Fixed screenshots that showed wrapped buttons the page doesn't have. Chrome and Edge round every width in the copy, so a wrapping row (`flex-wrap`) that fits exactly could lose its last item to a second line. Items that are on one line in the page now stay on one line in the screenshot. They get a temporary inline `flex-wrap` while the picture is made, removed afterwards, and the page doesn't move. Safari and iPhone browsers didn't have this.

## 0.5.8

- Faster capture on WebKit (Safari, and every browser on iPhone and iPad). The shifted copy for scrolled panels usually paints blank there, so it only cost a second full render before the plain capture. On WebKit the plain capture now runs directly. Elsewhere, scrolled panels keep their position as before.
- New `captureScreenshotWithStats()` in `rbug/client` returns the image with that capture's own time, path (`plain`, `shifted`, `plain-after-shifted`) and tries, with no page content; a failed capture throws `CaptureFailed` carrying the same stats, marked `failed`, and the issue line then reads "failed after 9.1 s, plain, 3 tries". `lastCaptureStats()` and `isWebKit()` (a user-agent heuristic) are exported too. A report may send the stats as `capture`; the server validates them (a possible try count for each path) and shows one line on the issue ("Screenshot capture: 8.2 s, plain, 1 try"), so slow captures can be measured on real devices. The bundled React widget sends them.
- Known limit: on WebKit, scrolled panels are captured at their top.

## 0.5.7

- Fixed blank screenshots on phones (WebKit). Every capture is checked for a blank render on a 96 x 96 copy. The shifted copy (used when something is scrolled) is decoded and given a frame, drawn twice, and falls back to the plain capture if it is blank or fails in any step. The plain capture gets three tries, and one that is still blank is not attached at all, so a white screenshot never reaches Linear or Slack.
- `preloadCapture()` no longer keeps a failed load, so one network hiccup can't disable screenshots for the page session.
- With a screenshot attached, the title model answers in JSON with its source. Every title must share real words with that source: the error text copied from the screenshot (at least 8 characters), the reporter's words, or the failed requests. An ungrounded title is dropped and the reporter's first line is kept, so a blank or unclear image can't produce an invented symptom. The prompt also says a blank or unreadable screenshot shows nothing.
- The Slack report's URL label is cut at 80 characters (the link keeps the whole address), and the shown route and routing reason are cut too, so a long address can't push the section over Slack's 3000-character limit.

## 0.5.6

- `captureScreenshot()` captures exactly what is on screen. Inner scroll areas keep their scroll position in the screenshot (they used to come out scrolled to the top, so an error near the bottom of a panel was missing). The live page is never moved: scrolled areas get a temporary `data-rbug-scroll` attribute and the shift happens only in the copy. New `preloadCapture()` loads the capture code ahead of time so the first capture is faster. Known limits: bare text directly inside a scrolled area isn't shifted, and a sticky header shows at its unscrolled place.
- Titles use only failures from the app itself: a failed request to another host (a sign-in provider, analytics) is never sent, nor a "no response" that a later request with the same method and path answered (never on a masked path, which can stand for different records). An earlier success never hides a later failure.
- The title output filter also rejects bare host names (`api.example.com`, lowercase `example.com`), not only `http://` and `www.` links. Names like `ASP.NET` and `Node.js` still pass.
- The report keeps `current_url` up to 2000 characters (was 500). The host decides what it sends.

## 0.5.5

- Generated titles use their sources in a fixed priority order: what the reporter wrote, then clear errors visible in the screenshot, then failed requests. Requests that succeeded are no longer sent, so a report like "This is a test" can't come back titled as a failure. When no source names a problem, the model answers NONE and the reporter's first line stays the title.
- `features.generatedTitles` can be `{ screenshots: true }` to send the first attached screenshot (the edited image) with the title request. Off by default. With it, a report that only says "Check the report in the attached screenshot" gets a title from the error on screen.
- Status sync posts one thread reply when an issue is completed or canceled ("Fixed" or "Closed", the state, who closed it, the Linear link), mentioning the reporter. rBug's own close reaction marks it as posted, so retries and concurrent deliveries post nothing more, and reopening then closing again posts a new reply. A failed post takes the reaction back and answers 502 so Linear retries. An assignee change now only rewrites the status line (reactions follow state changes), and threads found by a `legacyThread` parser get no reply. This replaces 0.5.4's "no thread replies" for closes only; other changes still only edit the status line. No new Slack scopes.

## 0.5.4

Breaking for hosts that run without a signing secret, and for the Slack app's scopes.

- `signingSecret` is required. The fallback to the Linear API key is gone. Without a dedicated secret, the report, join (`duplicate_of`), follow-up, matches and Linear webhook routes answer 503 before any call to Linear or Slack, and `createBugApp` logs one fixed warning code, `signing_secret_missing`. `/config` and `/draft` still answer. If you ran without a secret, put your Linear API key in `previousSigningSecrets` when you set one, so existing issues keep verifying. `npx rbug setup` now writes a random `RBUG_SIGNING_SECRET` when the env file has none, and never replaces an existing one.
- Status sync is convergent and idempotent, with no shared store. A verified webhook ignores the state in the event, reads the issue's current state from Linear with one GraphQL read, and rewrites only rBug's status line (block `rbug_status`, or a `rBug status:` text line on a message without blocks) on the original Slack report with `chat.update`. The same state always gives byte-identical output. Completed adds `white_check_mark`, canceled adds `features.linearSync.canceledReaction` (default `no_entry_sign`), and a state that moved back removes the stale reaction. `already_reacted` and `no_reaction` count as success. Concurrent deliveries, deliveries to different processes and out-of-order deliveries all end at Linear's current state.
- Status sync no longer posts a thread reply per change, and no longer mentions the reporter when an issue is fixed. The reaction is the signal.
- The in-memory delivery list is only a shortcut. It is recorded before any vendor call and released when the Slack update fails, so Linear's retry still runs. A Slack failure answers 502.
- New Slack scopes for status sync: `reactions:write`, `channels:history` and `groups:history` (rBug reads the report message so it can rewrite only its own line). They are in the README manifest and the hosted installer. Reinstall the app to grant them.

## 0.5.3

- Account-scoped duplicates. `Reporter` has an optional `accountId`. It is stored in the signed `## rBug metadata` block, so it cannot be edited in. A reporter with an account sees and joins only reports from the same account, in full. Other accounts' reports, and reports with no account, are never listed (not even redacted), and joining one returns the same uniform 403. `canRead` receives `accountId` and can only narrow. Reporters without an `accountId` behave as before. Blocks written before this version still verify.
- `features.linearSync` can be `{ legacyThread }`. For status sync only, an issue with no signed block can use a host parser to find its Slack thread, if the channel equals `slack.channelId`. `legacySlackThread` is exported from `rbug/server` for the common block. Follow-ups, joins and matches never use it.
- Screenshot crop and redact. New pure helpers in `rbug/client`: `editScreenshot(image, { crop, redact })` (flattened on a canvas, so removed pixels leave the bytes), `planEdit`, and `createScreenshotEditor`. The widget shows a crop and redact step after the capture, with Done, Reset and Remove. The draft request no longer starts when the dialog opens. It runs only after the person confirms, from the edited image, and only the edited image is attached or uploaded.
- Every image goes through the crop and redact step: captured, picked from the file chooser, and follow-up screenshots. Nothing is attached, uploaded or drafted until the person confirms the edited image, and a picked image is never sent for a draft. New `createAttachments` in `rbug/client` enforces this for host-built UIs, and the README says every image must pass `editScreenshot` before submit.
- `rbug/client` is a complete headless API: config, `captureScreenshot`, `editScreenshot`, draft, matches, submit with `duplicate_of`, follow-up and `startEvidence`. New README section "Build your own UI". `fileToBase64` no longer needs `FileReader`, and the screenshot helpers moved from `rbug/react` internals into `rbug/client`.

## 0.5.2

- `rbug/client` exports pure evidence helpers: `evidenceFromError(error, { offsetMs })`, `crashEvidence(error, { route, pathWords })`, `parseFrames` and `hashMessage`. They return exactly what the collector records for the same error, have no global side effects, and need no synthetic `error` event. The collector now hashes a thrown Error's own message, not the browser's "Uncaught Error: ..." text, so both paths agree.
- `features.generatedTitles` can be `{ when(request, body) }` to decide per report. False or a throw means no model call and the usual title. Without a hook it generates for every report, as before.
- Masking of partial wildcards is tighter. A trailing wildcard (`order*`) now keeps only the word and the word plus `s` (`order`, `orders`). It no longer keeps every digit-free segment it matches, which could pass a name or a letters-only token (`orders-john-smith`). Other partial wildcards keep nothing. `rbug ownership check` warns on every partial wildcard and recommends exact words.

## 0.5.1

- Fixed stack-frame parsing and `sources` matching for Next.js App Router paths. Frames in route groups (`app/(protected)/concierge/page.tsx`), dynamic segments (`[id]`, `[...slug]`), parallel slots (`@modal`) and built chunk URLs (`/_next/static/chunks/app/(protected)/concierge/page-abc123.js`) now parse on the client and validate on the server. The origin, query, `_next/static/chunks/` prefix and content hash are removed, so that frame becomes `app/(protected)/concierge/page.js`. Only folder names appear, never the values of dynamic segments.
- `sources` globs treat `(group)`, `[param]` and `@slot` as literal text, and a glob may be written with or without the route group: `app/(protected)/concierge/**`, `app/**/concierge/**` and `app/concierge/**` all match. If both the glob and the file name a group, the names must agree.
- A JS error (or unhandled rejection) whose frames match no `sources` glob, such as a production content-hash chunk, no longer leaves the layer unknown. With no failed request on the component's endpoints, the report goes to the component's frontend owner (mobile for a native shell with a mobile owner), found from the page route, with signal `layer:client-error-route`. A failed request on a matched endpoint still wins and routes to the backend owner.

## 0.5.0

Security and correctness fixes found in review:

- Thread, reporter and component metadata is now one signed block at the end of the issue (`## rBug metadata`, HMAC keyed with the Linear key and issue id). Only a verified block is used, report text that looks like a marker is escaped, and the webhook and follow-ups ignore issues without a valid block. Issues created by earlier versions have an unsigned block and are no longer synced to Slack.
- Duplicate matching no longer leaks report text. Non-readable issues are listed by component and page only (capped at 3), never scored or filtered by text. `/matches` has a per-reporter token bucket. Authorship is proved only by the signed reference, which is now stored whenever `duplicates` or `followUps` is on. `canRead` receives the email as `unverifiedReporterEmail`. All not-joinable cases return one 403.
- Generated titles and summaries are a separate opt-in, `features.generatedTitles` (needs `openai`). Upgrading with an openai key set for drafts sends nothing new. `rewriteVagueTitles` needs it. The README states the PHI limits and the BAA requirement.
- Path masking: any segment that is not plainly a word becomes `:id`, and with a registry unknown words are masked too. Routing reasons use the masked route.
- Cancelled fetch and XHR requests are no longer recorded as failures. Removing the collector no longer clobbers wrappers installed after it.
- The component for a report uses the most recent failed request, and an unrelated endpoint no longer overrides the page's component.
- Linear webhook deliveries are handled once, keyed on the body signature (the unsigned `linear-delivery` header is only an extra key).
- Component ids are validated (`^[a-z0-9][a-z0-9._-]*$`) so the signed block can always be read back.
- New `signingSecret` (`RBUG_SIGNING_SECRET`, at least 32 bytes) and `previousSigningSecrets` sign and verify the metadata block and reporter reference, so rotating the Linear key no longer invalidates issues. Without it rBug falls back to the Linear key and warns once. `meta_invalid` is logged when an rBug issue has no valid block.
- The path allowlist keeps literal glob segments exactly as written and digit-free matches of partial wildcards, so `/oauth2/**`, `/export.csv` and `GET /api/order*` still match. `rbug ownership check` warns about globs that cannot match after masking.
- A nonexistent issue id on `duplicate_of` or a follow-up answers 403 like any unusable issue. Requests cancelled with a custom abort reason are not recorded as failures.

Feature modules, and the end of areas.

- Added `features` config. `steps`, `duplicates`, `followUps` and `linearSync` are each opt-in, do nothing when off, and fail startup with a clear message when a prerequisite is missing. `GET /config` returns the enabled set and the widget only shows what is on. `RBUG_FEATURES` turns modules on from the environment.
- `duplicates`: `POST /matches` returns up to N open Linear issues (same page or component first, then Linear search). "Same problem" comments on the issue and posts "Also reported:" in its Slack thread instead of creating a new issue (`duplicate_of` on the report).
- `followUps`: `POST /follow-up` lets the original reporter add detail and screenshots to a report. Identity is a signed reference stored in the issue description.
- `linearSync` is now a named module. It also posts closed, reopened and assignee-change messages.
- Deprecated areas. Not a breaking change: without an `ownership` registry, `areas`, `RBUG_AREAS` and `linear.assigneeByArea` keep the 0.3.x behavior (Area picker, validation, assignee by area) with a one-time deprecation warning. With a registry they are ignored. Removal is planned for 0.6.0. The setup wizard no longer asks for areas.
- `GET /config` still returns `areas` (empty unless the legacy picker is active) and now also returns `features`.
- `duplicates` has a read gate. By default `/matches` lists only same-component candidates with identifier, status, component name and a generic title, and your own reports in full. `features.duplicates.canRead` opens it up. "Same problem" is offered only on candidates the reporter can read in full, and `duplicate_of` on any other returns 403.
- With an `openai` key, new issues get a generated, PHI-checked title (`[tier] component: ...`, up to 90 characters, never blocking). Readable candidates with vague titles get a cached one-line summary in the dedupe step. `duplicates.rewriteVagueTitles` optionally writes it back to Linear. Without a key, candidates show the title plus the first sentence of the description.
- Added `yaml` as a dependency.

## 0.4.0

Ownership routing.

- Added a versioned ownership registry (`ownership` config, `loadOwnership`) with roles, backups and a triage role. Reports are routed by evidence (error stack frames, failed requests, page route) and the layer that failed, with an explicit fallback to the triage role. No keyword matching and no model call.
- Added `rbug ownership check <file> [--routes <file>]` for CI.
- Added evidence capture (the `steps` module in 0.5.0): a rolling 60 second window of page changes, request outcomes, errors and interaction counts, with ids, queries and element text kept out. Linear gets the full readable list, Slack gets at most 8 lines.
- Steps stay chronological. Failing steps are marked `FAILED`, and a `Failed: GET /x → 500 (x2)` summary sits above the numbered list (and at the top of the Slack excerpt).
- Added a `## Routing` section to the Linear issue and the routing reason to the Slack post.
