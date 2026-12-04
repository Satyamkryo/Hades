# Design: The dashboard

## Overview

The dashboard adds four pieces to the MCP server and wires the finished pages to them:

1. **Activity feed.** The tool wrapper (`defineTool`) and the three progress sinks emit typed
   Activity events. An `ActivityLog` writes them, redacted, to `~/.hades/activity/` in the
   background and keeps the Session's events in memory.
2. **Dashboard server.** A `node:http` server on `127.0.0.1`, random port, Session token. It
   serves the pages, the `assets/` folder, a few JSON data endpoints and a Server-Sent Events
   stream.
3. **App window.** On the first tool call (`HADES_DASHBOARD=auto`) the MCP server starts Edge or
   Chrome in app mode with its own profile. `hades_dashboard` opens it again.
4. **Page wiring.** One shared `ui/data.js` loads data, fills `data-h` hooks with `textContent`,
   clones `<template>` cards, shows or hides the state cards and listens to the stream.

The design principle is the same as every Hades feature: the Host AI is the brain. The dashboard
reads what Hades already saved and what it is doing; it decides nothing and writes nothing but its
own Activity log.

The choices made in review are listed under "Decisions" in `requirements.md`.

## Architecture

### File and package layout

Everything new lives in `packages/mcp-server`. The engine gets one small option (below).

```
packages/mcp-server/src/
  index.ts                    wires ActivityLog + Dashboard from env; closes them on shutdown
  tool-kit.ts                 ServerDeps.activity, ServerDeps.dashboard; ToolContext.activity
  progress.ts                 the three sinks also call ctx.activity.phase()/peek()
  server.ts                   registers hades_dashboard
  tools/hades-dashboard.ts    the new tool
  dashboard/
    activity/
      events.ts               Activity event types and zod schema
      log.ts                  ActivityLog: memory ring, write queue, rotation, pruning
      tap.ts                  per-call recorder: input allowlist, counts, peeks, warnings
      allowlist.ts            per-tool input fields and result counts (tables below)
    server/
      http.ts                 DashboardServer: listen, guard, routes, headers
      guard.ts                Host + token + method checks
      static.ts               dist ui/ and dist assets/ files, type allowlist, containment
      sse.ts                  SSE hub: clients, Last-Event-ID replay, keep-alive
    data/
      repos.ts                Repo folders -> roots (read-only), 5 s cache
      live.ts                 Session snapshot from the in-memory call states
      judgment.ts             readLatestVerdict + brief haunted scores
      underworld.ts           readLatestReport (no migration) + Warding
      archive.ts              Steering file + Archive record
      cerberus.ts             Session's Cerberus events + verdict titles
    window/
      mode.ts                 HADES_DASHBOARD parsing
      browser.ts              find Edge / Chrome per platform
      open.ts                 start the App window (injected launcher)
    ui/                       the finished pages (unchanged look) + data.js
  scripts/copy-dashboard.mjs  build step: copies src/dashboard/ui to dist/dashboard/ui, and the
                              repository's assets/hiro, assets/dashboard, assets/icons/dashboard and
                              assets/icons/hades.ico to dist/dashboard/assets (same layout)
```

