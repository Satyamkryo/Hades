# Implementation Plan: The dashboard

## Overview

This plan builds the read-only dashboard in four build tasks (activity feed, server and live
stream, App window and `hades_dashboard`, page wiring), then the docs, one checkpoint and the
real-repo check. The finished pages in `packages/mcp-server/src/dashboard/ui/` keep their markup,
inline styles and copy; wiring only adds hooks, templates, state cards and `data.js`.

The review choices are listed under "Decisions" in `requirements.md`.

## Tasks

Each task ends with `npm run build` at the root passing, plus only the test files it adds or
changes (`npx vitest run <files>` in `packages/mcp-server`). Full suites run only at the
checkpoint, and the user runs them. Every core task builds its feature in full and has exactly ONE
required test, its main success path. The only other required tests are the three safety tests
(2.5, 4.7, 4.8). Existing tests that a change would break are updated in the task that breaks them.
Paths are relative to `packages/mcp-server/` unless they start at the repo root or `packages/`.
Every test uses a temporary Hades home and an injected launcher; no test opens a real browser or
writes to the real `~/.hades`. Planted secrets and key-shaped values are built at run time from
parts. The only required checkpoint is task 6.

- [ ] 1. Activity feed
  - [ ] 1.1 Write `src/dashboard/activity/events.ts` (event types and strict zod schema with the
    string caps), `allowlist.ts` (the input and count tables of the design) and `log.ts`
    (`ActivityLog`: Session id and number, `emit()` with redaction and schema check, 500-event
    ring, call states, listeners, write queue with the 1,000 cap, 5 MB rotation, pruning to the
    newest 20 matching files, `flush()`, failures logged once)
    - _Requirements: 1.7, 1.8, 2.1, 2.2, 2.3, 2.4, 2.5_
  - [ ] 1.2 Write `src/dashboard/activity/tap.ts` (per-call recorder: allowlisted inputs, repo id and
    name, path and SHA checks, Secret file filter, counts, Cerberus fields, warnings, error text).
    Add `ServerDeps.activity` (no-op default) and `ToolContext.activity` in `tool-kit.ts`; emit
    `tool-start` and `tool-end` in `defineTool`; make the three sinks in `progress.ts` also call
    `ctx.activity.phase()` and `peek()`; record `ask_history`'s file and lines as a peek. Wire the
    real `ActivityLog` in `index.ts` (flushed on shutdown). Recorder failures never reach a tool
    - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.9, 2.4_
  - [ ] 1.3 Core test `test/dashboard/activity.test.ts`: a `judge` call on a temp repo through
    `connect({ hadesHome, activity })` writes `tool-start`, a `history` `phase` with a repo-relative
    file, a `peek` and `tool-end` to `<home>/activity/<session>.jsonl`, in that order
    - _Requirements: 1.1, 1.2, 1.3, 1.4, 2.1_

- [ ] 2. Dashboard server and live stream
  - [ ] 2.1 Write `src/dashboard/server/guard.ts` (Host, method, first-request token to cookie and
    redirect, cookie check with constant-time compare), `static.ts` (path pattern, no `..`,
    realpath containment, regular files, type allowlist; roots `dist/dashboard/ui` and
    `dist/dashboard/assets` only) and `http.ts` (`startDashboard()` on `127.0.0.1` port 0, 32-byte
    token, security headers on every response, the route table with `/api/session` and `/api/live`, redacted JSON,
    `500` with one line on reader errors, `close()`)
    - _Requirements: 3.1, 3.2, 3.3, 3.4, 3.5, 3.6, 3.7, 3.8, 3.9_
  - [ ] 2.2 Write `src/dashboard/server/sse.ts`: `/events` stream of the Session's events with `id`,
    `Last-Event-ID` replay from the ring, 15 s keep-alive, at most 8 clients, all streams ended on
    `close()`
    - _Requirements: 4.1, 4.2, 4.3_
  - [ ] 2.3 Add `scripts/copy-dashboard.mjs` to the `build` script: copy `src/dashboard/ui` to
    `dist/dashboard/ui`, and the repository's `assets/hiro/`, `assets/dashboard/`,
    `assets/icons/dashboard/` and `assets/icons/hades.ico` to `dist/dashboard/assets/` (same layout);
    start the server from `index.ts` when
    `HADES_DASHBOARD` is not `off` and close it on shutdown
    - _Requirements: 3.5, 5.5_
  - [ ] 2.4 Core test `test/dashboard/server.test.ts`: after the token redirect, `/api/live` returns a
    running call and `/events` delivers an event emitted after the stream opened
    - _Requirements: 3.3, 4.1_
  - [ ] 2.5 Safety test `test/dashboard/guard.test.ts`: no token, a wrong token, Host
    `localhost:<port>` and Host `127.0.0.1:<other port>` each get `403` with an empty body
    - _Requirements: 3.2, 15.2_

