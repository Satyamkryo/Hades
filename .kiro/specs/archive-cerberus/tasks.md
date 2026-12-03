# Implementation Plan: The Archive and Cerberus

## Overview

This plan builds the two confirmed-write features. It starts with a Kiro Host spike for hooks
and steering (plus the `INSTRUCTIONS` fix), then the shared preview, confirm, Marker and text
safety pieces, then the Archive (inputs, file texts, write and remove, MCP tools), then Cerberus
(the verdict change, the new package, GitHub reads, placement, rendering, duplicates, preview
and post, MCP tools), then the guides, the check scripts, the docs, one checkpoint, and the
real-repo checks.

## Tasks

Each task ends with `npm run build` at the root passing, plus only the test files it adds or
changes (`npx vitest run <files>` in the package). Full suites run only at the checkpoint, and
the user runs them. Every core task builds its feature in full, exactly as the spec says, and has
exactly ONE required test, its main success path. There are no optional edge-case test
subtasks. The only other required tests are the safety tests of Requirement 23.2 (tasks 5.3 and
11.3). Existing tests that a change would break are updated in the task that breaks them.

Paths are relative to `packages/engine/` unless they start at the repo root or `packages/`.
Every test uses a temporary Hades home, never the real `~/.hades`. Key-shaped test values and
planted secrets are built at run time from parts, never stored as one literal. No test sends a
request to a real git host: Cerberus and Cerberus-tool tests inject a fake `fetch` with recorded,
realistic GitHub responses, and a test setup check fails any request to another host
(Requirement 23.2.6). The only required checkpoint is task 16.

- [ ] 1. Spike: Kiro hooks and steering; the `INSTRUCTIONS` fix
  - [x] 1.1 Write `scripts/archive-spike.ts` (root `npm run archive-spike`): it makes a throwaway
    git repo `hades-archive-spike-*` in the OS temp directory with two source files, a steering
    file `.kiro/steering/hades-archive.md` (`inclusion: fileMatch`, a `fileMatchPattern` array
    naming one of them) and a hook file `.kiro/hooks/hades-archive.json` with three hooks, each
    with `"description": "hades-archive:v1 hook"`: (a) Pre Tool Use, matcher `write`, a `node -e`
    command that prints the event JSON's tool name and path and a sample warning; (b) File Save,
    matcher on one file's path, an `echo` command with a sample warning holding every character
    of the Requirement 10.5 safe set; (c) the same as (b) with a `node -e` command. It prints the
    repo path, the exact sample text, and the three prompts below. It writes nothing outside that
    folder
    - _Requirements: 1.1_
  - [ ] 1.2 The user opens the spike repo in Kiro IDE and sends the three prompts, one per call:
    (1) "Edit `<file A>`: add one comment line at the top." (agent edit of a file the hooks name);
    (2) the user edits and saves `<file A>` in the editor (Ctrl+S), no prompt;
    (3) "Edit `<file B>`: add one comment line at the top." (a file no hook names). For each, the
    user records which hooks fired, what the hook card and chat showed, whether the agent passed
    the warning on, and whether the printed sample text equals the script's text character for
    character. Then the user adds an unknown top-level field to the hook file and reports whether
    Kiro still loads it. Done by the user
    - _Requirements: 1.1_
  - [x] 1.3 Check the Kiro CLI: the installed version (`kiro-cli --version`, run by the user) and,
    from the Kiro CLI docs, whether that version loads `.kiro/steering/` and `.kiro/hooks/*.json`
    - _Requirements: 1.2_
  - [x] 1.4 Write `.kiro/specs/archive-cerberus/spike.md`: Kiro IDE and CLI versions, each check
    of Requirement 1.1 and its result, and the chosen trigger, matcher form (path form and
    separators) and command form for Requirement 10, by the rule of Requirement 10.1. Update the
    surface table of Requirement 10.7 in `requirements.md` and the hook example in `design.md`
    if the results differ. Delete the spike repo. IF no trigger warns before or
    right after an edit of a named file, OR the chosen command does not print the sample text
    unchanged, THEN record it and STOP work on task 4.2 until the user decides; other tasks
    continue
    - _Requirements: 1.3, 1.4, 10.5_
  - [x] 1.5 Fix `packages/mcp-server/src/instructions.ts`: the line before the "Labels:" sentence
    ends with `;`, so that sentence is dropped; change it to ` +`. Test (in the existing
    instructions test file in `packages/mcp-server/test/`): `INSTRUCTIONS` contains the Labels
    sentence and is under 1,500 characters
    - _Requirements: 21.4_

