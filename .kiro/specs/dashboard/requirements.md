# Requirements Document

## Introduction

The dashboard is a read-only live monitor for Hades in its own app window. It shows what Hades
is doing right now (which tool runs, its steps, which files and commits it looks at) and the
results Hades has already saved (verdicts, Underworld reports, Warding reports, the Archive's
Steering file, Cerberus reviews posted in this session).

It has no chat and no AI of its own. It never writes Omens, never writes in a Repo, runs no
Scanner, no test and no git command that changes anything. The Host AI (Kiro) does the
reasoning; the dashboard only watches.

The screens are already designed and built. The seven mockups in
`.kiro/specs/dashboard/design/` (`Main`, `Results`, `Underworld`, `Home`, `Archive`, `Cerberus`,
`Phantom` `.dc.html`) are the design. Their ports are the finished pages in
`packages/mcp-server/src/dashboard/ui/` (`live`, `judgment`, `underworld`, `archive`,
`cerberus`, `phantom`, `home` `.html`, plus `app.js` and `fonts/`). This spec does not redesign
them. It adds the pieces around them (an activity feed, a local server, the app window, a
`hades_dashboard` tool) and wires the pages to real data.

### Spec format

Every requirement is core and built in full. In `tasks.md`, each core task has exactly one
required test, its main success path. The only other required tests are the three safety tests
of Requirement 15. There are no optional edge-case tests and no property tests. There is one
required checkpoint, right before the real-repo check.

### Reused pieces

| Piece | Location | Used for |
| --- | --- | --- |
| `defineTool`, `ToolContext`, `ServerDeps` | `mcp-server:src/tool-kit.ts` | tool started and finished events; the new tool |
| progress sinks (`createProgressSink`, `createJudgmentProgressSink`, `createWardProgressSink`) | `mcp-server:src/progress.ts` | phase events |
| `redactDeep`, `log`, `secrets` | `mcp-server:src/redact.ts`, `src/log.ts`, `src/env.ts` | every event and every served response |
| `makeSecretRedactor`, `makeSecretFileMatcher` | `engine:src/secrets/`, `src/classify/files.ts` | Shared redaction helper; Secret files never listed |
| `defaultHadesHome`, `repoFolder`, `repoId`, `canonicalRoot` | `engine:src/home/layout.ts`, `src/cache/repo-id.ts` | Repo folders, repo ids |
| `readLatestVerdict` | `engine:src/review/report.ts` | Judgment & Omens screen (Omens with `escapedSoul` and `agentPrompt` derived) |
| `findVerdictById` | `engine:src/review/verdict-store.ts` | Omen titles for the Cerberus screen |
| `findBriefById` | `engine:src/review/brief-store.ts` | haunted scores and the Judgment's Warding section |
| `readLatestReport` | `engine:src/report/store.ts` | Underworld counts and Escaped souls |
| `findNewestWarding`, `readWardReport` | `engine:src/ward/report-store.ts`, `src/ward/report.ts` | Warding card |
| `readArchiveRecord`, `ARCHIVE_STEERING_MARKER`, `sha256Hex` | `engine:src/archive/files.ts`, `src/confirm/markers.ts` | Archive screen |
| `validateRepo` | `engine:src/repo/validate.ts` | Repo roots read from saved files |

### Engine changes outside the new folders

Kept as small as possible:

1. `readLatestReport` (and `findNewestReport` under it) gains an option that skips
   `migrateLegacyReports`, so the dashboard's read of an Underworld report never moves files in
   `~/.hades` (Requirement 14.2). The existing tools keep today's behavior.

## Glossary

- **Dashboard**: the whole feature: Activity log, Dashboard server, App window, Screens.
- **MCP server**: the Hades MCP server process (`packages/mcp-server`). The Dashboard server runs
  inside it.
- **Session**: one run of the MCP server process, from start to exit. Identified by a Session id.
- **Activity event**: one JSON object describing what Hades did (tool started or finished,
  phase progress, what it is looking at, a warning). Built from typed fields only.
