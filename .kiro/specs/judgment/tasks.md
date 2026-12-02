# Implementation Plan: Judgment

## Overview

This plan builds Judgment, the code reviewer in which Hades gathers and checks evidence and the
Host AI writes the Omens. It starts with a Windows spike, then the engine
(`packages/engine/src/review/` plus four small changes elsewhere), then the three MCP tools
(`judge`, `submit_omens`, `judgment_report`), the `judgment` guide, the check script, the docs
and a real-repo check on dayjs.

## Tasks

Each task ends with `npm run build` at the root passing, plus only the test files it adds or
changes (`npx vitest run <files>` in the package). Full suites run only at checkpoints, and the
user runs them. From task 6 on, every functional task builds its feature in full and keeps ONE required
core test (the main success path); its other edge-case tests sit in the optional subtask right after
it, marked `*` (optional: extra coverage, can be done later). Existing tests that a change would
break are still updated in the required task. Paths are relative to `packages/engine/` unless they start at the repo root or
`packages/`. Every test uses a temporary Hades home, never the real `~/.hades`. A required checkpoint must
pass before the next group starts; checkpoints marked `*` are optional.

- [x] 1. Spike: read-only git reads on Windows
  - [x] 1.1 `test/spike/judgment-spike.test.ts`, OS temp directory only: fixture repo with
    tracked files, a `.gitignore`d file, and untracked `with space.txt` and `café.txt`. Check 1:
    `utimes` a tracked file (content unchanged), then run the uncommitted diff, the staged diff,
    status and the untracked listing, each with `--no-optional-locks`, with `GIT_INDEX_FILE` set
    to a copy of `.git/index` in a new `hades-judgment-index-*` temp folder (deleted in
    `finally`, registered with the temp-leak check; no copy when there is no index). In four
    setups (plain, `core.splitIndex=true`, `core.untrackedCache=true`, stat-dirty plus staged):
    `.git/index` bytes and `mtimeMs`, and a full listing of `.git` (names, sizes, mtimes),
    unchanged, and no `*.lock` event ever seen under `.git`. Split-index setup: the only allowed
    difference is the mtime of the referenced `sharedindex.<sha>` file with identical bytes and
    size, plus a unit test that the allowance rejects anything else. Check 2: the same without
    the copy and without `--no-optional-locks`; record whether the index changed. Check 3: the
    untracked listing is exactly `café.txt`, `with space.txt`, without the ignored file. Check 4:
    a diff between two commits changes nothing under `.git` without a copy. Also: a repo with no
    index runs without a copy and creates nothing
    - _Requirements: 1.1, 4.1_
  - [x] 1.2 Write `.kiro/specs/judgment/spike.md`: Node and git versions, each check and its
    result. IF check 1, check 3 or check 4 fails, record it and STOP for a decision. IF check 2
    cannot be reproduced, record it and continue
    - _Requirements: 1.2, 1.3, 1.4_
- [x] 2. Checkpoint: spike recorded in `spike.md`; the user approves before task 3

- [x] 3. Foundation
  - [x] 3.1 `src/home/inside.ts`: move the private `isInside` copies from `report/store.ts` and
    `cache/store.ts` into one `isInside` / `assertOutsideRepo`, unchanged behaviour; both stores
    import it. `src/home/layout.ts`: `judgmentsDir()`, `verdictsDir()`. Add
    `test/home-inside.test.ts`; extend `test/home-layout.test.ts`; rerun
    `test/report-store.test.ts` and `test/cache.test.ts`
    - _Requirements: 9.1, 9.9, 13.1, 13.7_
  - [x] 3.2 `git/exec.ts`: `RunGitOptions.indexFile`, set as `GIT_INDEX_FILE` for that child
    after the inherited override variables are stripped, and refused with a `HadesConfigError`
    unless its resolved path is inside `os.tmpdir()` under a `hades-judgment-index-*` folder.
    Extend `test/git-exec.test.ts`: an inherited `GIT_INDEX_FILE` still never reaches git;
    `indexFile` does; refused (no process started, no call counted): a Repo's own `.git/index`, a
    path outside the temp directory, a temp folder with another name, a `..` path that escapes the
    folder, a symbolic link in the folder pointing outside (where links can be made), a relative
    path. `src/review/git-read.ts` (`reviewGit`, `withIndexCopy`, `EMPTY_TREE`) and
    `src/review/ids.ts` (`createJudgmentId`, `assertJudgmentId`, `JUDGMENT_ID`, Omen ids). Add
    `test/judgment-git-read.test.ts` (exact argument prefix; the copy is a byte-identical file in
    a `hades-judgment-index-*` folder, is deleted after success, error and abort, and is
    registered with the temp-leak check; index path for a `.git` directory; for a `.git` file with
    an absolute `gitdir:`; with a relative `gitdir:` resolved against the folder holding the
    `.git` file; for a linked worktree, which uses its own index
    (`.git/worktrees/<name>/index`) and not the main one; no copy when there are no commits and
    no index, and no copy for a repo with commits but no index file; no copy for a `.git` file
    without a `gitdir:` line; a source scan of `src/review/` finds only the read subcommands of
    the design) and `test/judgment-ids.test.ts`
    - _Requirements: 4.1, 9.2_
  - [x] 3.3 `src/review/types.ts`: `ResolvedTarget`, `TargetInput`, `TargetKind`, result types
    shared by later tasks (types only; build)
    - _Requirements: 3.10_

