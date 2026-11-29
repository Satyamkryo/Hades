# Implementation Plan: MCP Server

## Overview

This plan adds `packages/mcp-server`, a thin MCP server (official SDK, stdio) over the engine,
plus the small engine additions it needs. Work starts with a spike (SDK in-process, then Kiro
CLI and Kiro IDE as Hosts), then fixes the Windows abort-cleanup race in the engine, adds the
engine pieces, builds the Server and its tools, proves safety with tests and properties, then
registers the Server, writes the README and runs a real-repo check on dayjs. Background mode
is built only if the spike gate says so.

## Tasks

Each task ends with its tests passing (`npm test` at the root). Checkpoints must pass before
the next group starts. Paths are relative to `packages/mcp-server/` unless they start with
`engine:` (relative to `packages/engine/`) or at the repo root. Task 17 is gated: it is built
only if `spike.md` records **background mode = build**; otherwise it is marked skipped with
the reason.

- [x] 1. Spike: MCP SDK and Kiro Hosts
  - [x] 1.1 Scaffold the package just enough for the spike: `package.json`
    (`@hades/mcp-server`, `type: module`, Node ≥ 20, depends on `@hades/engine`), `tsconfig.json`
    extending `../../tsconfig.base.json`, `vitest.config.ts`. `npm install
    @modelcontextprotocol/sdk -w @hades/mcp-server` (current 1.x; zod 4 is already in the
    workspace)
  - [x] 1.2 `test/spike/sdk.test.ts` (throwaway server, in-memory client): strict zod object as
    `inputSchema`; unknown field → `isError` result; `outputSchema` + `structuredContent`;
    progress received via `onprogress`; client abort fires `extra.signal`;
    `resetTimeoutOnProgress` with a 1 s client timeout on a 3 s tool. Confirm the import paths
    in the design
    - _Requirements: 1.1_
  - [x] 1.3 `spike/host-probe.mjs` (plain JS, not shipped): `probe_wait({ seconds, progress })`
    with stderr timestamps, `probe_env()` returning `expanded | literal | empty | missing` for
    `HADES_PROBE_VAR`, `HADES_PROBE_UNSET`, `HADES_PROBE_INHERIT` (never values). Add a
    temporary `hades-probe` entry to the root `.kiro/settings/mcp.json`
    - _Requirements: 1.2, 1.3_
  - [x] 1.4 Host runs, minimal credits: in Kiro CLI and in Kiro IDE, one prompt per call naming
    the tool and arguments exactly: `probe_wait` 150 s with progress, 150 s without progress,
    `probe_env`. Check the Kiro docs first and cite the pages. Run `probe_wait` 600 s with
    progress only on a Host where the gate is still unclear. Take timings from the probe's
    stderr log, not the Host AI's reply. Try other reference forms named in the docs only if
    `${VAR}` is not expanded. Remove the `hades-probe` entry afterwards
    - _Requirements: 1.2, 1.3_
  - [x] 1.5 Write `.kiro/specs/mcp-server/spike.md`: Node, npm, SDK, zod, Kiro CLI and Kiro IDE
    versions; import paths; each check's result; per Host: tool-call limit, its setting,
    whether progress resets it; env-var syntax expanded, behaviour for unset references,
    whether the parent environment is inherited; whether the relative `args` path resolved;
    the gate decision **background mode = build | skip** with the reason and, if build, the
    measured limit for `HADES_MCP_WAIT_MS`. IF any check in 1.2 fails, record the error and
    STOP for a decision
    - _Requirements: 1.4, 1.5, 1.6, 17.4_

- [x] 2. Checkpoint: spike recorded in `spike.md` and approved before task 3