- **Activity log**: the JSON Lines files `~/.hades/activity/<session>.jsonl` holding the
  Activity events of each Session.
- **Dashboard server**: the HTTP server inside the MCP server that serves the Screens, their
  data and live updates.
- **Session token**: a random value made at Dashboard server start; every request must carry it.
- **Dashboard URL**: `http://127.0.0.1:<port>/?t=<Session token>`.
- **App window**: Edge or Chrome started with `--app=<Dashboard URL>` and its own profile folder
  `~/.hades/dashboard-profile`: own taskbar entry, no tabs, no address bar.
- **Screen**: one of the seven pages: Live, Judgment & Omens, Underworld & Warding, Archive,
  Cerberus, Phantom, Home.
- **Repo folder**: a folder `~/.hades/<repo-id>/` that Hades made for a Repo.
- **Saved results**: the files Hades already keeps in Repo folders (verdicts, stored briefs,
  Underworld reports, Warding reports, the Archive record) and the Archive's Steering file in
  the Repo.
- **Content**: file content, diff text, commit message bodies, pull request, issue and review
  text, test output, scanner snippets, Omen text, tokens and keys.
- **Page script**: the shared `ui/data.js` (and any small per-page script) that loads data and
  listens to live updates.
- **Séance lost state**: the "We lost the séance." card shown when the Dashboard server cannot be
  reached.

## Requirements

### Requirement 1: Activity events

**User Story:** As a user, I want Hades to record what it is doing, so that the dashboard can
show it live without ever seeing my code.

#### Acceptance Criteria

1. WHEN a tool call starts, THE MCP server SHALL record a `tool-start` Activity event with the
   tool name, a per-call id, the Repo's repo id and folder name (when the call names a Repo), and
   only the input fields listed for that tool in the design (repo-relative paths, SHAs, Target
   kind, pull request number, page, scanner names, counts of list inputs).
2. WHEN a tool call ends, THE MCP server SHALL record a `tool-end` Activity event with the call
   id, the duration in milliseconds, the outcome (`ok`, `error` or `cancelled`) and the numeric
   counts listed for that tool in the design.
3. WHEN a Judgment, Warding or Summoning reports progress, THE MCP server SHALL record a `phase`
   Activity event per engine progress event, holding the step and its typed fields (index,
   total, repo-relative file, short SHA, Scanner name, Scanner status, Summoning label).
4. WHEN a phase or tool input names a file, commit or pull request, THE MCP server SHALL record a
   `peek` Activity event with that repo-relative path, short SHA or pull request number and the
   phase that looked at it.
5. WHEN a tool result carries warnings, THE MCP server SHALL record one `warning` Activity event
   per warning, at most 10 per call, each at most 300 characters.
6. WHEN a tool call ends with an error that is a Hades configuration or refusal error, THE
   `tool-end` event SHALL hold the error's one-line text; WHEN it ends with any other error, THE
   event SHALL hold only `Hades failed`.
7. THE Activity events SHALL never hold Content, absolute paths, Secret file paths, input fields
   not listed in the design, or the Session token.
8. THE MCP server SHALL pass every string in every Activity event through the Shared redaction
   helper before it is written to a file or sent to a Screen.