- [x] 4. Engine changes outside `src/review/`
  - [x] 4.1 `askHistory` `at` option (`ask/options.ts`, `ask/ask-history.ts`): 40-hex only;
    `head = at ?? HEAD`; no extra git call. Add `test/ask-at.test.ts` (no commit after `at`,
    cache keyed by `at`, unchanged without it); rerun `test/ask-options.test.ts` and
    `test/git-call-budget.test.ts`
    - _Requirements: 7.1, 21.2_
  - [x] 4.2 `SharedHostBudget` dep and exported `defaultHostBudgetLimit` (the existing 30/100
    rule); `maxHostRequests` together with `hostBudget` is a `HadesConfigError`. Extend
    `test/ask-host-budget.test.ts` (spent across calls in order, rate limit stops later calls,
    unchanged without it)
    - _Requirements: 7.2, 21.2_
  - [x] 4.3 `GitHost.pull` and `GitHost.pullFilesPage` (`hosts/types.ts`, `hosts/github.ts`):
    zod schemas from the design, `merged_at` → `merged` state, `draft` default `false`, `patch`
    dropped for Secret files, `signal` combined with the timeout. Update
    `test/helpers/fake-host.ts`. Add recorded fixtures under
    `test/fixtures/github/recorded/{api.github.com,ghe.example.test}/pull*.json` and
    `test/hosts-github-pulls.test.ts` (every file status, missing `patch`, `null` body, merged,
    draft, missing `draft`, 100-entry page then a short page, rate limit on page 2, Secret-file
    patch, request URLs, method and token per request, abort); rerun
    `test/hosts-github.test.ts` and `test/hosts-boundaries.test.ts`
    - _Requirements: 6.1, 6.4, 6.5, 6.8, 17.6, 21.3_

- [x] 5. Reading and cleaning the diff
  - [x] 5.1 `src/review/diff-parse.ts`: `parseCombinedDiff` and `parseHunks`, `JudgmentParseError`
    on a section or line-count mismatch. Add `test/judgment-diff-parse.test.ts` using real git
    output from fixture repos (rename, copy, binary, submodule, mode change, symlink, CRLF,
    no newline at end, unmerged, paths with spaces and non-ASCII names) and hand-written hunks
    - _Requirements: 4.3, 4.5, 4.6, 4.8_
  - [x] 5.2 `src/review/redact-lines.ts`: per-line `redactSecrets`, private-key blocks masked
    line by line. Add `test/judgment-redact-lines.test.ts`
    - _Requirements: 17.1, 17.3_
  - [x] 5.3 `src/review/untracked.ts`: Secret files and unnamed Lockfiles never opened,
    symlinks not followed, outside-root paths skipped, 1 MiB and binary checks, one synthetic
    hunk. Add `test/judgment-untracked.test.ts` (spied `fs` proves Secret files are never
    opened)
    - _Requirements: 4.4, 17.2_
  - [x] 5.4 `src/review/classify.ts`: Secret-file omission (raw paths, then `omitSecretHunks`
    per section), Lockfiles, `files` filter, 300-file and 5 MiB limits. Add
    `test/judgment-classify.test.ts`
    - _Requirements: 4.7, 5.2, 8.6, 17.2_