- [x] 3. Prerequisite: verify the Windows abort-cleanup race is gone
  (it is fixed separately before this spec starts; this task must pass before any
  cancellation task: 11 and 17)
  - [x] 3.1 Verify: run the full engine suite 10 times in a row on Windows and after each run
    list leftover `hades-summon-*` folders in the OS temp dir and entries in
    `git worktree list` of the fixture repos. Record the runs and results in a
    "Abort-cleanup race" section of `.kiro/specs/mcp-server/spike.md`. IF there are no
    leftovers, record that and mark 3.2 as not needed
  - [x] 3.2 Only if 3.1 still finds a leftover: record which abort test and phase left it, find
    the root cause and fix it in the engine without weakening any safety gate (no recursive
    delete through a link, process tree killed before removal). Record cause and fix in the
    same `spike.md` section, then rerun 3.1
  - [x] 3.3 Regression test (done either way) in `engine:test/abort.test.ts`: abort at each
    phase while CPU load is generated in parallel, repeated `HADES_PROPERTY_RUNS` times;
    worktree gone and run rejected with `HadesAbortError` every time. Then
    `npm run test:props:full` passes
    - _Requirements: 9.2, 16.3_

- [x] 4. Engine: Secret files and the Summoning preview
  - [x] 4.1 `engine:src/classify/files.ts`: `makeSecretFileMatcher()` (last segment,
    case-insensitive, the six patterns, `dot: true`); tests for each pattern, upper case,
    backslashes, near misses (`env.ts`, `my.env.example` miss; `.env.example` hit).
    `engine:src/classify/secret-hunks.ts`: `omitSecretHunks` with unit tests (quoted paths,
    either side of a rename, text before the first header, no headers)
    - _Requirements: 4.8, 11.3, 15.4_
  - [x] 4.2 Secret-file content never leaves the engine: apply `omitSecretHunks` in
    `diffSummary` (before the cut), in `ask/git-reads.ts` before excerpts are cut or cached,
    and defensively in `echoUserPrompt`; bump the read-cache key (`v: 2`) and
    `ECHO_PROMPT_VERSION` to 2. Tests with a capturing `createFakeLlm` on a fixture whose
    `.env` and `server.pem` hold a random marker: Summoning confirmation prompts, `askHistory`
    echo prompts (history includes a rename from `.env`), `HistoryCommit.diff` and the cache
    file contain no marker; existing engine tests pass (update only cache-key and
    prompt-version expectations)
    - _Requirements: 15.4, 15.5, 15.6_
  - [x] 4.3 `engine:src/history/list-candidates.ts`: `listCandidates(repo, options?)` as in the
    design: strict options, empty repo, `scanCommits`, `selectCandidates`, one
    `git log --no-renames --name-only -z --format=%x1e%H` call for all files, classification
    into `wouldRevert` / `skippedTests` / `skippedNonCode`, `existingCommits` check.
    `list-candidates.test.ts`: message and diff-review modes, rename shown as delete + add,
    path with spaces and unicode, git call count (3 calls regardless of commit count), no
    worktree and no file written
    - _Requirements: 5.2, 5.3, 5.4, 5.5, 5.7, 5.8_

- [x] 5. Engine: choosing fixes, LLM fallback and progress
  - [x] 5.1 `engine:src/history/choose.ts`: `resolveShas(commits, shas)` (pure): prefix match,
    exactly one match, dedupe by full SHA, scan order; unit tests for unknown, ambiguous,
    duplicate forms, mixed case
    - _Requirements: 7.2_
  - [x] 5.2 `ResurrectOptions.shas` (1–50, hex 7–40, lower-cased) in `engine:src/config.ts`;
    `UnderworldReport.confirmation`; `chooseLlm` (deps.llm, all set, all blank, partly set →
    warning). In `resurrect`: host path (`HadesConfigError` naming bad SHAs before any
    worktree; skip LLM; summon even when `selectCandidates` found none), rules path
    (message-rule Candidates, diff-review-only skipped with one warning, `unchecked`),
    `no-tests` uses the same choice. Update existing tests that expected "Missing LLM
    environment variable(s)"; add tests for each path and `confirmation`
    - _Requirements: 7.1, 7.2, 7.3, 7.4, 7.5, 7.7_
  - [x] 5.3 LLM failure fallback: `confirmCandidates` `fallback` option (default off) as in the
    design: per-Candidate error → rules decision with `not checked: LLM failed (<reason>)`;
    auth error or "LLM unreachable" → stop LLM calls and decide the rest by rules;
    `llmAnswered`, `fallbackWarning`. `resurrect` uses it, pushes the redacted warning and
    sets `confirmation`. Tests with the fake LLM for 401, network error, timeout, invalid
    JSON, and a mix of answered and failed; key never in warnings or errors; existing
    `confirm-loop` tests without `fallback` pass unchanged
    - _Requirements: 7.6_
  - [x] 5.4 `ResurrectDeps.onProgress` with the `ProgressEvent` union; events at scan,
    baseline, choose, each summon start/done, done; listener errors ignored; events carry no
    message text or test output. Tests for order, totals and a throwing listener
    - _Requirements: 8.1, 8.3, 8.4_