9. WHEN `cerberus_preview` or `cerberus_post` ends, THE `tool-end` event SHALL hold the pull
   request number, the review link (only when it is an `https` URL on the Repo's git host), the
   inline, body and skipped counts, and per Omen its id and placement (path, line, side, or
   "body"), never Omen text.

### Requirement 2: Activity log files

**User Story:** As a user, I want the activity record kept small and out of my repo, so that it
never fills my disk or touches my code.

#### Acceptance Criteria

1. THE MCP server SHALL append Activity events as JSON Lines to
   `~/.hades/activity/<session-id>.jsonl`, one object per line.
2. WHEN the current file reaches 5 MB, THE MCP server SHALL continue in a new file
   `<session-id>-<n>.jsonl`.
3. WHEN a new file is started, THE MCP server SHALL delete the oldest activity files so that at
   most the newest 20 remain, deleting only files in `~/.hades/activity/` whose names match the
   activity file pattern, never the current file.
4. Writing an Activity event SHALL never fail a tool call, never make it wait for disk, and never
   throw; a write failure SHALL be logged once to stderr (redacted) and later events SHALL still be
   tried.
5. WHEN more than 1,000 events are waiting to be written, THE MCP server SHALL drop the oldest
   waiting events and record one `warning` event saying how many were dropped.

### Requirement 3: Dashboard server

**User Story:** As a user, I want the dashboard served only to my own machine and only to the
app window, so that nothing else can read what Hades sees.

#### Acceptance Criteria

1. WHEN `HADES_DASHBOARD` is `auto` or `manual`, THE MCP server SHALL start the Dashboard server
   at startup, listening on `127.0.0.1` only, on a random free port, with a new random Session
   token of at least 128 bits.
2. THE Dashboard server SHALL answer `403` with an empty body to every request whose Host header
   is not exactly `127.0.0.1:<port>`, or that does not carry the Session token.
3. THE Dashboard server SHALL accept the Session token in the `t` query parameter of the first
   request and SHALL answer it by setting the token in an HttpOnly, SameSite=Strict cookie named
   for the port and redirecting to the Live Screen, so later requests (pages, `/assets/`, data,
   live updates) carry it without changing the pages' links.
4. THE Dashboard server SHALL answer only GET (and HEAD) requests; any other method SHALL get
   `405` with an empty body.
5. THE Dashboard server SHALL serve the Screens and their files from `dist/dashboard/ui/` (the
   build's copy of `packages/mcp-server/src/dashboard/ui/`), and `/assets/` from
   `dist/dashboard/assets/` (the build's copy of the repository's `assets/hiro/`,
   `assets/dashboard/`, `assets/icons/dashboard/` and `assets/icons/hades.ico`), only files inside
   those folders (no `..`, no symbolic links), only the file types listed in the design. It SHALL
   never serve files from the repository's own `assets/` folder.
6. THE Dashboard server SHALL send on every response
   `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self'; font-src 'self'; connect-src 'self'`,
   plus `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` and
   `Cache-Control: no-store`.
7. THE Dashboard server SHALL load no remote content and use no web framework and no build step.
8. WHEN the server cannot start (no free port, a socket error), THE MCP server SHALL log it once
   to stderr and keep serving tools; `hades_dashboard` SHALL then say the dashboard is unavailable
   and why.
9. THE Dashboard server SHALL never write the Session token to the Activity log, a Saved result, or
   a Screen's data.

### Requirement 4: Live updates

**User Story:** As a user, I want the screens to update by themselves, so that I see each step
as it happens.

#### Acceptance Criteria

1. THE Dashboard server SHALL stream this Session's Activity events to the Screens as
   Server-Sent Events, each with its sequence number as the event id.
2. WHEN a Screen reconnects with `Last-Event-ID`, THE Dashboard server SHALL first send the kept
   events after that id (from the last 500 events kept in memory).
3. THE Dashboard server SHALL send a keep-alive comment at least every 15 seconds.
4. WHEN a tool that saves results ends (`judge`, `submit_omens`, `ward`, `resurrect`,
   `archive_write`, `archive_remove`, `cerberus_post`), THE open Screens that show those results
   SHALL reload their data.
5. WHEN the live stream and a data request both fail, THE Screen SHALL show the Séance lost state;
   its "Try again" button SHALL reload the page.
6. WHILE a Screen's first data request is pending, THE Screen SHALL show the loading line
   "Lighting the candles…".
7. Each Screen SHALL hold its own copies of the empty, error and loading cards it needs, built from
   the existing empty-state card markup of `home.html`, hidden until needed.

### Requirement 5: App window

**User Story:** As a user, I want the dashboard to open in its own window when Hades starts
working, so that I can watch it next to Kiro.

#### Acceptance Criteria

1. THE MCP server SHALL read `HADES_DASHBOARD` with the values `auto` (the default, also when unset
   or blank), `manual` and `off`; any other value SHALL behave as `manual` and be logged once to
   stderr.
2. WHEN `HADES_DASHBOARD` is `auto` and the first tool call of the Session starts, THE MCP server
   SHALL open the App window once: Edge, else Chrome, started with `--app=<Dashboard URL>`,
   `--user-data-dir=~/.hades/dashboard-profile`, `--no-first-run` and
   `--no-default-browser-check`, detached from the MCP server.
3. WHEN no Edge or Chrome is found, THE result text of that first tool call SHALL end with one line
   holding the Dashboard URL and saying no browser was found to open it.
4. WHEN `HADES_DASHBOARD` is `manual`, THE MCP server SHALL not open the App window by itself.
5. WHEN `HADES_DASHBOARD` is `off`, THE MCP server SHALL start no Dashboard server and open no
   window; Activity events SHALL still be written.
6. Closing the App window SHALL never stop, slow or fail Hades or a running tool.
7. WHEN the MCP server exits, THE open App window SHALL show the Séance lost state.
8. Starting the browser SHALL use an argument array with no shell, and its failure SHALL never fail a
   tool call.

### Requirement 6: The `hades_dashboard` tool

**User Story:** As a user, I want to reopen the dashboard from Kiro, so that closing the window is
never final.

#### Acceptance Criteria

1. THE MCP server SHALL register a `hades_dashboard` tool with no inputs, read-only, that opens the
   App window (in `auto` and `manual`) and returns the Dashboard URL and whether a window was
   started.
2. WHEN no browser is found, THE tool SHALL return the Dashboard URL and say to open it in a
   browser.
3. WHEN `HADES_DASHBOARD` is `off` or the Dashboard server could not start, THE tool SHALL say so
   and how to turn it on, without error.

### Requirement 7: Live Screen

**User Story:** As a user, I want to see the running tool and its steps, so that I know what Hades
is doing right now.

#### Acceptance Criteria

1. WHILE a tool call runs, THE Live Screen SHALL show the awake strip (tool name, Repo name, Target
   kind and short SHA or pull request number when known, elapsed time).
2. WHILE no tool call runs, THE Live Screen SHALL show the napping strip with the Home mockup's
   napping copy.
3. THE Live Screen SHALL show the running tool's card: title and step list for that tool (the
   design's step lists), the progress ring filled to the finished steps, the current step marked,
   each finished step's duration, and per-step counts from the phase events.
4. THE Live Screen SHALL show "Peeking at right now": the newest `peek` events of the running
   call (at most 5), paths and SHAs only, with the mockup's line "No code, no secrets, ever leave
   the crypt."
5. THE Live Screen SHALL show "Earlier this session": every finished call of this Session, newest
   first, with its icon, tool name, duration, start time and counts.
6. THE Live Screen SHALL show "Whispers": this Session's warning events, with a link to the
   Screen that holds the related result when there is one.
7. THE Live banner SHALL show the Session pill (Session number and start time) and no budget pill.
8. WHILE no tool call runs and the Session has a finished call, THE running-tool card SHALL keep
   showing the last finished call with its steps, titled with the tool's title and "finished" (for
   example "Judgment finished"), and the Peeking card SHALL keep that call's peeks.

### Requirement 8: Judgment & Omens Screen

**User Story:** As a user, I want to read the latest verdict, so that I see the Omens Kiro wrote
without searching chat history.

#### Acceptance Criteria

1. THE Screen SHALL show the selected Repo's newest saved verdict: Repo name, Target kind and its
   short SHA or pull request number, the time it was judged, Omen count and the counts by severity.
2. THE Screen SHALL show one Omen card per accepted Omen, critical first, then warning, then
   nitpick: title, path and lines, severity, body, the Echo line (quote, source, confidence), the
   Escaped soul badge when `escapedSoul` is true, a cited Warding finding when present, and the
   "Prompt for AI agent" block collapsed.
3. THE severity filter and tally SHALL filter the Omen cards and count them by severity.
4. THE Screen SHALL show the walkthrough summary when the verdict has one.
5. THE Screen SHALL show "Most haunted files" from the newest Judgment's stored brief only (the
   haunted scores of the files that Judgment saw); WHEN the brief is gone, THE card SHALL be hidden.