- [x] 6. Targets
  - [x] 6.1 `src/review/targets.ts`: `uncommitted`, `staged`, `commit`, `range` with the
    design's commands (`R(v)` with `--end-of-options`, `LOG`, DIFF, `UNTR`, `TREE`), empty
    repos, root and merge commits, the commits list (200 plus a count). Add
    `test/judgment-targets.test.ts` with one required success-path test per Target kind built in
    6.1 and 6.2 (6.1: `uncommitted`, `staged`, `commit`, `commit` on a root commit, `range`),
    each checking the resolved Base and New sides, that the expected file is in the diff, and the
    git call count from `gitCallCount()`
    - _Requirements: 3.1, 3.2, 3.3, 3.9, 3.10, 4.9, 4.10_
  - [ ]* 6.1a Optional: extra coverage, can be done later. Extend
    `test/judgment-targets.test.ts`: no-commit repos, merge commits, the commits list (200 plus
    `moreCommits`), unresolvable and `-`-prefixed values, an empty diff, untracked Secret files,
    git call counts in the no-commit cases
    - _Requirements: 3.1, 3.2, 3.3, 3.9, 3.10, 4.9, 4.10_
  - [x] 6.2 Same file: `branch` (explicit base and Default branch via `DEF`), `unpushed` (with
    an Upstream, without one, detached HEAD), `pushed` (`count` default and above the history
    length, no Upstream), missing merge base. Extend `test/judgment-targets.test.ts` with one
    required success-path test each (same checks as 6.1) for `branch` with the Default branch
    found by `DEF`, `unpushed` with an Upstream and `pushed`, on fixtures with a local bare
    `origin`
    - _Requirements: 3.4, 3.5, 3.6, 3.7, 3.10_
  - [ ]* 6.2a Optional: extra coverage, can be done later. Extend
    `test/judgment-targets.test.ts`: `branch` with an explicit base, `unpushed` without an
    Upstream and with a detached HEAD, `pushed` (`count` default and above the history length,
    no Upstream), missing merge base, no Default branch
    - _Requirements: 3.4, 3.5, 3.6, 3.7, 3.10_
  - [x] 6.3 `src/review/pull-request.ts`: `url` checks, details, local or host diff, 31-request
    cap, partial pages, `headLocal`, `historyAt`. Add `test/judgment-pull-request.test.ts` with
    ONE core test: a pull request by number through a fake `GitHost`, local diff source
    - _Requirements: 3.8, 6.2, 6.3, 6.6, 6.7, 6.9, 6.10, 6.11_
  - [ ]* 6.3a Optional: extra coverage, can be done later. Extend
    `test/judgment-pull-request.test.ts`: `url` checks, Local-only mode error, host diff source,
    31-request cap, partial pages, `headLocal` false, `historyAt`
    - _Requirements: 3.8, 6.2, 6.3, 6.6, 6.7, 6.9, 6.10, 6.11_

- [x] 7. Context and history
  - [x] 7.1 `src/review/context.ts`: one `rankHaunted` call, Escaped souls with one SHA check and
    one subjects call, ordering, related tests from one `ls-tree` (plus untracked tests). Add
    `test/judgment-context.test.ts` with ONE core test: a changed file with an Escaped soul and
    a related test
    - _Requirements: 7.5, 7.6, 7.7, 7.8_
  - [ ]* 7.1a Optional: extra coverage, can be done later. Extend
    `test/judgment-context.test.ts`: ordering, the single SHA check and subjects call, untracked
    tests, no Escaped souls, no related tests
    - _Requirements: 7.5, 7.6, 7.7, 7.8_
  - [x] 7.2 `src/review/history.ts`: one `askHistory` per file (span, Base-side name, `at`),
    20-file limit, shared budget in brief order, per-file warnings, brief Sources
    (`commit:`, `pr:`, `issue:`, `review:` ids), excerpts cut to 2,048. Files whose `askHistory`
    answer is `host.disabled: true` because the shared budget was spent or rate limited are not
    shown as "host reads off": count them and add ONE Judgment warning, "GitHub request budget
    spent: N files have no GitHub context (commit messages only)", or "...rate limited until
    <time>: ..." when that is the cause (a Repo with no host, or `deps.host: null`, is not
    counted). `SharedHostBudget` gains an optional `resetAt`, set by `askHistory` when the host
    gave a reset time (update `test/ask-host-budget.test.ts`). Add `test/judgment-history.test.ts`
    with required tests: a changed file with a fake host gets its history and brief Sources; the
    shared budget runs out mid-way (later files counted in ONE "request budget spent" warning);
    rate limited ("rate limited until <time>", the time from `resetAt`); `host: null` is not
    counted
    - _Requirements: 6.10, 7.1, 7.2, 7.3, 7.4, 7.9, 7.10, 7.11_
  - [ ]* 7.2a Optional: extra coverage, can be done later. Extend
    `test/judgment-history.test.ts`: fake LLM and No LLM, the 20-file limit, shared budget in
    brief order, no warning without a cut, excerpts cut to 2,048, a history error on one file
    - _Requirements: 6.10, 7.1, 7.2, 7.3, 7.4, 7.9, 7.10, 7.11_