- [x] 6. Engine: report store and exports
  - [x] 6.1 `engine:src/report/store.ts`: move `reportPath` from `scripts/summon-format.ts`
    (re-exported there); `saveReport` with temp file + rename; `scripts/summon.ts` uses it.
    Tests: path outside the repo, refusal inside it, atomic write (no partial file visible)
    - _Requirements: 6.5, 6.9_
  - [x] 6.2 Extract `findNewestReport(repoRoot, hadesHome, schema)` from `readEscapedSouls`;
    existing `haunted-escaped.test.ts` passes unmodified
    - _Requirements: 10.2_
  - [x] 6.3 `readLatestReport(repo, { hadesHome? })`: report schema (passthrough,
    `confirmation` optional), SHA verification with one `cat-file --batch-check`, dropped
    items counted in a warning, `found`, `savedAt`, `ageMs`, `baseIsHead`. Tests: no reports
    dir, other repo's report, invalid file skipped, rewritten history drops SHAs, old report
    without `confirmation`
    - _Requirements: 10.2, 10.3, 10.4, 10.5, 10.6_
  - [x] 6.4 Export from `engine:src/index.ts`: `makeSecretFileMatcher`, `listCandidates` and
    types, `ProgressEvent`, `saveReport`, `readLatestReport`, `LatestReport`, `validateRepo`,
    `redact`, `omitSecretHunks`
    - _Requirements: 5.2, 10.2, 15.2_

- [x] 7. Checkpoint: engine additions complete; full engine suite and
  `npm run test:props:full` pass; no change to other engine behaviour