6. WHEN the verdict's HEAD no longer matches the Repo's HEAD, THE Screen SHALL say the verdict is
   from an older HEAD.
7. WHEN the Repo has no verdict, THE Screen SHALL show the "Nobody has been judged. Yet." state.

### Requirement 9: Underworld & Warding Screen

**User Story:** As a user, I want to see which old bugs escaped and what the scanners found, so that
I know where my tests and code are weak.

#### Acceptance Criteria

1. THE Screen SHALL show the newest Underworld report's time, the number of bug fixes summoned and
   the Escaped, Buried and Lost counts.
2. THE Screen SHALL show one card per Escaped soul: commit subject, short SHA, changed files, and
   the Suggested test when the report has one.
3. WHEN the Repo has no Underworld report, THE Summoning cards SHALL show the "The Underworld is
   empty." state.
4. THE Screen SHALL show one Warding card: the newer of the newest whole-repo Warding report and the
   newest Judgment's Warding section, with its scope ("Whole repo" or "Changed files of Judgment
   <short SHA>") and time, finding counts by severity, each Scanner's status and run time, and the
   findings (title, id, Scanner, severity, path and line, or package and fixed version).
5. A Scanner that did not run SHALL show its status (`notInstalled`, `failed` and the others).
6. Finding text SHALL be shown as plain text only; Scanner snippets SHALL not be shown.
7. WHEN the Repo has neither, THE Warding card SHALL show the Warding empty state: "No wards cast
   yet." / "Ask Kiro to ward this repo."