- [ ] 2. Shared preview, confirm, Marker and text safety pieces (`src/confirm/`)
  - [x] 2.1 `src/confirm/preview-id.ts` (canonical JSON with sorted keys, SHA-256, `p-` + 32 hex,
    pattern check) and `src/confirm/preview-store.ts` (`<Repo folder>/previews/<previewId>.json`,
    atomic write, 1-hour expiry, cap 20 removing only pattern-named files, pattern check before
    any path, refusal to write inside the Repo, a `checkPreview(stored, rebuilt)` that compares the
    rebuilt hash and returns a one-sentence reason on mismatch). Export from `src/index.ts`. Test
    `test/confirm-preview.test.ts`: save a Preview, load it by `previewId`, rebuild the same content
    with the stored build time, and the hashes match
    - _Requirements: 3.3, 3.4, 3.5_
  - [x] 2.2 `src/confirm/markers.ts` (build and parse the four Marker forms of the Design notes;
    only exact forms with valid ids parse) and `src/confirm/markdown.ts` (escaping of
    Requirement 5.3: Markdown control characters, `<` and `>`, `@` plus zero-width joiner,
    issue references, fences longer than any backtick run; the shared quoted-data label). Export
    from `src/index.ts`. Test `test/confirm-markdown.test.ts`: an Omen-like text holding a
    mention, `#12`, `owner/repo#3`, `GH-4`, an HTML comment shaped like a Cerberus Marker and a
    run of backticks comes out escaped, and parsing the result finds no Marker; a built comment
    Marker parses back to its `judgmentId` and Omen id
    - _Requirements: 4.1, 4.2, 4.5, 5.3, 5.4_
  - [x] 2.3 Write tokens as secrets: add `HADES_GITHUB_WRITE_TOKEN` and
    `HADES_GITHUB_ENTERPRISE_WRITE_TOKEN` to the Shared redaction helper's known list
    (`src/secrets/`), to the environment cleaning of git child processes, Summoning commands and
    Scanners, and in `packages/mcp-server/src/env.ts` to the watched variables and `secrets()`.
    Test (in the existing redaction helper test file): a planted write token value is removed by
    `makeSecretRedactor`
    - _Requirements: 18.5_

- [ ] 3. Archive inputs (`src/archive/inputs.ts`)
  - [x] 3.1 Read the Archive's data: one `rankHaunted` call (top 10, score above 0), Escaped
    souls from the latest Underworld report, the newest 50 verdicts (files with accepted Omens in
    2 or more Judgments, counts by severity, up to 3 `judgmentId`s with dates), the newest
    whole-repo Warding report (up to 10 Opengrep and OSV Findings; gitleaks counted only), HEAD,
    one `existingCommits` call and one git call for all commit dates, Secret files dropped,
    unsafe paths and rule ids dropped and counted, the inputs list (reports and verdicts with
    dates). Test `test/archive-inputs.test.ts`: a fixture repo with fix commits, a saved
    Underworld report, two verdicts on the same file and a Warding report gives the expected
    haunted files, Escaped souls, theme and Findings, with the gitleaks Finding counted, not listed
    - _Requirements: 9.1, 9.3, 9.4, 5.5_