- [x] 8. Server foundation
  - [x] 8.1 Package setup: `build` script (`tsc` + `scripts/copy-skills.mjs`), `bin` not needed;
    `vitest.config.ts` aliasing `@hades/engine` to `../engine/src/index.ts`,
    `fileParallelism: false`, `test/setup.ts` with the leaked-temp check;
    `test/helpers/client.ts` (`connect(deps)` over an in-memory pair) and env helpers that
    remove `HADES_LLM_*` and `GITHUB_TOKEN` per test
    - _Requirements: 2.1, 16.3, 19.1, 19.4_
  - [x] 8.2 `src/log.ts`, `src/env.ts` (`cleanEnv` for unexpanded `${VAR}` values, `secrets`),
    `src/redact.ts` (`redactDeep`); `test/stdout-scan.test.ts` failing on
    `console.log|console.info|process.stdout.write` in `src/`
    - _Requirements: 2.3, 15.1, 15.2_
  - [x] 8.3 `src/summary/untrusted.ts` (`UNTRUSTED_LABEL`, `quote`), `src/budget.ts`
    (`capHead`, `capTail`, `jsonBytes`, `shapeHistory`, `shapeReport`; `shapeHistory` re-applies
    the engine's `omitSecretHunks`) with unit tests: surrogate pairs, tail kept for test
    output, every shaping step and the N in the note
    - _Requirements: 4.7, 4.8, 4.9, 6.11, 11.4, 11.5, 11.6_
  - [x] 8.4 `src/tool-kit.ts` (`defineTool`, `mapError`, `BusyError`), `src/instructions.ts`,
    `src/server.ts` (`createHadesServer`). Tests: instructions sent on initialize and under
    1,500 chars; each `mapError` branch; a thrown non-Error; next call works after an error;
    output redacted
    - _Requirements: 2.5, 3.1, 3.2, 3.3, 4.1, 4.2, 4.3, 14.1, 14.3_

- [x] 9. Read-only tools
  - [x] 9.1 `src/tools/summon.ts`: schema, annotations, description, summary (diff-review note,
    untrusted label). Tests: success, empty repo, diff-review mode, invalid input (missing,
    wrong type, unknown field), No LLM
    - _Requirements: 4.4, 4.5, 4.6, 5.1, 5.6, 7.9_
  - [x] 9.2 `src/tools/rank-haunted.ts` and `src/tools/resurrection-report.ts` (with
    `shapeReport`; no slot state yet). Tests: success, empty repo, with and without a saved
    report, report from another repo ignored, invalid input
    - _Requirements: 10.1, 10.5, 10.6, 12.1, 12.2, 12.3_
  - [x] 9.3 `src/tools/ask-history.ts`: input checks in the schema (absolute, `..`, Secret
    file), `excerptChars: 2048`, `shapeHistory`, summary. Tests: file, lines, symbol; each
    rejection with the engine not called; rename from `.env` shows "secret file omitted";
    with an injected capturing fake LLM, no echo prompt contains the Secret-file marker;
    40-commit fixture (30 with diffs, 10 `summaryOnly`); over-60 KB fixture; No LLM;
    `github: null`
    - _Requirements: 11.1–11.9_
  - [x] 9.4 `src/guides.ts`, `src/tools/hades-guide.ts`, `scripts/copy-skills.mjs`. Tests:
    each known name with a file in a temp skills dir; known name without a file; unknown
    name; `../x`, `__proto__`, `constructor` treated as unknown; build with no `skills/`
    folder succeeds and creates an empty `dist/skills`
    - _Requirements: 13.1–13.7_

- [x] 10. `resurrect`
  - [x] 10.1 `src/run-slot.ts` and `src/progress.ts`. Unit tests: busy error, release after
    settle, progress counter increasing, no notifications without a token, send failure
    ignored, messages contain no test output
    - _Requirements: 6.10, 8.1, 8.2, 8.3, 8.4_
  - [x] 10.2 `src/tools/resurrect.ts`: schema (`limit`, `shas`), default limit rule, engine
    call with slot signal and progress sink, `saveReport` then `shapeReport`, summary
    (counts, Escaped souls, how fixes were chosen, untrusted label, The Underworld report
    path). Tests: rules, host and LLM paths (LLM path: captured confirmation prompts contain
    no Secret-file marker); unknown/ambiguous `shas`; default limit 5;
    `shas` without `limit`; `baseline-failed`; `no-tests`; `saveReport` failure →
    `reportPath: null`; busy; progress sequence; LLM fallback cases; 10 KB test output keeps
    the tail; over-60 KB result sets `excerptOmitted` from the end while the saved report
    keeps full excerpts; `resurrection_report` reads the saved report
    - _Requirements: 6.1–6.11, 7.1–7.8, 8.1–8.4_

- [x] 11. Cancellation (requires task 3)
  - [x] 11.1 Link the request signal to the slot; on cancel the engine aborts, the slot frees
    after cleanup, no report is saved, one stderr line with any cleanup warning. Tests with
    the slow-test fixture: client abort mid-test-run and mid-baseline; no `hades-summon-*`
    folder or worktree entry left; next `resurrect` works; repeated `HADES_PROPERTY_RUNS`
    times
    - _Requirements: 9.1–9.6_
  - [x] 11.2 `src/index.ts`: stdio transport, `cleanEnv`, process-level handlers, shutdown on
    stdin close and signals (abort, wait ≤ 30 s, exit 0). Test: closing the transport during a
    run leaves no worktree
    - _Requirements: 2.2, 2.6, 14.2_

- [x] 12. Entry point and safety tests
  - [x] 12.1 `test/stdio.test.ts` against built `dist/index.js` (temp `HOME`/`USERPROFILE`):
    list tools with the right annotations, `hades_guide`, a small `resurrect`; every stdout
    line is valid JSON-RPC; skipped with a message if `dist/` is missing
    - _Requirements: 2.2, 2.3, 2.4, 4.5, 19.5_
  - [x] 12.2 `test/secrets.test.ts`: fake Secrets forced into a `HadesConfigError`, a git
    error and a progress message; capture stderr; no result, notification or log line
    contains them
    - _Requirements: 15.2, 15.3_
  - [x] 12.3 `test/properties.test.ts`: P1 working tree unchanged (including a cancelled
    `resurrect`), P2 only real SHAs, P6 no Secret-file content in any Tool result or captured LLM prompt (conditions as in the design),
    P7 Output budget; pure P3, P4, P5 at 100 runs. Extend root `test:props:full` to run this
    file with 20 runs
    - _Requirements: 16.1, 16.2, 19.2, 19.7_

- [x] 13. Checkpoint: core complete. Root `npm run build`, `npm test` and
  `npm run test:props:full` pass; no leftover temp folders

- [x] 14. Registration and README
  - [x] 14.1 Root `.kiro/settings/mcp.json`: `hades` entry in the form verified by the spike
    (reference syntax, or no `env` block if the environment is inherited; relative or
    workaround path); no values; no `autoApprove`
    - _Requirements: 17.1, 17.2, 17.3, 17.4_
  - [x] 14.2 Root `README.md`: what Hades is (the review and testing suite described in
    `AGENTS.md`: Judgment, Summoning, Warding, Phantom, Cerberus, The Archive), safety promises,
    requirements, build and test, tools table, project and global registration, optional
    variables, long Summonings (the verified timeout setting, `limit`, cancelling; background
    mode only if built), status: a "Built" list (only what works today) and a "Planned" list
    for everything else, never describing unbuilt features as available. No other doc files
    - _Requirements: 8.5, 18.1–18.4_

- [x] 15. Real-repo check on dayjs
  - [x] 15.1 `scripts/mcp-check.ts` and `npm run mcp-check`: spawn the built Server with
    `HADES_LLM_*` removed, call every tool on `E:\demo\dayjs` (`resurrect` with a small
    `--limit`, then one cancelled after 20 s), print each summary and duration, compare
    `git worktree list` and `git status --porcelain` before and after
    - _Requirements: 20.1, 20.2_
  - [x] 15.2 From Kiro CLI or Kiro IDE through the project `mcp.json`: call `summon` and
    `ask_history` once each (one prompt each, to save credits). Record everything in
    `.kiro/specs/mcp-server/real-repo-check.md`
    - _Requirements: 17.4, 20.3, 20.4_

- [x] 16. Checkpoint: real-repo check recorded and reviewed

- [~] 17. Gated: background mode (only if `spike.md` says **build**) - SKIPPED: spike.md: background mode = SKIP (no tool-call limit up to 600 s in either Kiro host)
  - [ ] 17.1 `HADES_MCP_WAIT_MS` (default from `spike.md`); `resurrect` early return
    `{ running: true }` with the request signal unlinked and progress stopped; the run
    continues under the slot and saves its report when done; failures stored and logged
    - _Requirements: 21.1, 21.2, 21.3, 21.5_
  - [ ] 17.2 `resurrection_report` shows "Summoning in progress" with the latest progress
    and the older saved report; shows a stored failure until the next run
    - _Requirements: 10.7, 21.6_
  - [ ] 17.3 `src/tools/cancel-summoning.ts`; shutdown aborts a background run
    - _Requirements: 21.4, 21.7_
  - [ ] 17.4 Tests with a small `HADES_MCP_WAIT_MS`: early return, report saved after finish,
    report tool while running and after, cancel via `cancel_summoning`, one-at-a-time, no
    leftover worktree; README section on background mode
    - _Requirements: 21.8, 18.3_

- [x] 18. Final checkpoint: all tasks done or recorded as skipped; root build, tests and
  `test:props:full` pass
- [x] 19. Review follow-ups (code review findings after the final checkpoint)
  - [x] 19.1 Progress: `total = 4 + 2 * fixes` (every emitted event) in `src/progress.ts`; tests
    in `test/run-slot.test.ts` and `test/resurrect.test.ts` check that `progress` reaches
    `total` and never exceeds it (Requirement 8.1)
  - [x] 19.2 `shapeHistory` fallback: trim blame ranges, then bound warnings, count the
    omissions in `truncated` and a warning, size check includes the metadata
    (Requirement 11.5); tests in `test/budget.test.ts`
  - [x] 19.3 `shapeReport` fallback: shorten long fields, then drop entries and unguarded
    fixes from the end, say what was left out in `note`; keep a 2 KB reserve; `resurrect` no
    longer repeats the report's warnings (Requirement 6.11); tests in `test/budget.test.ts`
  - [x] 19.4 Known gap recorded in `design.md`: secret values printed in test output are not
    redacted yet; the shared secret-redaction helper is a requirement of the Warding spec
    (see `.kiro/steering/tech.md`), which also hooks Summoning test output
## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1"] },
    { "id": 1, "tasks": ["2"] },
    { "id": 2, "tasks": ["3", "4"] },
    { "id": 3, "tasks": ["5"] },
    { "id": 4, "tasks": ["6"] },
    { "id": 5, "tasks": ["7"] },
    { "id": 6, "tasks": ["8"] },
    { "id": 7, "tasks": ["9"] },
    { "id": 8, "tasks": ["10"] },
    { "id": 9, "tasks": ["11"] },
    { "id": 10, "tasks": ["12"] },
    { "id": 11, "tasks": ["13"] },
    { "id": 12, "tasks": ["14"] },
    { "id": 13, "tasks": ["15"] },
    { "id": 14, "tasks": ["16"] },
    { "id": 15, "tasks": ["17"] },
    { "id": 16, "tasks": ["18"] }
  ]
}
```

An arrow means "must finish before". Checkpoints (2, 7, 13, 16, 18) are tasks too. Tasks in the
same wave have no dependency on each other.

```mermaid
flowchart TD
  T1[1 Spike] --> C2[2 Checkpoint: spike approved]
  C2 --> T3[3 Abort-cleanup race verified]
  C2 --> T4[4 Secret files and preview]
  T4 --> T5[5 Choosing fixes, LLM fallback, progress]
  T5 --> T6[6 Report store and exports]
  T6 --> C7[7 Checkpoint: engine complete]
  C7 --> T8[8 Server foundation]
  T8 --> T9[9 Read-only tools]
  T9 --> T10[10 resurrect]
  T10 --> T11[11 Cancellation]
  T3 --> T11
  T11 --> T12[12 Entry point and safety tests]
  T12 --> C13[13 Checkpoint: core complete]
  C13 --> T14[14 Registration and README]
  T14 --> T15[15 Real-repo check on dayjs]
  T15 --> C16[16 Checkpoint: real-repo check]
  C16 --> T17[17 Gated: background mode]
  T3 --> T17
  T11 --> T17
  T17 --> T18[18 Final checkpoint]
  C16 --> T18