### Requirement 10: Archive Screen

**User Story:** As a user, I want to see the Steering file Hades wrote, so that I know what Kiro
reads about my repo.

#### Acceptance Criteria

1. WHEN `.kiro/steering/hades-archive.md` exists in the Repo as a regular file (not a link), at most
   64 KB, and holds the Archive Steering marker, THE Screen SHALL show its path, size, the counts of
   its entries per section, the HEAD and time it was built from, and its text exactly as written,
   inside the code block.
2. THE Screen SHALL say whether the file still matches the hash Hades recorded when it wrote it.
3. THE Screen SHALL show the Hook file row as "not written yet".
4. WHEN the file is missing, has no marker, or is too large, THE Screen SHALL show the Archive empty
   state ("No Archive yet." / "Ask Kiro to preview and write the Archive for this repo.") and SHALL
   not show the file's text.
5. THE Screen SHALL be read-only: it offers no write, refresh or remove action, only the mockup's
   "ask Kiro" line.

### Requirement 11: Cerberus Screen

**User Story:** As a user, I want to see the reviews Cerberus posted, so that I can open them on
GitHub.

#### Acceptance Criteria

1. THE Screen SHALL show this Session's newest posted review from the Activity events: pull request
   number, time, inline, body and skipped counts, and the link to the review.
2. THE "Where each Omen landed" card SHALL list each posted Omen's title (from the saved verdict of
   that Judgment), severity, path and lines, and side or "body".
3. THE pills SHALL show the pull request number and whether the Write token variable for its host
   is set (the variable name, never its value).
4. WHEN the newest Cerberus call of this Session was refused, THE refusal card SHALL show the
   matching refusal copy:
   - pull request moved on: "The pull request moved on without us." with the mockup's next step;
   - pull request closed: "The pull request is closed." / "Cerberus only reviews open pull
     requests.";
   - preview unknown, expired or for another Judgment: "The preview faded." / "Ask Kiro to preview
     the review again.";
   - Write token missing: "No write token set." / "Set the write token variable, then ask again.";
   - any other refusal: the refusal's one-line text.
5. WHEN this Session posted nothing, THE Screen SHALL show the Cerberus empty state: "Cerberus is
   asleep." / "No review posted this session."

### Requirement 12: Phantom Screen

**User Story:** As a user, I want the Phantom screen to be honest, so that I never think Phantom
already works.

