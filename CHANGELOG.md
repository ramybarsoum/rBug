# Changelog

## 0.5.0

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