```

| Task | Blocked by | Notes |
| --- | --- | --- |
| 1 Spike | none | |
| 2 Checkpoint | 1 | |
| 3 Abort-cleanup race | 2 | Blocks only 11 and 17; tasks 4 to 10 may run meanwhile |
| 4 Secret files and preview | 2 | |
| 5 Fixes, LLM fallback, progress | 4 | 5.2 needs 5.1; 5.3 needs 5.2 |
| 6 Report store and exports | 4, 5 | 6.3 needs 6.1 and 6.2; 6.4 comes last |
| 7 Checkpoint: engine complete | 6 | |
| 8 Server foundation | 7 | |
| 9 Read-only tools | 8 | 9.2 and 9.3 need 8.3 and 8.4 |
| 10 `resurrect` | 9 | Uses `saveReport` from 6.1 |
| 11 Cancellation | 3, 10 | Must not start until 3 passes |
| 12 Entry point and safety tests | 11 | 12.3 needs the cancellation from 11.1 |
| 13 Checkpoint: core complete | 12 | |
| 14 Registration and README | 13 | 14.2 background section waits for 17.4 if built |
| 15 Real-repo check | 14 | 15.2 needs `mcp.json` from 14.1 |
| 16 Checkpoint: real-repo check | 15 | |
| 17 Gated: background mode | 3, 11, 16 | Runs only if `spike.md` says **build**; otherwise marked skipped |
| 18 Final checkpoint | 16, 17 | 17 may be skipped with a recorded reason |

## Notes

- Each task ends with the root `npm test` passing. Task 13 is the core checkpoint.
- Task 3 blocks tasks 11 and 17. If 3.2 is needed, tasks 4 to 10 may continue meanwhile.
- Host calls (tasks 1.4 and 15.2) are kept to the listed prompts to save credits.
- Commits are authored by the repo owner only; no AI co-author or "generated by" lines.