#### Acceptance Criteria

1. THE Phantom Screen SHALL hide every sample section and show only its empty state: "Phantom is
   still being summoned." / "Not built yet."
2. THE Phantom Screen SHALL make no data request other than the shared ones (Repo list, live
   stream).

### Requirement 13: Home Screen and Repo selection

**User Story:** As a user, I want a list of every repo Hades has looked at, so that I can jump to
any of them.

#### Acceptance Criteria

1. THE Home Screen SHALL list one card per Repo folder in `~/.hades` whose Repo root can be learned
   from a Saved result and still exists: Repo name, root path, "live now" when this Session used it
   (else the age of its newest Saved result), critical Omens of its newest verdict, Escaped souls (or
   Buried) of its newest Underworld report, and its Warding finding count, or "not yet".
2. THE Home banner pills SHALL show the Repo count, the age of the newest verdict and the number of
   critical Omens in the newest verdict of each Repo.
3. WHEN there are no Repos, THE Home Screen SHALL show the "No repos yet. Suspiciously clean." state.
4. THE Home Screen SHALL have no "open folder" action; Repos appear when Kiro uses Hades on them.
5. THE sidebar's "Haunted repos" list on every Screen SHALL show the same Repos (newest first, at
   most 5) with their state.
6. THE "This repo" Screens SHALL show the Repo named by the `repo` query parameter (a repo id); with
   none, the Repo of this Session's latest tool call, else the Repo with the newest Saved result; the
   Page script SHALL keep the parameter on the sidebar links.
7. THE Dashboard SHALL learn a Repo's root only from the `repo` field of its Saved results and SHALL
   use it only when its repo id equals the Repo folder's name.

### Requirement 14: Read-only

**User Story:** As a user, I want the dashboard to only watch, so that opening it can never change my
code or my results.

#### Acceptance Criteria

1. THE Dashboard SHALL write nothing in any Repo.
2. THE Dashboard SHALL write nothing in `~/.hades` except the Activity log files and the browser
   profile folder `~/.hades/dashboard-profile` (written by the browser).
3. THE Dashboard SHALL run no git command other than the read-only ones inside the engine readers it
   reuses (Repo validation, `rev-parse`, `cat-file --batch-check`), and no Scanner, test, install or
   download.
4. THE Dashboard SHALL make no request to a git host or an LLM.
5. THE Page scripts SHALL insert every value with `textContent` or attribute setters, never as HTML.
6. THE Dashboard SHALL keep its remembered settings (sidebar width, Hiro shown or hidden) only in the
   App window profile's `localStorage`.
7. THE Dashboard SHALL pass every served data response through the Shared redaction helper and SHALL
   never serve Secret file paths, test output, scanner snippets, commit message bodies or diff text.

### Requirement 15: Tests

**User Story:** As a maintainer, I want lean tests that still prove the safety rules, so that the
feature stays safe as it grows.

#### Acceptance Criteria

1. Each core task in `tasks.md` SHALL have exactly one required test, its main success path.
2. These safety tests SHALL be required:
   1. Planted secret and Content markers (file content, diff text, commit message body, Omen text, a
      fake token in the environment) never appear in the Activity log; the planted secret and the
      file content, diff text and commit body markers never appear in anything the Dashboard server
      serves.
   2. A request with a wrong or missing Session token, or a Host other than `127.0.0.1:<port>`, gets
      `403`.
   3. Serving every Screen and data endpoint leaves the Repo (HEAD, status, index bytes and mtime,
      file tree) and `~/.hades` (except the Activity log) unchanged.
3. Every test SHALL use a temporary Hades home and never open a real browser (the launcher is
   injected).

### Requirement 16: Documentation

**User Story:** As a user, I want the docs to say what the dashboard does and how to turn it off.

#### Acceptance Criteria

1. THE README SHALL describe the dashboard, `HADES_DASHBOARD` (`auto`, `manual`, `off`) and the
   `hades_dashboard` tool, what the Activity log holds and never holds, and that the redaction
   cannot guarantee secrets in unknown formats are caught.