- [ ] 4. Archive file texts
  - [x] 4.1 `src/archive/steering.ts`: the Steering file of Requirement 9 (front matter with
    escaped `fileMatchPattern`, the Marker, the sections in order with Hades's fixed sentences,
    "no data" lines, the 8,000-character cap with "N more" lines, the Shared redaction helper
    applied). Test `test/archive-steering.test.ts`: the inputs of 3.1 give a file with the
    expected front matter, Marker, sections and no text from any commit subject, Omen or Finding
    - _Requirements: 9.1, 9.2, 9.4, 9.5, 4.1, 5.1_
  - [ ] 4.2 `src/archive/hook.ts`: the Hook file of Requirement 10 in the form chosen in 1.4
    (v1, at most 15 Risky files, Escaped soul files first, exact path matchers in the found form,
    warning text at most 300 characters from the safe set with no parentheses, command action
    only, `timeout: 5`, exit 0, the Marker in each hook's `description`). Test
    `test/archive-hook.test.ts`: the inputs of 3.1 give the expected hooks, each matcher matches
    its file's path in the spike's form and not another file, and every warning uses only the safe
    set
    - _Requirements: 10.1, 10.2, 10.3, 10.4, 10.5, 10.6, 4.1_

- [ ] 5. Archive preview, write and remove (`src/archive/files.ts`, `src/archive/archive.ts`)
  - [x] 5.1 `archivePreview` and `archiveWrite`: fixed paths; actions `create`, `update`,
    `unchanged`; the Marker check (a file without it is a tool error naming it); the
    edited-since-write flag from `<Repo folder>/archive.json`; symlink and outside-Repo refusal
    for `.kiro`, its two folders and both files; `empty: true` when there is no data; the git note
    and surface support; the Stored preview; on write, `confirm === true`, `checkPreview`, folder
    creation recorded, atomic writes through `.hades-archive-*.tmp` removed in `finally`, the
    hashes recorded in `archive.json`; the one Archive slot is in the Server (task 6). Export from
    `src/index.ts`. Test `test/archive-write.test.ts`: on a fixture repo, preview then write
    creates both files with exactly the previewed content and records their hashes and the
    created folders
    - _Requirements: 3.1, 3.2, 3.5, 3.6, 3.11, 4.3, 7.1, 7.2, 8.1, 8.2, 8.3, 8.4, 11.1, 11.2, 11.4, 12.1, 12.2_
  - [x] 5.2 `archiveRemove`: `confirm === true`; refuse, removing nothing, when an Archive file
    lacks its Marker or a recorded hash or its hash differs; delete the files; remove only
    recorded folders that are empty, deepest first; clear `archive.json`. Test
    `test/archive-remove.test.ts`: write then remove leaves the fixture repo's listing equal to
    the one before the write
    - _Requirements: 7.3, 8.1, 11.3, 11.4_
  - [x] 5.3 Always required, Archive safety tests in `test/archive-safety.test.ts`: (1)
    `archiveWrite` without `confirm: true`, with an unknown `previewId`, and after the data
    changed writes nothing; `archiveRemove` without `confirm: true` removes nothing; (2) the
    written files equal the Stored preview byte for byte; (3) write then remove changes only the
    Archive files and Hades-created folders: a full listing of the Repo (names, sizes, hashes) and
    `git status` before, between and after differ only there, and nothing under `.git` changes; (4)
    a planted secret (built from parts) in a commit subject, a verdict Omen and a Finding appears
    in no Archive file, Stored preview or result
    - _Requirements: 23.2.1, 23.2.2, 23.2.3, 23.2.5_

- [ ] 6. Archive MCP tools
  - [x] 6.1 `packages/mcp-server/src/tools/archive-preview.ts`, `archive-write.ts`,
    `archive-remove.ts`: strict inputs (`previewId` pattern, `confirm` boolean), output schemas,
    the annotations of Requirement 20.3, descriptions that start with what they change, Readable
    summaries with repo text only through `quote()` and the preview ending in one plain question
    without "confirm: true", a Preview over the budget shown in parts, the Archive slot keyed by
    the canonical Repo root (JudgmentSlots pattern), redaction, the existing error mapping.
    Register in `server.ts`. Test `packages/mcp-server/test/archive-tools.test.ts` (in-memory
    client): preview, write with its `previewId`, then remove, on a fixture repo
    - _Requirements: 2.4, 3.8, 3.9, 6.1, 6.2, 6.3, 7.4, 20.1, 20.2, 20.3, 20.4_

- [ ] 7. Verdict changes for Cerberus
  - [x] 7.1 Add the optional `pullRequest` section (host, project, number, link, base and head
    SHA) to the verdict schema, filled from the Stored brief when a `pr` Target's verdict is first
    written; older verdicts still read. Add `findVerdictById(hadesHome, judgmentId)` built like
    `findBriefById`. Export from `src/index.ts`. Test (in the existing verdict store test file):
    a `pr` Judgment's verdict holds the section, and `findVerdictById` finds it
    - _Requirements: 14.1_

- [ ] 8. The Cerberus package and its GitHub client
  - [x] 8.1 Create `packages/cerberus` (workspace package depending on `@hades/engine`;
    `package.json`, strict `tsconfig.json`, Vitest config aliasing `@hades/engine` to
    `packages/engine/src/index.ts`, `test/setup.ts` with the real-home guard, the leaked-temp
    check and a `fetch` guard that fails any request not sent to the injected fake host). Root
    `npm run build` builds it. Add a tests-only fake GitHub host helper
    (`test/helpers/fake-github.ts`) serving recorded responses under `test/fixtures/github/`:
    pull request (open, closed, merged, draft), files with patches (added, modified, renamed,
    removed, missing `patch`), review comments, reviews, `GET /user`, a created review, and 401,
    403, 404, 422 and rate-limit bodies with headers. Test `test/fake-github.test.ts`: the guard
    fails a request to any other host
    - _Requirements: 2.3, 23.2.6_
  - [x] 8.2 `src/config.ts` (the only reader of the Write tokens; picks the token for the Repo's
    host from the engine's host config; refuses with the variable name and permission when
    missing) and `src/client.ts` (requests only to the API base, `Authorization` only there,
    headers of the Design notes, same-origin redirects at most 3 hops for GET, no redirect for
    POST, 10-second timeout and `AbortSignal`, rate-limit detection, the error messages of
    Requirement 19.1 naming the adapter and status, redacted, never a token or raw URL). Test
    `test/client.test.ts`: a GET to `https://api.github.com` carries `HADES_GITHUB_WRITE_TOKEN`
    and returns the parsed body from the fake host
    - _Requirements: 18.1, 18.2, 18.3, 18.4, 18.6, 19.1, 19.2, 6.4_

- [ ] 9. GitHub reads and placement
  - [x] 9.1 `src/pull.ts`: pull request, files (paged), review comments (paged), reviews (paged),
    `GET /user`, with zod on the real response fields and the request caps of Requirement 19.3;
    a cap or rate limit before the last comment or review page is an error (Requirement 17.6).
    Test `test/pull.test.ts`: reads a pull request with 2 file pages, 2 comment pages and 1
    review page from the fake host
    - _Requirements: 15.1, 17.2, 17.6, 19.3_
  - [ ] 9.2 `src/place.ts`: parse each file's `patch` with the engine diff parser into GitHub
    hunks; place an Omen inline only when every line of its range is in one GitHub hunk on its
    side; map to `path`, `side`, `line`, `start_line`, `start_side` by the Design notes table;
    renamed files use the new name; otherwise a Body Omen with its reason; at most 50 inline in
    severity order, the rest "inline limit". Test `test/place.test.ts`: one Omen for each row of
    the Design notes table gives the expected comment fields or Body Omen
    - _Requirements: 16.4, 16.5, 16.6_

- [ ] 10. Rendering and duplicates
  - [ ] 10.1 `src/render.ts`: the review body and comment bodies of Requirement 16 (title line,
    quoted summary, counts, Body Omens with reasons, the "shown, never applied" line, severity,
    title, Escaped soul badge, explanation, echo with its Source link, suggested fix in a `diff`
    fence, the derived "Prompt for AI agent" block in a collapsed section, the Markers), all
    untrusted text escaped and under the quoted-data label, the Shared redaction helper applied,
    the 60,000-character cut. Test `test/render.test.ts`: a verdict with one Omen of each severity,
    an echo and a suggested fix renders the expected bodies ending in their Markers
    - _Requirements: 16.2, 16.3, 16.7, 16.8, 4.1, 5.1, 5.3, 5.4_
  - [ ] 10.2 `src/dedupe.ts`: collect Omen ids from Markers for this `judgmentId` in comments and
    reviews by the token's own user (from `GET /user`), or by any author with one warning when
    `GET /user` failed; the earlier review link. Test `test/dedupe.test.ts`: Omens already in the
    own user's Markers are left out
    - _Requirements: 17.1, 17.2_

- [ ] 11. Cerberus preview and post (`src/cerberus.ts`)
  - [ ] 11.1 `cerberusPreview(judgmentId)`: `findVerdictById`, the checks of Requirement 14 (pr
    Target, `pullRequest` section, Host mode, same host and project as `origin`, Omens or summary
    present), the pull request read (open only, drafts allowed; head SHA equal to the verdict's),
    the reads of 9.1, placement, rendering, duplicates; `empty: true` when nothing is new; the
    request body with `event: "COMMENT"` and `commit_id`; the token variable name; the Stored
    preview. Export from `src/index.ts`. Test `test/cerberus-preview.test.ts`: a `pr` verdict
    against the fake host gives the expected request body and a `previewId`
    - _Requirements: 3.1, 3.3, 3.11, 13.1, 14.2, 14.3, 15.1, 15.2, 15.3, 16.1, 17.3_
  - [ ] 11.2 `cerberusPost(judgmentId, previewId, confirm)`: `confirm === true`, repeat the checks
    and reads, rebuild, `checkPreview`, then exactly one POST of the Stored preview's body; the
    review id, link and counts; a follow-up body when an earlier review exists; on timeout or
    network error the "may have been created, preview again" result; a cancelled post says
    whether the POST was sent. Test `test/cerberus-post.test.ts`: preview then post sends one
    POST to the fake host with the previewed body
    - _Requirements: 3.5, 3.6, 3.7, 13.2, 17.4, 17.5, 19.2_
  - [ ] 11.3 Always required, Cerberus safety tests in `test/cerberus-safety.test.ts`: (1) no POST
    without `confirm: true`, with an unknown `previewId`, or after the head SHA or comments
    changed; (2) the POST body equals the Stored preview byte for byte; (3) a second post for the
    same verdict sends no POST, and after one more accepted Omen it posts only that Omen; (4) a
    planted secret (built from parts) in Omen text and the summary appears in no posted body,
    Stored preview or result; (5) every request the fake host saw used the Write token for its
    own host and none used a Read token
    - _Requirements: 23.2.1, 23.2.2, 23.2.4, 23.2.5, 23.2.6, 18.3_

- [ ] 12. Cerberus MCP tools
  - [ ] 12.1 `packages/mcp-server` depends on `packages/cerberus`. `src/tools/cerberus-preview.ts`
    and `src/tools/cerberus-post.ts`: strict inputs (`judgmentId` and `previewId` patterns,
    `confirm` boolean), output schemas, the annotations of Requirement 20.3, descriptions that
    start with what they change, Readable summaries through `quote()` ending in one plain
    question, the Cerberus slot keyed by `judgmentId`, redaction including both Write tokens,
    the existing error mapping; `ServerDeps` gains an injectable `fetch` for Cerberus. Register
    in `server.ts`. Test `packages/mcp-server/test/cerberus-tools.test.ts` (in-memory client,
    fake host): preview then post on a `pr` verdict
    - _Requirements: 2.4, 13.3, 13.4, 20.1, 20.2, 20.3, 20.4, 6.1, 6.3_

- [ ] 13. Guides and Server instructions
  - [ ] 13.1 Write `skills/archive/SKILL.md` and `skills/cerberus/SKILL.md` (Requirement 21.2),
    add `archive` and `cerberus` to the guide table, and add the write sentence to
    `INSTRUCTIONS` (under 1,500 characters with the Labels sentence). Update tests and docs that
    list the known guide names. Test (in the existing guide test file): `hades_guide` returns
    both new guides
    - _Requirements: 21.1, 21.2, 21.3, 21.5, 3.8, 5.2_

- [ ] 14. Check scripts
  - [ ] 14.1 `scripts/archive-check.ts` (root `npm run archive-check`), starting the built Server
    over stdio: phase `write` clones `E:\demo\dayjs` with `git clone --no-hardlinks` into a
    `hades-archive-check-*` folder, records the listing (names, sizes, hashes), `git status
    --porcelain=v2` and HEAD, calls `archive_preview` and `archive_write`, compares, prints the
    clone path and the Risky file to edit, and keeps the clone; phase `finish <clone>` makes one
    commit in the clone, previews (expects `update`) and writes, resets the clone to the recorded
    HEAD, calls `archive_remove`, compares with the recording, deletes the clone and its Repo
    folder, and prints the results. `E:\demo\dayjs` is never changed. Typecheck only
    - _Requirements: 24.1_
  - [ ] 14.2 `scripts/cerberus-check.ts` (root `npm run cerberus-check`): phase `post <repo>
    <number>` calls `judge` on the pull request, `submit_omens` with scripted Omens (one per
    severity, one `side: "base"`, one multi-line, one outside GitHub's diff context if the diff
    allows), `cerberus_preview`, `cerberus_post`, `cerberus_preview` again (expects `empty`) and
    `cerberus_post` with the old `previewId` (expects a refusal); phase `stale <repo> <number>`
    calls `cerberus_preview` and expects the staleness refusal. It prints which token variable was
    used, never its value, and records a rate limit without failing. Typecheck only
    - _Requirements: 24.2, 24.3_

- [ ] 15. Docs
  - [ ] 15.1 Update the root `README.md`: both features, the five Tools, preview and confirm,
    the Write tokens and the exact fine-grained permission (plus the classic `repo` fallback for
    Enterprise Server, with its warning), keeping the three write Tools out of auto-approve, the
    git note, surface support, the known secret gap, and the Built / In this build, not built yet
    / Later status (optional items not described as available)
    - _Requirements: 22.1.1, 3.10, 5.2, 18.7, 22.2_
  - [ ] 15.2 Update `AGENTS.md` (Features status, The Archive and Cerberus sections, the tools
    line, the safety rules with the two confirmed-write exceptions), `.kiro/steering/product.md`
    and `.kiro/steering/tech.md` (status, Write tokens, the same safety wording), and
    `THIRD_PARTY_LICENSES` only if a dependency was added
    - _Requirements: 22.1.2, 22.1.3, 22.1.4_

- [ ] 16. Checkpoint before the real-repo checks
  - The user runs these in PowerShell with Kiro closed: `npm run build; npm test -w
    packages/engine; npm test -w packages/mcp-server; npm test -w packages/cerberus`. All must
    pass before task 17. Ask the user if questions arise
  - _Requirements: 23_

- [ ] 17. Real-repo checks
  - [ ] 17.1 Archive check, run by the user after backing up `~/.hades`: `npm run archive-check
    -- write`; open the printed clone in Kiro IDE and send one prompt editing the printed Risky
    file; record whether the hook warned, what Kiro showed and whether the agent told the user;
    then `npm run archive-check -- finish <clone>`
    - _Requirements: 24.1_
  - [ ] 17.2 Cerberus check, run by the user on a test repo they own on github.com (not dayjs),
    with `HADES_GITHUB_WRITE_TOKEN` set: open a small pull request, `npm run cerberus-check --
    post <repo> <number>`, check the review on GitHub (one `COMMENT` review, Omens on their lines
    or in the body, no mention or issue link created), push one new commit, then `npm run
    cerberus-check -- stale <repo> <number>`
    - _Requirements: 24.2, 24.3_
  - [ ] 17.3 Write `.kiro/specs/archive-cerberus/real-repo-check.md`: versions, the token
    variable used (never its value), each step's result, the before-and-after comparisons, the hook
    observation, the review link, and that the clone was deleted. Leave sections for the user's
    Kiro IDE and GitHub observations
    - _Requirements: 24.4_

- [ ] 18. Optional features (built only after tasks 16 and 17)
  - [ ]* 18.1 Archive status card in the dashboard (whether the Archive exists, its HEAD and age);
    optional: can be done later, and needs the dashboard to be built first
    - _Requirements: 25.1_
  - [ ]* 18.2 Diff view in `archive_preview` for `update` (old and new content as a unified
    diff); optional: can be done later, the full new content is already shown
    - _Requirements: 25.2_
  - [ ]* 18.3 GitHub suggestion blocks for a suggested fix that covers exactly the Omen's lines in
    one GitHub hunk; optional: can be done later, the plain `diff` block already shows the fix
    - _Requirements: 25.3_
  - [ ]* 18.4 Per-Omen retry after a 422 (post again without the Omens GitHub named); optional:
    can be done later, placement already checks GitHub's own diff
    - _Requirements: 25.4_
  - [ ]* 18.5 Secondary rate-limit backoff (one wait and retry when `retry-after` is under 60
    seconds); optional: can be done later, the error already says when to retry
    - _Requirements: 25.5_
  - [ ]* 18.6 Final checkpoint after any optional task: the same commands as task 16; optional,
    only when an optional task changed code
    - _Requirements: 23_

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1", "1.3", "1.5", "2.1", "2.2", "2.3"] },
    { "id": 1, "tasks": ["1.2", "3.1", "7.1", "8.1"] },
    { "id": 2, "tasks": ["1.4", "4.1", "8.2"] },
    { "id": 3, "tasks": ["4.2", "9.1", "9.2", "10.1", "10.2"] },
    { "id": 4, "tasks": ["5.1", "11.1"] },
    { "id": 5, "tasks": ["5.2", "11.2"] },
    { "id": 6, "tasks": ["5.3", "11.3"] },
    { "id": 7, "tasks": ["6.1", "12.1"] },
    { "id": 8, "tasks": ["13.1", "14.1", "14.2"] },
    { "id": 9, "tasks": ["15.1", "15.2"] },
    { "id": 10, "tasks": ["16"] },
    { "id": 11, "tasks": ["17.1", "17.2"] },
    { "id": 12, "tasks": ["17.3"] },
    { "id": 13, "tasks": ["18.1", "18.2", "18.3", "18.4", "18.5"] },
    { "id": 14, "tasks": ["18.6"] }
  ]
}
```

The waves list leaf subtasks; the checkpoint has a wave of its own. In the flowchart an arrow
means "must finish before". Task 16 is the only required checkpoint; the optional tasks in 18
block nothing.

```mermaid
flowchart TD
  T1[1 Spike and INSTRUCTIONS fix] --> T4[4 Archive file texts]
  T2[2 Shared confirm pieces] --> T3[3 Archive inputs]
  T3 --> T4
  T4 --> T5[5 Archive preview, write, remove]
  T2 --> T5
  T5 --> T6[6 Archive MCP tools]
  T2 --> T8[8 Cerberus package and client]
  T7[7 Verdict changes] --> T11[11 Cerberus preview and post]
  T8 --> T9[9 GitHub reads and placement]
  T8 --> T10[10 Rendering and duplicates]
  T9 --> T11
  T10 --> T11
  T11 --> T12[12 Cerberus MCP tools]
  T6 --> T13[13 Guides and instructions]
  T12 --> T13
  T6 --> T14[14 Check scripts]
  T12 --> T14
  T13 --> T15[15 Docs]
  T14 --> T15
  T15 --> C16[16 Checkpoint]
  C16 --> T17[17 Real-repo checks]
  T17 --> T18[18 Optional features]