- [ ] 3. App window and `hades_dashboard`
  - [ ] 3.1 Write `src/dashboard/window/mode.ts` (`HADES_DASHBOARD` parsing, other values become
    `manual` with one stderr line), `browser.ts` (the per-platform candidate lists) and `open.ts`
    (detached `spawn` with an argument array, no shell, `error` listener, `unref`; injected
    launcher)
    - _Requirements: 5.1, 5.2, 5.8_
  - [ ] 3.2 Add `ServerDeps.dashboard` with `onFirstCall()`: in `auto` the first tool call of the
    Session opens the App window once; with no browser found, the call's summary text ends with the
    note line holding the Dashboard URL. `manual` and `off` open nothing
    - _Requirements: 5.2, 5.3, 5.4, 5.5, 5.6, 5.7_
  - [ ] 3.3 Write `src/tools/hades-dashboard.ts` (no inputs, read-only; opens the window, returns the URL
    and whether a window started; says how to turn the dashboard on when it is `off` or failed) and
    register it in `server.ts`; update tests that list the registered tools
    - _Requirements: 6.1, 6.2, 6.3_
  - [ ] 3.4 Core test `test/dashboard/window.test.ts`: in `auto`, the first tool call starts the fake
    launcher once with `--app=<url>` and `--user-data-dir=<home>/dashboard-profile`, a second call
    does not, and `hades_dashboard` starts it again
    - _Requirements: 5.2, 6.1_