2. `AGENTS.md` and `.kiro/steering/product.md` SHALL list the dashboard as built and add
   `hades_dashboard` to the tool list.
3. `THIRD_PARTY_LICENSES` SHALL list the bundled fonts (Bricolage Grotesque, Inter, JetBrains Mono)
   under the SIL Open Font License 1.1. The pages keep these bundled fonts.

### Requirement 17: Real-repo check

**User Story:** As the owner, I want to watch the dashboard on a real repo, so that I know it works
end to end.

#### Acceptance Criteria

1. THE user SHALL open Kiro IDE on `E:\demo\dayjs` (a throwaway demo clone, never pushed). Before
   recording the "before" HEAD and `git status`, THE user SHALL create
   `E:\demo\dayjs\.kiro\settings\mcp.json` with a full `hades` entry (the same command and args as
   `E:\Hades\.kiro\settings\mcp.json`, with absolute paths) whose `env` sets
   `HADES_GITHUB_ENTERPRISE_WRITE_TOKEN` to a fake value built from parts. This workspace config is
   the only Hades definition used, so the token reaches the server; `judge`, `ward` and `resurrect`
   never use that variable, and the Shared redaction helper removes it like the other tokens. After
   recording the "after" HEAD and `git status`, THE user SHALL delete that file. The token SHALL
   never be put in any file inside `E:\Hades`.
2. THE user SHALL open the App window, run `judge`, `ward` and `resurrect` on `E:\demo\dayjs` from
   Kiro, one prompt per call, and record that the Live Screen showed each tool, its phases and its
   files.
3. THE user SHALL record that the Judgment, Underworld & Warding and Home Screens showed the new
   results.
4. THE user SHALL close the App window and reopen it with `hades_dashboard`.
5. After the check, THE user SHALL record HEAD and `git status` again and search the Session's
   activity file for the fake token.
6. THE results SHALL be recorded in `.kiro/specs/dashboard/real-repo-check.md`.
## Out of scope

- Chat, repo chat, a standalone AI mode, writing Omens, or any write action from the dashboard.
- Showing earlier Sessions' activity (the files are kept, but the Screens show this Session).
- Phantom data (the Phantom spec fills that Screen later).
- A packaged desktop app.
- Redesigning the pages.

## Decisions

From the requirements review:

1. Fonts: keep the bundled fonts in `ui/fonts/` and list them in `THIRD_PARTY_LICENSES`.
2. State copy: the lines in Requirements 4.6, 9.7, 10.4, 11.4, 11.5 and 12.1, on the existing
   empty-state card markup.
3. State cards: copied into each page, hidden until needed (Requirement 4.7).
4. Live when idle: keep showing the last finished call, titled "… finished" (Requirement 7.8).
5. Most haunted files: from the stored brief only; hidden when the brief is gone (Requirement 8.5).
6. Warding: one card, the newer of the whole-repo report and the Judgment's Warding section
   (Requirement 9.4).
7. Warnings in the Activity log: kept, redacted, at most 300 characters (Requirement 1.5).
8. Budget pill: dropped (Requirement 7.7).
9. Session token: moved into a per-port cookie on the first request (Requirement 3.3).
10. One dashboard per Session: each MCP server has its own Dashboard server, port and window in the
    shared profile and shows only its own Session.
11. Assets: the build copies `assets/hiro/`, `assets/dashboard/`, `assets/icons/dashboard/` and
    `assets/icons/hades.ico` to `dist/dashboard/assets/`, and `/assets/` is served from there
    (Requirement 3.5). The icons are included because every page references them.
12. Real-repo check: no check script. The user opens Kiro IDE on `E:\demo\dayjs`, creates
    `E:\demo\dayjs\.kiro\settings\mcp.json` with a full `hades` entry (absolute paths) and a fake
    `HADES_GITHUB_ENTERPRISE_WRITE_TOKEN` built from parts, records HEAD and status before and after,
    searches the activity file for the fake token, then deletes that file. The token is never put
    in any file inside `E:\Hades` (Requirement 17).