- [x] 8. Pages, Stored briefs and `judge`
  - [x] 8.1 `src/review/layout.ts`: index units, header and hunk units, line and fragment
    splits, header shortening, greedy packing, `renderPage`. Add `test/judgment-layout.test.ts`
    with ONE core test: the design's worked example as a fixed case
    - _Requirements: 5.6, 8.1, 8.2, 8.3, 8.4, 8.5, 8.7, 8.8_
  - [ ]* 8.1a Optional: extra coverage, can be done later. Extend `test/judgment-layout.test.ts`:
    line and fragment splits, header shortening, determinism, size checks
    - _Requirements: 5.6, 8.1, 8.2, 8.3, 8.4, 8.5, 8.7, 8.8_
  - [x] 8.2 `src/review/brief-store.ts`: atomic save, zod read, expiry from `expiresAt`, find by
    id across Repo folders, cleanup by id time, 20 cap. Add `test/judgment-brief-store.test.ts`
    with ONE core test: save a brief and read it back
    - _Requirements: 9.1, 9.3, 9.4, 9.5, 9.6, 9.7, 9.8, 9.9_
  - [ ]* 8.2a Optional: extra coverage, can be done later. Extend
    `test/judgment-brief-store.test.ts`: expiry, find by id across Repo folders, cleanup by id
    time, the 20 cap, a child process that reads a brief written by the test process (stands in
    for a Server restart)
    - _Requirements: 9.1, 9.3, 9.4, 9.5, 9.6, 9.7, 9.8, 9.9_
  - [x] 8.3 `src/review/judge.ts`: new Judgment flow and later pages (no git call), progress
    events, `summoningRunning` note, abort leaves no Stored brief. Add
    `test/judgment-judge.test.ts` with ONE core test: a new Judgment on a fixture repo returns
    page 1 and a Stored brief. Before the Stored brief is written, every text that is not a diff
    line (Source texts, echo texts, commit subjects, excerpts, hunk sections, pull request title
    and body, every warning) goes through `redactSecrets`; the core test puts a fake secret in a
    commit message and in a history error message and checks it is absent from the Stored brief
    file
    - _Requirements: 5.1, 5.3, 5.4, 5.5, 5.6, 7.6, 18.4, 18.7, 18.8_
  - [ ]* 8.3a Optional: extra coverage, can be done later. Extend `test/judgment-judge.test.ts`:
    later pages with no git call, progress events, the `summoningRunning` note, abort leaves no
    Stored brief
    - _Requirements: 5.1, 5.3, 5.4, 5.5, 5.6, 7.6, 18.4, 18.7, 18.8_