Engine change: `readLatestReport(repo, { hadesHome, migrate?: boolean })` and
`findNewestReport(..., { migrate })`; `migrate` defaults to `true` (today's behavior). The
dashboard passes `false`.

### Data flow

```
tool call ──defineTool──► CallRecorder ──► ActivityLog ──► memory ring (500) ──► SSE hub ──► pages
              │                 ▲                │
              │ progress sinks ─┘                └─► write queue ──► ~/.hades/activity/<s>.jsonl
              ▼
        first call? ──► Dashboard.onFirstCall() ──► open App window (auto)

pages ──GET /api/...──► data readers ──► engine readers (read-only) ──► Saved results
```

The MCP server's tool behavior never waits on the Activity log, the Dashboard server or the
browser. `ActivityLog.emit()` is synchronous, pushes to memory and the write queue, and returns.

### Startup and shutdown

`index.ts`:

1. `mode = readDashboardMode(env)` (`auto`, `manual`, `off`; other values: `manual` plus one
   stderr line).
2. `activity = new ActivityLog({ hadesHome, env })` always (Requirement 5.5).
3. If `mode !== "off"`: `dashboard = await startDashboard({ activity, hadesHome, env, mode })`;
   a start failure is logged once and `dashboard` holds the reason.
4. `createHadesServer({ env, activity, dashboard })`.
5. On shutdown: `dashboard.close()` (ends SSE responses, closes the listener, 1 s limit) and
   `activity.flush()` (500 ms limit), before `process.exit`.

`createHadesServer` without `activity` uses a no-op sink, and without `dashboard` opens nothing,
so every existing test is unchanged and no test can open a browser or write to the real
`~/.hades`.

## Components and Interfaces

### Activity recording

```ts
interface ActivitySink { emit(event: ActivityInput): void }          // never throws

interface CallActivity {                                             // on ToolContext
  phase(step: PhaseFields): void
  peek(target: PeekFields): void
}
```

`defineTool` wraps every handler:

1. `rec = recorder.start(def.name, args)`: emits `tool-start` with the allowlisted inputs.
2. `ctx.activity = rec` so the progress sinks can call `rec.phase()` and `rec.peek()`.
3. After `run`: `rec.end("ok", data)` reads the listed counts and up to 10 warnings from `data`;
   on error `rec.end("error" | "cancelled", undefined, error)`.
4. The first call of the Session also calls `deps.dashboard?.onFirstCall()`; when it returns a
   note (no browser found), the note is appended as the last line of the summary text.

Every recorder method is wrapped in `try/catch`; a recorder failure is logged once and never
reaches the tool.

#### Input allowlist (Requirement 1.1)

Only these fields are recorded. `repo` becomes `{ id, name }` (repo id from `canonicalRoot`, folder
name), never the path. A path passes only when it is repo-relative, has no `..` and is not a
Secret file. A SHA passes only when it is 7 to 40 hex characters; it is shortened to 7.

| Tool | Recorded inputs |
| --- | --- |
| `summon` | repo, limit |
| `resurrect` | repo, limit, number of `shas`, suggestTests |
| `resurrection_report`, `rank_haunted`, `judgment_report` | repo |
| `ask_history` | repo, file, lines |
| `hades_guide` | name, only when it is a known guide name |
| `judge` | repo, target kind, target SHA-like fields (`rev`, `from`, `to`), pull request number, number of `files`, page, judgmentId |
| `submit_omens` | judgmentId, number of Omens, whether a summary was sent |
| `ward` | repo, judgmentId, scanners, page, wardId |
| `ward_report` | repo, wardId, page |
| `archive_preview`, `archive_write`, `archive_remove` | repo, confirm |
| `cerberus_preview`, `cerberus_post` | judgmentId, confirm |
| `hades_dashboard` | none |

Branch names, symbols, URLs, Omen fields and every other input are never recorded.

#### Result counts (Requirement 1.2)

Only numbers (and the Cerberus fields of Requirement 1.9) are read from the structured result.

| Tool | Counts |
| --- | --- |
| `judge` | files, page, pageCount, empty (0/1) |
| `submit_omens` | accepted, rejected, critical, warning, nitpick |
| `ward`, `ward_report` | findings, scanners that ran, page, pageCount |
| `resurrect`, `resurrection_report` | escaped, buried, lost, summoned |
| `summon` | candidates |
| `rank_haunted` | files, commitsScanned |
| `ask_history` | commits, echoes |
| `archive_preview`, `archive_write`, `archive_remove` | files |
| `cerberus_preview` | pr, comments, bodyOmens, skipped; `placements` |
| `cerberus_post` | pr, inline, inBody; `reviewUrl`, `status` |

`placements` is a list of `{ omenId, path, line, startLine?, side }` or `{ omenId, body: true }`.
`reviewUrl` is kept only when it is `https:` on `github.com` or the configured Enterprise host.

#### Phase and peek events (Requirements 1.3, 1.4)

| Engine event | `phase` fields | `peek` |
| --- | --- | --- |
| Judgment `target` | step `read-diff` | target SHA or `PR #n` |
| Judgment `diff` | step `sort`, files | |
| Judgment `context` | step `context` | |
| Judgment `history` | step `history`, index, total, file | file, tag `history` |
| Judgment `pages`, `done` | step `brief`, pageCount | |
| Warding `snapshot` | step `snapshot`, files | |
| Warding `scanner-start`, `scanner-done` | step `scanner`, scanner, status, findings | scanner, tag `scanning` |
| Warding `download` | step `scanner`, scanner, bytes, total | |
| Warding `store` | step `store` | |
| Summoning `scan`, `baseline`, `choose` | step of the same name, commitsScanned, candidates, confirmation | |
| Summoning `summon` | step `summon`, index, total, short SHA, label | short SHA, tag `summoning` or the label |
| Summoning `done` | step `done` | |
| `ask_history` input | | file, `lines a–b` |

Download events never carry a URL or a path (as today).

#### Warnings and errors (Requirements 1.5, 1.6)

Warnings come from the result's `warnings` array: first 10, each cut to 300 characters, redacted. A `HadesConfigError` or `BusyError` message (Hades's own one-line text) is kept,
redacted, cut to 300 characters; any other error is recorded as `Hades failed`.