- [ ] 4. Wire the seven pages to real data
  - [ ] 4.1 Engine: add the `migrate` option to `findNewestReport` and `readLatestReport` in
    `packages/engine/src/report/store.ts` (default `true`). Write `src/dashboard/data/repos.ts`,
    `judgment.ts`, `underworld.ts`, `archive.ts` and `cerberus.ts` as in the design, and
    add their routes (`/api/repos`, `/api/repos/<id>/judgment`, `/underworld`, `/archive`,
    `/api/cerberus`)
    - _Requirements: 8.1–8.6, 9.1–9.6, 10.1–10.4, 11.1–11.4, 13.1, 13.2, 13.7, 14.2, 14.3, 14.7_
  - [ ] 4.2 Write `src/dashboard/ui/data.js`: `get`, `fill` (`textContent` and checked attributes
    only), `list` with templates and "Show N more", 3-line "Read more", live stream, reload on
    result-saving tools, Séance lost state with "Try again", Repo selection and sidebar links,
    local times and ages, the step-list labels
    - _Requirements: 4.4, 4.5, 5.7, 13.5, 13.6, 14.5, 14.6_
  - [ ] 4.3 Wire `live.html` and `home.html`: `data-page`, `data-h` hooks with sample values removed,
    `<template>` cards (steps, peeks, earlier calls, whispers, repo cards, sidebar repos), state
    cards (napping, no repos, loading, error); when idle the running-tool card keeps the last
    finished call, titled "… finished"; keep markup, inline styles and copy
    - _Requirements: 4.6, 4.7, 7.1–7.8, 13.1–13.5_
  - [ ] 4.4 Wire `judgment.html` and `underworld.html`: Omen card template with severity, Echo,
    Escaped soul badge, cited finding and collapsed prompt; severity filter and tally; summary;
    haunted files; Summoning counts and Escaped soul template; Warding card with Scanner status and
    finding template; the no-Judgment, Underworld empty and Warding empty states
    - _Requirements: 4.6, 4.7, 8.1–8.7, 9.1–9.7_
  - [ ] 4.5 Wire `archive.html`, `cerberus.html` and `phantom.html`: Archive status, counts, code
    block and the Archive empty state; Cerberus last review, landed-Omen template, token pill,
    refusal card and empty state; Phantom sample sections hidden and only the Phantom empty state
    shown
    - _Requirements: 4.6, 4.7, 10.1–10.5, 11.1–11.5, 12.1, 12.2_
  - [ ] 4.6 Core test `test/dashboard/screens.test.ts`: for a temp repo with a saved verdict,
    Underworld report, whole-repo Warding report and Archive file (written by the engine's own
    functions), `/api/repos` and the four repo endpoints return the expected values, and every page
    loads `data.js` and holds its templates and state cards
    - _Requirements: 8.1, 9.1, 9.4, 10.1, 11.1, 13.1_
  - [ ] 4.7 Safety test `test/dashboard/no-leak.test.ts`: with a planted secret in a tracked file and in
    the environment (fake token built from parts), file content, diff text and commit body markers,
    and an Omen text marker, run `judge`, `submit_omens`, `ward` (fake Scanners) and `resurrect`;
    then no marker appears in the Activity log, and the secret and the file, diff and commit body
    markers appear in no page, endpoint or stream response
    - _Requirements: 1.7, 1.8, 14.7, 15.2_
  - [ ] 4.8 Safety test `test/dashboard/read-only.test.ts`: GET every page, every endpoint and the
    stream for a temp repo with saved results (and a legacy report in `<home>/reports/`); the Repo
    (HEAD, `git --no-optional-locks status --porcelain=v2 -z`, index bytes and mtime, file tree) and
    the Hades home outside `activity/` are unchanged
    - _Requirements: 14.1, 14.2, 14.3, 15.2_

- [ ] 5. Docs
  - [ ] 5.1 README: the dashboard, `HADES_DASHBOARD` (`auto`, `manual`, `off`) in the environment
    table, the `hades_dashboard` tool in the tool table, what the Activity log holds and never holds,
    where it lives and its size limits, and that redaction cannot guarantee secrets in unknown
    formats are caught
    - _Requirements: 16.1_
  - [ ] 5.2 `AGENTS.md` and `.kiro/steering/product.md`: the dashboard moves to built, `hades_dashboard`
    joins the tool list; change nothing else
    - _Requirements: 16.2_
  - [ ] 5.3 `THIRD_PARTY_LICENSES`: a fonts section for Bricolage Grotesque, Inter and JetBrains Mono
    (SIL Open Font License 1.1, bundled in `packages/mcp-server/src/dashboard/ui/fonts/`, licence texts
    in `OFL-LICENSES.txt`)
    - _Requirements: 16.3_

- [ ] 6. Checkpoint
  - The user runs these in PowerShell with Kiro closed: `npm run build; npm test -w packages/engine;
    npm test -w packages/mcp-server`. All must pass before task 7
  - _Requirements: 15_