- [x] 9. Omens and verdicts
  - [x] 9.1 `src/review/omen-schema.ts` and `src/review/evidence.ts` (`resolveCommitIds`, one
    `cat-file --batch-check` call). Add `test/judgment-evidence.test.ts` with ONE core test: a
    full commit id resolves
    - _Requirements: 10.1, 10.2, 10.3, 12.4_
  - [ ]* 9.1a Optional: extra coverage, can be done later. Extend
    `test/judgment-evidence.test.ts`: short, ambiguous, missing, tree and tag ids
    - _Requirements: 10.1, 10.2, 10.3, 12.4_
  - [x] 9.2 `src/review/validate.ts`: the pipeline in rule order, steps 9 to 11 after one
    evidence call. Add `test/judgment-validate.test.ts` with ONE core test: a valid Omen is
    accepted
    - _Requirements: 10.4, 12.1, 12.2, 12.3, 12.4, 12.5, 12.6_
  - [ ]* 9.2a Optional: extra coverage, can be done later. Extend
    `test/judgment-validate.test.ts`: each rejection code, the order, `side: "base"`, deleted
    files, CRLF quotes, echo rules, duplicates within and across calls, the 500 cap, PR commits
    not local
    - _Requirements: 10.4, 12.1, 12.2, 12.3, 12.4, 12.5, 12.6_
  - [x] 9.3 `src/review/derive.ts`: `escapedSoul`, `agentPrompt` (template, delimiter, 14,000
    cap). Add `test/judgment-derive.test.ts` with ONE core test: `agentPrompt` from the template
    and `escapedSoul` for an Omen that cites an Escaped soul
    - _Requirements: 10.5_
  - [ ]* 9.3a Optional: extra coverage, can be done later. Extend `test/judgment-derive.test.ts`:
    delimiter handling, the 14,000 cap, Omens without an Escaped soul
    - _Requirements: 10.5_
  - [x] 9.4 `src/review/verdict-store.ts`: merge, in-process chain plus lock file, stale lock,
    atomic write with rename retries, `saved: false` on failure, 200 cap, newest verdict. Add
    `test/judgment-verdict-store.test.ts` with ONE core test: two merges into one verdict keep
    all Omens, and `escapedSoul` and `agentPrompt` are absent from the file
    - _Requirements: 13.1, 13.2, 13.3, 13.4, 13.5, 13.6, 13.7, 13.8_
  - [ ]* 9.4a Optional: extra coverage, can be done later. Extend
    `test/judgment-verdict-store.test.ts`: the in-process chain, stale lock, rename retries,
    `saved: false` on failure, the 200 cap, newest verdict, and the fixed two-process scenario
    (two worker processes, 20 Omens each, same id: 40 Omens, unique ids, no lock file left)
    - _Requirements: 13.1, 13.2, 13.3, 13.4, 13.5, 13.6, 13.7, 13.8_
  - [x] 9.5 `src/review/submit.ts` (`submitOmens`) and `src/review/report.ts`
    (`readLatestVerdict`): unknown and expired ids, summary store and replace, redaction,
    cancellation saves all or none, SHA checks and `headMatches`. Add
    `test/judgment-submit.test.ts` with ONE core test: submit valid Omens for a Stored brief,
    then `readLatestVerdict` returns them
    - _Requirements: 11.1, 11.2, 11.3, 11.4, 11.6, 11.7, 14.1, 14.2, 14.3, 14.6, 15.1, 18.5_
  - [ ]* 9.5a Optional: extra coverage, can be done later. Extend `test/judgment-submit.test.ts`
    and add `test/judgment-report.test.ts`: unknown and expired ids, summary store and replace,
    redaction, cancellation saves all or none, SHA checks, `headMatches`
    - _Requirements: 11.1, 11.2, 11.3, 11.4, 11.6, 11.7, 14.1, 14.2, 14.3, 14.6, 15.1, 18.5_
  - [x] 9.6 `src/index.ts`: export `judge`, `submitOmens`, `readLatestVerdict`, their types,
    `SharedHostBudget`, `defaultHostBudgetLimit`, `HostPullDetails`, `HostPullFile`. Build only
    - _Requirements: 2.2_

- [x] 10. Engine property tests (`test/judgment-properties.test.ts`, runs from
  `parsePropertyRuns`; pure ones 100 runs)
  - [x] 10.1 Property 1 (the Repo never changes, every Target kind, later pages, submit,
    report; generated setups include a split-index repo, also with at least 10 tracked files that
    are ALL stat-dirty (`utimes` only; the fixed case is already covered for the three uncommitted
    reads in `test/judgment-git-read.test.ts`, with the helper `test/helpers/git-dir.ts`); the only allowed difference is the
    mtime of the referenced `sharedindex.<sha>` file with identical bytes and size, with the
    allowance's unit check from the spike) and property 2 (no Secret-file content in pages, Stored brief, verdict, cache rows,
    captured prompts)
    - _Requirements: 4.1, 4.2, 17.2, 21.5.1, 21.5.2_
  - [ ]* 10.2 Optional: extra coverage, can be done later. Properties 3 (pages join exactly, each
    page within 61,440 bytes), 4 (parser round trip), 5 (accepted lines and quotes are real),
    6 (`said` echoes verbatim), 7 (every SHA exists), 8 (history stays before the change),
    9 (ids cannot escape), 10, in-process part only (concurrent submits never lose Omens) and 11
    (redaction keeps line structure)
    - _Requirements: 8.1, 8.4, 9.2, 12.1, 12.4, 13.4, 14.3, 17.3, 7.1, 21.5.3, 21.5.4, 21.5.5, 21.5.6, 21.5.7, 21.5.8_
  - [x] 10.5 Root `package.json` `test:props:full`: also run `test/judgment-properties.test.ts`
    in the engine (and in the mcp-server once task 12.7 adds it). Build only
    - _Requirements: 21.5_
- [ ]* 11. Optional checkpoint: core engine done. The user runs these in PowerShell with Kiro
  closed: npm run build; npm test -w packages/engine; npm test -w packages/mcp-server;
  npm run test:props:full