### ActivityLog (Requirement 2)

- Session id: `s-<UTC yyyyMMdd'T'HHmmss>-<8 hex>`. Session number: 1 + the number of activity
  files of earlier Sessions still kept.
- `emit()`: assigns `seq`, `at`, `session`, applies `redactDeep(event, makeSecretRedactor(env))`,
  validates with the zod schema (an invalid event is dropped and logged once), pushes to the ring
  (last 500 events) and to the call states, notifies SSE listeners, and queues the line.
- Write queue: one chained `appendFile` at a time. Over 1,000 waiting lines: drop the oldest,
  then queue one `warning` event with the dropped count.
- Rotation: track bytes written; before a line would pass 5 MB, start `<session>-<n>.jsonl`.
- Pruning, on startup and on rotation: list `~/.hades/activity/`, keep names matching
  `^s-\d{8}T\d{6}-[0-9a-f]{8}(-\d+)?\.jsonl$`, sort by mtime, delete all but the newest 20, never
  the current file.
- Errors: the first failure is logged to stderr (redacted); later failures stay quiet; writing goes
  on.

### Dashboard server (Requirements 3, 4)

`startDashboard()` makes a 32-byte random token (base64url), listens on `127.0.0.1` port `0` and
reads back the port.

Guard, in order, for every request:

1. Host header must be exactly `127.0.0.1:<port>`, else `403`.
2. Method must be GET or HEAD, else `405`.
3. `GET /?t=<token>` with the right token: `Set-Cookie: hades_<port>=<token>; HttpOnly;
   SameSite=Strict; Path=/` and `302` to `/live.html`. The cookie name carries the port because cookies are shared across
   ports, so two Sessions in the same profile never overwrite each other's token.
4. Any other request must carry cookie `hades_<port>` equal to the token (constant-time compare),
   else `403`.

Every response gets the CSP of Requirement 3.6, `X-Content-Type-Options: nosniff`,
`Referrer-Policy: no-referrer`, `Cache-Control: no-store`, `X-Frame-Options: DENY`.

Routes:

| Route | Answer |
| --- | --- |
| `/<page>.html`, `/app.js`, `/data.js`, `/fonts/<file>` | file from `dist/dashboard/ui/` |
| `/assets/<path>` | file from `dist/dashboard/assets/` |
| `/api/session` | Session id, number, start time, mode, whether a tool runs |
| `/api/live` | Session snapshot (below) |
| `/api/repos` | Home list (Requirement 13) |
| `/api/repos/<id>/judgment` | Judgment & Omens data |
| `/api/repos/<id>/underworld` | Underworld & Warding data |
| `/api/repos/<id>/archive` | Archive data |
| `/api/cerberus` | Cerberus data from this Session |
| `/events` | SSE stream |
| anything else | `404` |

Static files: the path is decoded once, must match `^[A-Za-z0-9._/@-]+$`, contain no `..`
segment, resolve (realpath) inside its root and be a regular file. Types served: `.html`, `.js`,
`.css`, `.woff2`, `.png`, `.jpg`, `.svg`, `.ico`. Both roots are build copies inside the package, so
`npm run build` is enough and nothing outside `dist/dashboard/` is ever served: `dist/dashboard/ui`
for the pages and `dist/dashboard/assets` for `/assets/`. The copy step takes only
`assets/hiro/`, `assets/dashboard/`, `assets/icons/dashboard/` and `assets/icons/hades.ico`, the
files the pages reference.

Every `/api/*` body is built by a reader, passed through `redactDeep`, then `JSON.stringify`. A
reader error answers `500` with `{ error: "<one line>" }` (redacted); the page shows its error
state.

SSE: `Content-Type: text/event-stream`. Each event is `id: <seq>`, `event: activity`,
`data: <json>`. On connect with `Last-Event-ID`, the kept events after it are replayed first. A
`: keep-alive` comment goes out every 15 s. At most 8 clients; the oldest is dropped when a ninth
connects.

### Session snapshot (`/api/live`)

The ActivityLog keeps one call state per call (at most 200; the oldest finished ones drop):

```ts
interface CallState {
  callId: string; tool: string; repo?: { id: string; name: string };
  inputs: Record<string, string | number | boolean>;
  startedAt: string; endedAt?: string; durationMs?: number;
  outcome?: "ok" | "error" | "cancelled"; error?: string;
  steps: { step: string; state: "done" | "current"; startedAt: string; durationMs?: number;
           fields: Record<string, string | number> }[];
  peeks: { what: string; kind: "file" | "commit" | "pr" | "scanner"; tag?: string; at: string }[];
  counts: Record<string, number>;
  cerberus?: CerberusFields;
}
```

`/api/live` returns `{ session, running: CallState | null, calls: CallState[] (finished, newest
first), whispers: { text, tool, at, link? }[] }`. Pages build every line of copy from these typed
fields.

When `running` is null and `calls` is not empty, the Live Screen shows the napping strip and keeps
the running-tool card and the Peeking card on `calls[0]`, titled with the tool's title and
"finished" (`Judgment finished`, `Warding finished`, `Summoning finished`, `<tool> finished` for
the others), with every step done. No budget pill is shown.

### Step lists (Requirement 7.3)

Labels are the page copy; `data.js` holds them. Counts fill in from the phase fields.

| Tool | Steps |
| --- | --- |
| `judge` (new) | Read the diff · Sorted N files · Read haunted scores and Escaped souls · Digging up history · i of n · file · Hand the brief to Kiro |
| `judge` (later page) | Read page N of the brief |
| `ward` | Copy the files to scan (N files) · one step per Scanner (`<scanner> running`, then its status and findings; download bytes while downloading) · Store the findings |
| `resurrect` | Scan history (N commits, M candidates) · Run the tests as they are · Choose the fixes (by the host, rules or the LLM) · Summoning i/n: SHA, label · Done |
| every other tool | Working · Done |

The mockup's "Gather context around changed lines" is replaced by the engine's real third step;
the mockup order otherwise stays.

### Data readers

All readers take `(hadesHome, repo root)` from `repos.ts` and return plain JSON.

