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
5. THE Dashboard server SHALL serve the Screens and their files from the built copy of
   `packages/mcp-server/src/dashboard/ui/`, and the repository's `assets/` folder at `/assets/`,
   only files inside those folders (no `..`, no symbolic links), only the file types listed in the
   design.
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
7. THE Live banner SHALL show the Session pill (Session number and start time) and, when a tool
   result reported a git host request budget, the budget pill.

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
5. THE Screen SHALL show "Most haunted files" from the source chosen in the design.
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
4. THE Warding card SHALL show the newest Warding (source chosen in the design): its scope and
   time, finding counts by severity, each Scanner's status and run time, and the findings (title,
   id, Scanner, severity, path and line, or package and fixed version).
5. A Scanner that did not run SHALL show its status (`notInstalled`, `failed` and the others).
6. Finding text SHALL be shown as plain text only; Scanner snippets SHALL not be shown.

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
   state and SHALL not show the file's text.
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
   matching refusal from the design's list, else the refusal's one-line text.
5. WHEN this Session posted nothing, THE Screen SHALL show the Cerberus empty state.

### Requirement 12: Phantom Screen

**User Story:** As a user, I want the Phantom screen to be honest, so that I never think Phantom
already works.

#### Acceptance Criteria

1. THE Phantom Screen SHALL hide every sample section and show only its empty state, which says
   Phantom is not built yet.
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
   under the SIL Open Font License 1.1.

### Requirement 17: Real-repo check

**User Story:** As the owner, I want to watch the dashboard on a real repo, so that I know it works
end to end.

#### Acceptance Criteria

1. THE check SHALL open the App window, then the user runs `judge`, `ward` and `resurrect` on
   `E:\demo\dayjs` from Kiro, one prompt per call, and records that the Live Screen showed each tool,
   its phases and its files.
2. THE check SHALL record that the Judgment, Underworld & Warding and Home Screens showed the new
   results.
3. THE check SHALL close the App window and reopen it with `hades_dashboard`.
4. THE check SHALL compare `E:\demo\dayjs` (HEAD, status, index) before and after, and search the
   Activity log and every served response for a planted fake token built at run time from parts.
5. THE results SHALL be recorded in `.kiro/specs/dashboard/real-repo-check.md`.

## Out of scope

- Chat, repo chat, a standalone AI mode, writing Omens, or any write action from the dashboard.
- Showing earlier Sessions' activity (the files are kept, but the Screens show this Session).
- Phantom data (the Phantom spec fills that Screen later).
- A packaged desktop app.
- Redesigning the pages.

## Open questions

1. **Fonts.** The brief says "System fonts only", but the pages load the bundled fonts in `ui/fonts/`
   (Bricolage Grotesque, Inter, JetBrains Mono) and the brief also asks to list them in
   `THIRD_PARTY_LICENSES`. (a) keep the bundled fonts as the pages have them; (b) drop them and use
   system fonts (changes the pages' look).
2. **Missing state copy.** The mockups have copy for: no repos, no Judgment, Underworld empty, Séance
   lost, napping. They have none for: Archive empty, Cerberus empty (nothing posted this Session),
   Warding empty, Phantom not built yet, and loading. (a) you supply the lines; (b) I write lines in
   the same voice, using the existing empty-state card markup, for your review in the design.
3. **Where the state cards live.** The empty and error cards exist only in `home.html`'s "When the
   crypt is quiet" gallery. (a) copy the matching card markup unchanged into each page, hidden until
   needed; (b) Page script clones them from one shared template file.
4. **Live card when idle.** (a) hide the running-tool card and Peeking card when no tool runs; (b) keep
   them showing the last finished call (titled "… finished").
5. **Most haunted files** on the Judgment Screen. (a) from the newest Judgment's stored brief (scores
   of the changed files only, as `judge` saw them; hidden when the brief has expired); (b) from the
   last `rank_haunted` call of this Session (counts only, in its `tool-end` event); (c) both: the
   brief first, else (b).
6. **Which Warding** the Underworld Screen shows. (a) the newest of the whole-repo report and the newest
   Judgment's Warding section (the mockup shows "Changed files of Judgment d97dba6"); (b) whole-repo
   report only; (c) both, as two cards.
7. **Warnings in the Activity log.** Tool warnings are Hades's own text but some quote a path or a
   Scanner's failure reason. (a) keep them, redacted and capped at 300 characters (Requirement 1.5);
   (b) keep only warnings from a fixed list of known kinds, by code.
8. **Budget pill.** No tool result reports the git host request budget today. (a) drop the pill in this
   build; (b) add the budget (`used`, `limit`) to the `ask_history` and `judge` results as a small
   change, and show it.
9. **Session token transport.** The pages use absolute `/assets/...` links, so a token in the path would
   be lost. Requirement 3.3 moves the token from the first URL into a per-port cookie. (a) accept;
   (b) a token query parameter on every link and asset (edits every page's links).
10. **Multiple Sessions.** Kiro CLI and Kiro IDE can each run an MCP server. Each gets its own Dashboard
    server, port and window in the shared profile, and each shows only its own Session. (a) accept;
    (b) one dashboard for all Sessions (the first server owns it and reads the others' Activity logs).