- [x] 12. MCP tools
  - [x] 12.1 `tool-kit.ts`: `ToolDef.cancelledMessage`, `mapError(error, cancelled)`;
    `summary/untrusted.ts`: the one wider label wording. Update the existing tests that assert
    the old wording (`test/untrusted.test.ts` and any others a grep finds); rerun
    `test/server.test.ts` and `test/cancel.test.ts`
    - _Requirements: 17.5, 19.1_
  - [x] 12.2 `judgment-slot.ts` (per-Repo slot keyed by `canonicalRoot`) and `server.ts`
    (abort Judgments when stdin closes; `summoningRunning`). Add `test/judgment-slot.test.ts`
    with ONE core test: a second new Judgment for the same Repo is refused while the first runs
    - _Requirements: 18.1, 18.2, 18.3, 18.6_
  - [ ]* 12.2a Optional: extra coverage, can be done later. Extend `test/judgment-slot.test.ts`:
    release after success, error and abort, another Repo is free, abort when stdin closes
    - _Requirements: 18.1, 18.2, 18.3, 18.6_
  - [x] 12.3 `tools/judge.ts`: input schema, handler checks (`pr` exactly one of `number`/`url`,
    `target` required without `judgmentId`, `page > 1` needs `judgmentId`, path rules), slot
    for new Judgments only, progress messages, Readable summary, annotations, the page safety
    net in `budget.ts`. Add `test/judge.test.ts` with ONE core test: `judge` for an
    `uncommitted` Target through the in-memory client returns page 1 and a `judgmentId`
    - _Requirements: 5.1, 5.2, 5.3, 5.7, 5.8, 5.9, 18.1, 18.4, 18.7, 19.1, 19.2, 21.4_
  - [ ]* 12.3a Optional: extra coverage, can be done later. Extend `test/judge.test.ts`: success
    per Target group, validation, later pages, cancellation, busy for the same Repo and free for
    another and during a Summoning, progress, No LLM
    - _Requirements: 5.1, 5.2, 5.3, 5.7, 5.8, 5.9, 18.1, 18.4, 18.7, 19.1, 19.2, 21.4_
  - [x] 12.4 `tools/submit-omens.ts`: `omenWire` loose item schema, `summary`,
    `shapeSubmitResult`, Readable summary, annotations. Add `test/submit-omens.test.ts` with ONE
    core test: valid Omens are accepted through the in-memory client. Update `test/budget.test.ts`
    only where an existing assertion would break
    - _Requirements: 11.1, 11.2, 11.4, 11.5, 11.8, 15.3, 21.4_
  - [ ]* 12.4a Optional: extra coverage, can be done later. Extend `test/submit-omens.test.ts`
    (tools/list shows all ten Omen fields; a string item, a wrong-typed field and an unknown key
    are per-Omen rejections, never tool errors; over-budget prompt blocks omitted with a note)
    and `test/budget.test.ts`
    - _Requirements: 11.1, 11.2, 11.4, 11.5, 11.8, 15.3, 21.4_
  - [x] 12.5 `tools/judgment-report.ts` and `shapeVerdict`. Add `test/judgment-report.test.ts`
    with ONE core test: `judgment_report` returns the verdict saved by `submit_omens`. Update
    `test/budget.test.ts` only where an existing assertion would break
    - _Requirements: 14.1, 14.4, 14.5, 14.6, 14.7, 21.4_
  - [ ]* 12.5a Optional: extra coverage, can be done later. Extend
    `test/judgment-report.test.ts` (no verdict, stale head, over-budget shaping) and
    `test/budget.test.ts`
    - _Requirements: 14.1, 14.4, 14.5, 14.6, 14.7, 21.4_
  - [x] 12.6 `instructions.ts` (Judgment sentence, under 1,500 characters), `guides.ts`
    (`review-changes` → `judgment`), `skills/judgment/SKILL.md` (Requirement 16.3, including the
    known secret gap). Update `test/hades-guide.test.ts` and `test/server.test.ts` where existing
    assertions need it, with ONE core test: `hades_guide` returns the `judgment` guide
    - _Requirements: 15.3, 16.1, 16.2, 16.3, 16.4, 17.4_
  - [ ]* 12.6a Optional: extra coverage, can be done later. Extend `test/stdio.test.ts` to list
    the three new tools; guide and instructions wording and length checks
    - _Requirements: 15.3, 16.1, 16.2, 16.3, 16.4, 17.4_
  - [x] 12.7 `test/judgment-properties.test.ts` (mcp-server): a Secret-file marker never appears
    in any `judge`, `submit_omens` or `judgment_report` result or progress message; extend
    `test/secrets.test.ts` with fake Secrets forced into a Judgment error
    - _Requirements: 17.1, 17.2, 21.4_