**`repos.ts`.** Lists `hadesHome` entries named `^[0-9a-f]{16}$` that are folders. For each, reads
the newest file (by mtime, at most 1 MB) in `verdicts/`, `reports/`, `wardings/` and takes its
`repo` field; keeps the first root that exists and whose `repoId(root)` equals the folder name.
Also records the newest mtime over those folders ("last seen"). Cached 5 s. `hadesHome` entries
`activity`, `external-tools`, `dashboard-profile` and `reports` are skipped by the name pattern.

**`judgment.ts`.** `readLatestVerdict(root, { hadesHome })`. Omen shape sent: id, severity, title,
path, line range, body, echo (quote, source label, confidence), `escapedSoul`, cited finding id and
Scanner (from `evidence` of kind `finding`), `agentPrompt`. Plus `judgedAt`, target kind, short
SHA or pull request number, counts, summary, `headMatches`, warnings. Most haunted files:
`findBriefById(verdict.judgmentId)` file entries with `haunted` scores, sorted by score, top 10;
the card is hidden when the brief is gone. No other source is used.

**`underworld.ts`.** `readLatestReport(root, { hadesHome, migrate: false })`: time, summoned count,
Escaped / Buried / Lost totals, Escaped entries (commit subject = first line of the message,
short SHA, changed files, Suggested test text when present). Test output excerpts are not sent.
Warding, one card: the newer (by stored time) of `findNewestWarding(hadesHome, root)` and the newest verdict's brief
Warding section; sent fields: scope (whole repo or "Changed files of Judgment <sha>"), time,
counts by severity, per Scanner `{ scanner, status, durationMs? }`, findings
`{ id, scanner, severity, title, path?, line?, package?, version?, fixedIn? }`. Snippets are never
sent. An expired Judgment brief is intentionally not shown: its Warding section is skipped.

**`archive.ts`.** `lstat(<root>/.kiro/steering/hades-archive.md)`: must be a regular file, at most
64 KB; read it as UTF-8; it must contain `ARCHIVE_STEERING_MARKER`. Sent: path, size, text, entry
counts per `## ` section (lines starting `- `), the `Built <time> from HEAD <sha>.` values, and
`matchesRecord` = `sha256Hex(bytes)` equals the hash in `readArchiveRecord(hadesHome, root)`.
Otherwise `{ found: false, reason }`. The Hook row is fixed copy.

**`cerberus.ts`.** From the call states: the newest `cerberus_post` with `status: "posted"`, its
pull request number, time, inline and body counts, review link; placements from the newest
`cerberus_preview` call with the same `judgmentId`; Omen titles and severities from
`findVerdictById(hadesHome, judgmentId)`. Write token pill: whether the variable for the verdict's
host is non-empty (`HADES_GITHUB_WRITE_TOKEN` for `github.com`, else
`HADES_GITHUB_ENTERPRISE_WRITE_TOKEN`), name only. Refusal: when the newest `cerberus_*` call
ended in `error`, its text is matched against:

| Code | Matches | Card copy |
| --- | --- | --- |
| `stale` | "has new commits since the Judgment" | mockup copy ("The pull request moved on without us." …) |
| `closed` | "is not open" | "The pull request is closed." / "Cerberus only reviews open pull requests." |
| `preview` | "preview is unknown or expired", "belongs to another Judgment" | "The preview faded." / "Ask Kiro to preview the review again." |
| `token` | the Write token missing message | "No write token set." / "Set the write token variable, then ask again." |
| `other` | anything else | the error's one line |

### App window (Requirements 5, 6)

`browser.ts` candidates, first existing file wins:

| Platform | Candidates |
| --- | --- |
| Windows | `%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe`, `%ProgramFiles%\Microsoft\Edge\Application\msedge.exe`, `%ProgramFiles%\Google\Chrome\Application\chrome.exe`, `%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe`, `%LocalAppData%\Google\Chrome\Application\chrome.exe` |
| macOS | `/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge`, `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome` |
| Linux | `microsoft-edge`, `microsoft-edge-stable`, `google-chrome`, `google-chrome-stable`, `chromium`, `chromium-browser` on `PATH` |

`open.ts`: `spawn(browser, ["--app=<url>", "--user-data-dir=<home>/dashboard-profile",
"--no-first-run", "--no-default-browser-check"], { detached: true, stdio: "ignore", shell: false })`,
an `error` listener that only logs, then `unref()`. The launcher is injected (`ServerDeps.dashboard`
carries it), so tests record the call and never start a browser.

`onFirstCall()` runs once per Session in `auto`: it opens the window, or returns the note
"Hades dashboard: <url> (no Edge or Chrome found to open it)". `hades_dashboard` calls the same
opener each time (also in `manual`). A second window in the same profile is allowed.

The token travels in the launch argument and in the `hades_dashboard` result. It is never written
to the Activity log or a Saved result. The stderr log names the port, never the token.

Séance lost (Requirement 5.7): the server ends SSE responses on shutdown; the page's `EventSource`
errors, one `GET /api/session` fails, and `data.js` shows the Séance lost card.

### Page wiring (`ui/data.js`)

Markup rules, applied to each page without changing its look:

- **Hooks.** An element whose text is data gets `data-h="<name>"`; its sample text is replaced by
  an empty string or `…` in the markup so no sample value ever flashes.
- **Templates.** A repeated sample card becomes `<template data-t="<name>">` holding one copy of the
  card; the other sample copies are removed.
- **States.** Each empty, error and loading card is a hidden element `data-state="<name>"` using the
  existing card markup from `home.html`'s gallery, copied into each page that needs it. Sections that hold data get
  `data-section="<name>"` so the script can hide them.
- **Script.** Each page gets `<script src="data.js" defer></script>` after `app.js` and
  `<body data-page="<name>">`.

`data.js` (plain ES5-style IIFE like `app.js`, no modules, no `eval`, no `innerHTML`):

- `get(path)`: `fetch` with `credentials: "same-origin"`, JSON, throws on non-2xx.
- `fill(root, values)`: sets `textContent` of each `[data-h]`; attributes (`href`, `src`, `title`,
  `aria-*`) only through `setAttribute` with values from a fixed list (asset paths built from icon
  names, `https:` review links).
- `list(container, name, items, fillFn)`: clones the template per item; shows 5, then a
  "Show N more" control (the existing Show-more element where the page has one).
- Long text (Omen body, summary): 3 lines with `-webkit-line-clamp`, then "Read more".
- Code blocks: fixed height with `overflow:auto` (already in the pages where present).
- `live(onEvent)`: `EventSource("/events")`; Live updates its cards per event; other pages reload
  their data when a result-saving tool ends (Requirement 4.4).
- Repo selection: reads `?repo=`, falls back as Requirement 13.6, and adds `?repo=<id>` to the
  "This repo" sidebar links.
- Times: shown in the browser's local time; ages as "2h ago", "Mon".
- Phantom: shows the Phantom empty card ("Phantom is still being summoned." / "Not built yet."), hides
  the sample sections, loads only `/api/repos` for the sidebar.
- Loading: while a page's first data request is pending it shows "Lighting the candles…".
- State copy: Archive empty "No Archive yet." / "Ask Kiro to preview and write the Archive for this
  repo."; Cerberus empty "Cerberus is asleep." / "No review posted this session."; Warding empty
  "No wards cast yet." / "Ask Kiro to ward this repo."; the other states use the mockups' lines.

The look-and-behavior list of the brief (colors, cards, banners and art, fireflies, icons, sidebar
resize, Hiro, scrollbars) is already in the pages and `app.js`; the wiring keeps it as it is.

## Data Models

### Activity event (one JSON line)