- [ ] 7. Real-repo check
  - [ ] 7.1 The user backs up `~/.hades` and opens Kiro IDE on `E:\demo\dayjs` (a throwaway demo
    clone, never pushed). First the user creates `E:\demo\dayjs\.kiro\settings\mcp.json` with a full
    `hades` entry: `"command": "node"`, `"args": ["E:\\Hades\\packages\\mcp-server\\dist\\index.js"]`
    (the same command and args as `E:\Hades\.kiro\settings\mcp.json`, with an absolute path), and
    `env` setting `HADES_GITHUB_ENTERPRISE_WRITE_TOKEN` to a fake value built from parts in
    PowerShell (joined strings, never typed as one literal). This workspace config is the only Hades
    definition used, so the token reaches the server; `judge`, `ward` and `resurrect` never use it.
    Then the user records the "before" `git -C E:\demo\dayjs rev-parse HEAD` and
    `git -C E:\demo\dayjs status --porcelain`. In Kiro IDE with the window open, one prompt per
    call: (1) "Use the Hades judge tool on E:\demo\dayjs with target commit HEAD." (2) "Use the
    Hades ward tool on E:\demo\dayjs." (3) "Use the Hades resurrect tool on E:\demo\dayjs with limit
    2." The user records what the Live, Judgment & Omens, Underworld & Warding and Home Screens
    showed, closes the window and sends (4) "Use the hades_dashboard tool." Afterwards the user
    records the "after" HEAD and `git status`, searches the Session's file in `~/.hades/activity/`
    for the fake token (`Select-String -SimpleMatch`), and deletes
    `E:\demo\dayjs\.kiro\settings\mcp.json`. The token is never put in any file inside `E:\Hades`
    - _Requirements: 17.1, 17.2, 17.3, 17.4, 17.5_
  - [ ] 7.2 Write `.kiro/specs/dashboard/real-repo-check.md` from the user's results: versions, HEAD and
    status before and after, the token search result, and the user's observations per Screen and per
    call
    - _Requirements: 17.6_
## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1", "3.1"] },
    { "id": 1, "tasks": ["1.2", "2.1"] },
    { "id": 2, "tasks": ["1.3", "2.2", "2.3"] },
    { "id": 3, "tasks": ["2.4", "2.5", "3.2"] },
    { "id": 4, "tasks": ["3.3", "4.1", "4.2"] },
    { "id": 5, "tasks": ["3.4", "4.3", "4.4", "4.5"] },
    { "id": 6, "tasks": ["4.6", "4.7", "4.8"] },
    { "id": 7, "tasks": ["5.1", "5.2", "5.3"] },
    { "id": 8, "tasks": ["6"] },
    { "id": 9, "tasks": ["7.1"] },
    { "id": 10, "tasks": ["7.2"] }
  ]
}
```

The waves list leaf subtasks; the checkpoint has a wave of its own. In the flowchart an arrow means
"must finish before".

```mermaid
flowchart TD
  T1[1 Activity feed] --> T2[2 Server and live stream]
  T2 --> T3[3 App window and hades_dashboard]
  T2 --> T4[4 Wire the seven pages]
  T1 --> T4
  T3 --> T5[5 Docs]
  T4 --> T5
  T5 --> C6[6 Checkpoint]
  C6 --> T7[7 Real-repo check]
```

| Task | Blocked by | Notes |
| --- | --- | --- |
| 1 Activity feed | none | 1.2 needs 1.1 |
| 2 Server and live stream | 1 | 2.2 reads the ring of 1.1; 2.5 is always required |
| 3 App window and `hades_dashboard` | 2 | 3.1 is independent; 3.2 needs the Dashboard URL from 2.1 |
| 4 Wire the seven pages | 1, 2 | 4.3 to 4.5 need 4.2; 4.7 and 4.8 are always required |
| 5 Docs | 3, 4 | 5.1 to 5.3 are independent |
| 6 Checkpoint | 5 | Required; the user runs the full suites |
| 7 Real-repo check | 6 | 7.1 is done by the user in Kiro; 7.2 records the results |

## Notes

- Every task is core; there are no optional `*` subtasks.
- Always required: the safety tests in 2.5, 4.7 and 4.8, and the real-repo check in task 7.
- Each core task has exactly one required test, its main success path; no edge-case or property
  tests.
- Full suites run only at the checkpoint, and the user runs them in PowerShell with Kiro closed.
- The pages keep their markup, inline styles and copy; no redesign.
- The Host calls in 7.1 are made by the user, kept to the listed prompts.
- Commits are authored by the repo owner only; no AI co-author or "generated by" lines.