- [ ]* 13. Optional checkpoint: MCP tools done. The user runs these in PowerShell with Kiro
  closed: npm run build; npm test -w packages/engine; npm test -w packages/mcp-server;
  npm run test:props:full

- [x] 14. Check script
  - [x] 14.1 `scripts/judgment-check.ts` and root `npm run judgment-check`: `--pr`, `--pr-host`,
    `--range`; throwaway `--no-hardlinks` clone in the OS temp directory with the planted
    changes; snapshots of the clone and `E:\demo\dayjs` (HEAD, status, `.git/index` hash and mtime, a full `.git` listing of names, sizes and mtimes, worktree list; the same sharedindex allowance as property 1); the scripted Omens; the marker search;
    `finally` cleanup of the clone and its Repo folder; `diffSource` checks and the summary of
    which pull-request paths ran. Pure helpers (Omen script builder, snapshot compare) in a
    small module with `scripts/judgment-check.test.ts` holding ONE core test (the Omen script
    builder, and a snapshot compare that reports no change on a fixture repo), run against a
    fixture repo, never against `E:\demo` or the real `~/.hades`. The script itself is not run
    in this task. Ends with `npm run build` plus `scripts/judgment-check.test.ts` only
    - _Requirements: 22.1, 22.2, 22.3, 22.4, 22.5, 22.6_
  - [ ]* 14.1a Optional: extra coverage, can be done later. Extend
    `scripts/judgment-check.test.ts`: the snapshot compare reports each kind of change, the
    sharedindex allowance, the marker search
    - _Requirements: 22.2, 22.5_
- [x] 15. Docs
  - [x] 15.1 Root `README.md`: Tools table with the three Judgment tools, how to run a
    Judgment, the Targets, Lockfile handling, suggested fixes shown never applied, nothing
    posted, the known secret gap, and the Built / In this build, not built yet / Later status
    - _Requirements: 15.3, 17.4, 20.1.1, 20.3_
  - [x] 15.2 `AGENTS.md`: Features status, the Review table rows (uncommitted, staged, commit,
    range, branch, unpushed, pushed, pull request), and the tools line (`review(scope, target?)`
    and `review_pr(ref)` replaced by `judge`, `submit_omens`, `judgment_report`); Cerberus stays
    the only package that writes to a git host. `.kiro/steering/product.md`: Judgment status and
    its Targets. Change nothing else in those files
    - _Requirements: 20.1.2, 20.1.3, 20.2, 20.3_

- [ ] 16. Checkpoint: MCP tools, check script and docs done, before the real-repo check. The
  user runs these in PowerShell with Kiro closed: npm run build; npm test -w packages/engine;
  npm test -w packages/mcp-server; npm run test:props:full. This checkpoint must pass before
  task 17

- [ ] 17. Real-repo check on dayjs (the user runs it)
  - [ ] 17.1 The user backs up `~/.hades` to a folder outside the repo, picks a merged dayjs pull
    request whose head commit is in `E:\demo\dayjs` (`--pr`) and, if the token budget allows, one
    whose head is not local (`--pr-host`), then runs
    `npm run judgment-check -- --pr <n> [--pr-host <m>]` in PowerShell
    - _Requirements: 22.1, 22.2, 22.3, 22.4, 22.5, 22.6_
  - [ ] 17.2 Record the results in `.kiro/specs/judgment/real-repo-check.md`: dayjs HEAD, token
    yes or no (never the value), PR numbers and which diff paths ran (`local`, `host`, or `host
    skipped` with the reason), per Judgment the file and page counts, history files and host
    requests used, accepted and rejected Omens by code, warnings, durations, the before-and-after
    comparisons, the marker result, and that the clone was deleted. GitHub Enterprise is covered
    by recorded fixtures only
    - _Requirements: 22.7, 22.8_
  - [ ] 17.3 The user makes one `judge` call and one `submit_omens` call from Kiro IDE or Kiro CLI
    through the project `.kiro/settings/mcp.json`, and adds the results to
    `real-repo-check.md`: whether the Host shows the `omens` item fields, follows the
    `judgment` guide, and fixes and resubmits rejected Omens
    - _Requirements: 11.1, 11.5, 16.1, 16.3_