```ts
type ActivityEvent = {
  v: 1;
  seq: number;                 // 1, 2, … per Session
  at: string;                  // ISO time
  session: string;             // Session id
} & (
  | { kind: "session-start"; number: number; mode: "auto" | "manual" | "off" }
  | { kind: "tool-start"; callId: string; tool: string; repo?: RepoRef;
      inputs: Record<string, string | number | boolean> }
  | { kind: "phase"; callId: string; step: string; fields: Record<string, string | number> }
  | { kind: "peek"; callId: string; what: string; peekKind: "file" | "commit" | "pr" | "scanner";
      tag?: string }
  | { kind: "tool-end"; callId: string; outcome: "ok" | "error" | "cancelled"; durationMs: number;
      counts: Record<string, number>; error?: string; cerberus?: CerberusFields }
  | { kind: "warning"; callId?: string; text: string }
);
type RepoRef = { id: string; name: string };          // id: 16 hex; name: folder name
type CerberusFields = {
  judgmentId: string; pr: number; status?: string; reviewUrl?: string;
  placements?: ({ omenId: string; path: string; line: number; startLine?: number; side: string }
              | { omenId: string; body: true })[];
};
```

The zod schema is strict: unknown keys are rejected, strings are capped (300 for `text` and
`error`, 512 for paths, 64 for names), `inputs` and `fields` values are only strings, numbers and
booleans.

### Data endpoint shapes

```ts
// /api/repos
{ repos: { id: string; name: string; root: string; live: boolean; lastSeen: string | null;
           criticalOmens: number | null; escaped: number | null; buried: number | null;
           findings: number | null }[];
  totals: { repos: number; lastJudgedAt: string | null; criticalOmens: number } }

// /api/repos/<id>/judgment
{ found: false } | { found: true; repo: RepoRef; judgedAt: string; target: { kind: string;
  sha?: string; pr?: number }; headMatches: boolean; counts: { critical: number; warning: number;
  nitpick: number }; summary?: string; omens: DashOmen[]; haunted: { path: string; score: number;
  fixes: number; reverts: number }[]; warnings: string[] }

// /api/repos/<id>/underworld
{ summoning: { found: false } | { found: true; at: string; summoned: number; escaped: number;
  buried: number; lost: number; souls: { sha: string; subject: string; files: string[];
  suggestedTest?: string }[] };
  warding: { found: false } | { found: true; scope: "repo" | "judgment"; judgmentSha?: string;
  at: string; counts: Record<string, number>; scanners: { scanner: string; status: string;
  durationMs?: number }[]; findings: DashFinding[] } }

// /api/repos/<id>/archive
{ found: false; reason: "missing" | "no-marker" | "too-large" | "not-a-file" }
| { found: true; path: string; bytes: number; text: string; builtAt?: string; head?: string;
    entries: Record<string, number>; matchesRecord: boolean }

// /api/cerberus
{ posted: null | { pr: number; at: string; inline: number; inBody: number; skipped: number;
  reviewUrl?: string; landed: { title: string; severity: string; path?: string; lines?: string;
  side: string }[]; tokenVariable: string; tokenSet: boolean };
  refusal: null | { code: string; text: string; pr?: number } }
```

## Correctness Properties

These are checked by the three required safety tests and the task tests; no property-based tests
are added.

### Property 1: No Content in the Activity log

For every tool call, every Activity event written to a file or sent on the stream holds only the
allowlisted inputs, the listed counts, phase fields, peeks and capped warning or error lines, all
redacted; no file content, diff text, commit message body, Omen text, Session token or known
secret value appears in it.

**Validates: Requirements 1.1, 1.2, 1.3, 1.4, 1.7, 1.8, 3.9, 15.2**

### Property 2: Only the App window can read

Every request whose Host header is not exactly `127.0.0.1:<port>`, or that carries no valid
Session token, gets `403` and no data; every non-GET request gets `405`.