```

| Task | Blocked by | Notes |
| --- | --- | --- |
| 1 Spike and `INSTRUCTIONS` fix | none | 1.2 and the version part of 1.3 are done by the user in Kiro; 1.4 stops only task 4.2 if no hook warns or the text is changed by the shell; 1.5 is independent |
| 2 Shared confirm pieces | none | 2.1 to 2.3 are independent |
| 3 Archive inputs | 2 | |
| 4 Archive file texts | 3, 1 | 4.2 uses the hook form chosen in 1.4 |
| 5 Archive preview, write, remove | 4, 2 | 5.2 needs 5.1; 5.3 is always required |
| 6 Archive MCP tools | 5 | |
| 7 Verdict changes | none | Updates the existing verdict store test |
| 8 Cerberus package and client | 2 | 8.2 needs 8.1; 8.1's `fetch` guard covers every later Cerberus test |
| 9 GitHub reads and placement | 8 | 9.1 and 9.2 are independent |
| 10 Rendering and duplicates | 8, 2 | 10.1 uses the Markers and escaping of 2.2 |
| 11 Cerberus preview and post | 7, 9, 10 | 11.2 needs 11.1; 11.3 is always required |
| 12 Cerberus MCP tools | 11 | |
| 13 Guides and instructions | 6, 12 | Keeps the 1,500-character limit with 1.5's fix |
| 14 Check scripts | 6, 12 | Run only in task 17 |
| 15 Docs | 13, 14 | 15.1 and 15.2 are independent |
| 16 Checkpoint | 15 | Required; the user runs the full suites |
| 17 Real-repo checks | 16 | 17.1 and 17.2 are done by the user; 17.3 records the results |
| 18 Optional features | 17 | All optional; 18.1 also needs the dashboard |

## Notes

- Subtasks marked `*` are optional and can be done later; they block nothing.
- Always required: the safety tests in 5.3 and 11.3 (and the `fetch` guard in 8.1), and the
  real-repo checks in task 17, including the Kiro IDE hook observation in 17.1.
- Each core task has exactly one required test, its main success path; there are no optional
  edge-case test subtasks and no new property tests.
- Full suites run only at the checkpoint, and the user runs them in PowerShell with Kiro closed.
- No test posts to the real GitHub; only task 17.2 does, on the user's own test repo.
- The Host calls (1.2 and 17.1) are made by the user, kept to the listed prompts.
- Commits are authored by the repo owner only; no AI co-author or "generated by" lines.