- [ ] 18. Checkpoint: after the real-repo check. IF task 17 changed any code, THEN the user runs
  these in PowerShell with Kiro closed: npm run build; npm test -w packages/engine; npm test -w packages/mcp-server; npm run test:props:full.
  Otherwise this checkpoint is the user's review of `real-repo-check.md`

## Task Dependency Graph
```json
{
  "waves": [
    { "id": 0, "tasks": ["1"] },
    { "id": 1, "tasks": ["2"] },
    { "id": 2, "tasks": ["3"] },
    { "id": 3, "tasks": ["4"] },
    { "id": 4, "tasks": ["5"] },
    { "id": 5, "tasks": ["6"] },
    { "id": 6, "tasks": ["7"] },
    { "id": 7, "tasks": ["8"] },
    { "id": 8, "tasks": ["9"] },
    { "id": 9, "tasks": ["10"] },
    { "id": 10, "tasks": ["11"] },
    { "id": 11, "tasks": ["12"] },
    { "id": 12, "tasks": ["13"] },
    { "id": 13, "tasks": ["14"] },
    { "id": 14, "tasks": ["15"] },
    { "id": 15, "tasks": ["16"] },
    { "id": 16, "tasks": ["17"] },
    { "id": 17, "tasks": ["18"] }
  ]
}
```
An arrow means "must finish before". Checkpoints 2, 16 and 18 are required; 11 and 13 are optional and
block nothing.
```mermaid
flowchart TD
  T1[1 Spike] --> C2[2 Checkpoint: spike approved]
  C2 --> T3[3 Foundation]
  T3 --> T4[4 Engine changes outside review]
  T4 --> T5[5 Reading and cleaning the diff]
  T5 --> T6[6 Targets]
  T6 --> T7[7 Context and history]
  T7 --> T8[8 Pages, Stored briefs, judge]
  T8 --> T9[9 Omens and verdicts]
  T9 --> T10[10 Engine property tests]
  T10 -.-> C11[11 Optional checkpoint: core engine]
  T10 --> T12[12 MCP tools]
  T12 -.-> C13[13 Optional checkpoint: MCP tools]
  T12 --> T14[14 Check script]
  T14 --> T15[15 Docs]
  T15 --> C16[16 Checkpoint: before the real-repo check]
  C16 --> T17[17 Real-repo check on dayjs]
  T17 --> C18[18 Final checkpoint]
```
| Task | Blocked by | Notes |
| --- | --- | --- |
| 1 Spike | none | |
| 2 Checkpoint: spike | 1 | The user approves before task 3 |
| 3 Foundation | 2 | 3.2 needs 3.1; 3.3 is types only |
| 4 Engine changes outside `review/` | 3 | 4.1, 4.2 and 4.3 are independent of each other |
| 5 Reading and cleaning the diff | 3, 4 | 5.4 uses the parser from 5.1 |
| 6 Targets | 5 | 6.3 uses `readDiff` and `readTree` from 6.1 |
| 7 Context and history | 5, 6 | 7.2 uses `SharedHostBudget` from 4.2 |
| 8 Pages, Stored briefs, `judge` | 4, 6, 7 | 8.3 needs 8.1 and 8.2 |
| 9 Omens and verdicts | 8 | 9.5 needs 9.2, 9.3 and 9.4; 9.6 comes last |
| 10 Engine property tests | 9 | 10.5 also lists the file that 12.7 adds |
| 11 Optional checkpoint | 10 | Blocks nothing |
| 12 MCP tools | 9, 10 | 12.3 to 12.5 need 12.1 and 12.2; 12.7 needs 12.3 to 12.5 |
| 13 Optional checkpoint | 12 | Blocks nothing |
| 14 Check script | 12 | The script is run only in task 17 |
| 15 Docs | 12 | 15.1 and 15.2 are independent |
| 16 Checkpoint before the real-repo check | 14, 15 | Required; the user runs the full suites |
| 17 Real-repo check | 16 | 17.1 and 17.3 are done by the user; 17.2 records the results |
| 18 Final checkpoint | 17 | Conditional on whether task 17 changed code |

## Notes
- Subtasks marked `*` are optional extra coverage and can be done later; they block nothing.
- Every functional task builds its feature in full and keeps one required core test, except where a
  task lists more required tests.
- Full suites run only at checkpoints, and the user runs them in PowerShell with Kiro closed.
- Host calls (17.1 and 17.3) are made by the user; they are kept to the listed prompts to save credits.
- Commits are authored by the repo owner only; no AI co-author or "generated by" lines.