**Validates: Requirements 3.1, 3.2, 3.3, 3.4, 15.2**

### Property 3: Read-only

Serving any Screen, data endpoint or stream changes no file in any Repo and no file in the Hades
home outside `activity/` and `dashboard-profile/`, and runs no git command except Repo validation,
`rev-parse` and `cat-file --batch-check`.

**Validates: Requirements 14.1, 14.2, 14.3, 14.4, 15.2**

### Property 4: Tools never depend on the dashboard

A tool call returns the same result (apart from the one first-call note line) whether the Activity
log can be written or not, whether the Dashboard server runs or not, and whether the browser starts
or not.

**Validates: Requirements 2.4, 3.8, 5.6, 5.8**

### Property 5: Served text stays text

No served response holds a Secret file path, test output, Scanner snippet, commit message body or
diff text, and the Page scripts insert every value with `textContent` or a checked attribute.

**Validates: Requirements 9.6, 14.5, 14.7**

## Error Handling

| Failure | Behavior |
| --- | --- |
| Activity file cannot be written | first failure logged to stderr; events stay in memory; tool unaffected |
| Event fails the schema | dropped, logged once |
| Write queue over 1,000 | oldest dropped, one `warning` event with the count |
| Port or socket error at start | logged once; tools keep working; `hades_dashboard` says why |
| No browser found | first-call note line with the URL; `hades_dashboard` returns the URL |
| Browser fails to start | logged; tool unaffected |
| Reader throws (bad JSON, missing Repo, git read fails) | `500` with one redacted line; the page shows its error state |
| Repo root missing or id mismatch | Repo left out of the Home list |
| Archive file missing, a link, too large, no marker | `found: false` with the reason; empty state |
| SSE client gone | removed from the hub |
| MCP server exits | SSE ends; pages show the Séance lost state |

## Testing Strategy

All tests use a temporary Hades home, the existing in-process MCP client (`test/helpers/client.ts`
`connect(deps)`), and an injected launcher; no test starts a real browser. Planted secrets and
key-shaped values are built at run time from parts. The engine is aliased to its source as the other
server tests do.

| Test file | Task | What it proves |
| --- | --- | --- |
| `test/dashboard/activity.test.ts` | 1 | core: a `judge` call on a temp repo writes `tool-start`, `phase` (history with a repo-relative file), `peek` and `tool-end` events to `<home>/activity/<session>.jsonl`, in order |
| `test/dashboard/server.test.ts` | 2 | core: with the token cookie, `/api/live` returns the running call and `/events` delivers a newly emitted event |
| `test/dashboard/guard.test.ts` | 2 | safety: missing token, wrong token, wrong Host (`localhost:<port>`, another port) all get `403` |
| `test/dashboard/window.test.ts` | 3 | core: in `auto` the first tool call starts the launcher once with `--app=<url>` and `--user-data-dir=<home>/dashboard-profile`; `hades_dashboard` starts it again |
| `test/dashboard/screens.test.ts` | 4 | core: for a temp repo with a saved verdict, Underworld report, Warding report and Archive file, the four repo endpoints and `/api/repos` return the expected values, and every page loads `data.js` and has its templates and state cards |
| `test/dashboard/no-leak.test.ts` | 4 | safety: planted secret and Content markers (file content, diff text, commit body, Omen text, fake token in env) are absent from the Activity log; the secret and the file, diff and commit body markers are absent from every served page, endpoint and stream |
| `test/dashboard/read-only.test.ts` | 4 | safety: serving every Screen, endpoint and the stream leaves the Repo (HEAD, status, index bytes and mtime, file tree) and the Hades home outside `activity/` (including a legacy report in `<home>/reports/`) unchanged |

The real-repo check (task 7) is done by the user in Kiro: the App window, the Host calls, the browser
view, HEAD and `git status` before and after, and a search of the activity file for a planted fake
token.
