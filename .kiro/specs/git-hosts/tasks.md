# Implementation Plan: Git Hosts

## Overview

This plan moves the engine's GitHub code behind one read-only `GitHost` interface in
`packages/engine/src/hosts/` (GitHub adapter for github.com and Enterprise Server), adds PR
review comments as echo Sources, moves per-repo data to `~/.hades/<repo-id>/` with a report
migration, adds Test context and Suggested tests for escaped souls, skips Nothing-to-revert
Candidates, adds `HADES_GIT_PATH`, and creates `THIRD_PARTY_LICENSES`. Work starts with a
Windows spike, then a mechanical move-and-rename, then each behaviour, the MCP server, the
README, property tests, a core checkpoint and a real-repo check on dayjs.

## Tasks

Each task ends with `npm run build` at the root passing, plus the tests of the files and
packages it changed (`npx vitest run <files>` in the package). The full root `npm test` and
`npm run test:props:full` run only at checkpoints 14 and 16. Paths are
relative to `packages/engine/` unless they start at the repo root or `packages/`. Checkpoints
must pass before the next group starts. Tasks marked `*` are optional and are done only after
the real-repo check (task 15) has been reviewed.

- [x] 1. Spike: file moves and manual redirects on Windows, Node 24
  - [x] 1.1 `test/spike/hosts-spike.test.ts`, OS temp directory only: `link(a, b)` rejects
    with `EEXIST` when `b` exists and both files keep their bytes and mtimes; `link` then
    `unlink` keeps a fixed past mtime; the fallback `copyFile(..., COPYFILE_EXCL)` +
    `utimes` keeps it too
    - _Requirements: 1.1.1, 1.1.2_
  - [x] 1.2 Same file: a local `http` server answering `301` with `Location: /next`;
    `fetch(url, { redirect: "manual" })` resolves with status 301 and
    `headers.get("location") === "/next"`; server closed in `finally`
    - _Requirements: 1.1.3_
  - [x] 1.3 Write `.kiro/specs/git-hosts/spike.md`: Node version, each check, result. IF any
    check fails, record it and STOP for a decision (fallbacks: copy with `COPYFILE_EXCL`
    everywhere; `redirect: "error"`)
    - _Requirements: 1.2, 1.3_
- [x] 2. Checkpoint: spike passed and recorded in `spike.md`, approved before task 3
- [x] 3. Foundation
  - [x] 3.1 `src/git/binary.ts`: `gitBinary()` reads `HADES_GIT_PATH` once (blank → `git`;
    set → absolute and an existing file, else a memoised `HadesConfigError` naming the
    variable); `resetGitBinaryForTests()` (not exported from `index.ts`). `runGit` uses it.
    `scripts/history-check.ts` snapshot helper uses it. `git-binary.test.ts`: unset, valid,
    relative, missing, directory; every `runGit` call uses the binary (spy on `execFile`); a
    source scan finds no other `execFile`/`spawn` of git in `src/`
    - _Requirements: 15.1, 15.2, 15.3, 15.4, 15.5_
  - [x] 3.2 Child environments: `gitEnvironment` also strips `HADES_GITHUB_ENTERPRISE_TOKEN`;
    `summon/process.ts` `envWithoutLlmKey` renamed `testCommandEnv` and strips `GITHUB_TOKEN`
    and `HADES_GITHUB_ENTERPRISE_TOKEN` (case-insensitive on Windows). Extend
    `git-exec.test.ts` and `process.test.ts`
    - _Requirements: 5.8_
  - [x] 3.3 Move `runWithConcurrency` to `src/util/pool.ts` and `readFilesForCommits` to
    `src/history/commit-files.ts`, unchanged; update imports. Existing tests pass unchanged
  - [x] 3.4 `src/home/layout.ts`: `defaultHadesHome`, `repoFolder`, `cachePath`, `reportsDir`,
    `historyDir`, `legacyReportsDir`; `home-layout.test.ts` (paths, Windows case folding via
    `repoId`). Not wired in yet
    - _Requirements: 12.1_
  - [x] 3.5 Root `THIRD_PARTY_LICENSES` with the header, the entry format and "(none yet: no
    runner exists in this build)", as in the design
    - _Requirements: 16.1, 16.2, 16.3, 16.4_
- [x] 4. Move and rename (no behaviour change)
  - [x] 4.1 Move `src/github/*` to `src/hosts/` and rename `GhPull` → `HostPull` (add `kind:
    "pr"`), `GhIssue` → `HostIssue`, `GhResult` → `HostResult`, `GhReviewComment` →
    `HostReviewComment` (add `path`), `GithubClient` → `GitHost`; rename the test files
    (`hosts-remote`, `hosts-github`, `hosts-context`) and `test/helpers/fake-github.ts` →
    `fake-host.ts`; update every importer in the engine, scripts and `packages/mcp-server`.
    `src/github/` deleted; a grep finds no old name in either package. The engine and
    mcp-server test suites pass (the rename touches both)
    - _Requirements: 2.1, 2.2, 2.3_
- [x] 5. Hosts
  - [x] 5.1 `src/hosts/types.ts`: `HostKind`, `RemoteTarget`, `ParsedRemote`, `GitHost` bound
    to one target (`kind`, `name`, `host`, `project`, `commitPulls`, `reviewComments`,
    `issue`, `commitUrl`, `pullUrl`), no write method
    - _Requirements: 2.4, 2.5_
  - [x] 5.2 `src/hosts/config.ts`: `readHostSettings(env)` with github.com, the Enterprise
    entry from `HADES_GITHUB_API_URL` (https only, path required, no credentials, query or
    fragment; fixed warnings without the value; `github.com` / `api.github.com` treated as
    github.com with a warning), `tokenFor(host)` and `secrets()`. `hosts-config.test.ts`
    for every rule and the token per host (github.com never gets the Enterprise token and
    the reverse)
    - _Requirements: 4.1, 4.2, 4.3, 4.4, 4.5, 5.4_
  - [x] 5.3 `src/hosts/remote.ts`: `parseRemote(url, known)` (scp, `ssh://` with port,
    `https` and `http` with port, `.git`, trailing `/`, case-insensitive host, ports and
    credentials ignored, two-segment GitHub path rule in a per-kind table) and
    `readRemoteTarget(repo, known)`. `hosts-remote.test.ts`: every form, `http` remote still
    giving `https` API and web URLs, Enterprise, unknown host and scheme, malformed, Windows
    paths, wrong segment counts, credentials; pure property 1 (100 runs)
    - _Requirements: 3.1–3.9, 17.1.1, 17.3_
  - [x] 5.4 Record fixtures in `test/fixtures/github/`: unauthenticated `api.github.com`
    responses for dayjs (`commits/{sha}/pulls` with a merged PR, `issues/{n}`,
    `pulls/{n}/comments` with at least one comment) with their rate-limit headers; Enterprise
    variants with `html_url` rewritten to `https://ghe.example.test`; hand-written rate
    limit, 404, 422, same-origin 301 (renamed repo), cross-origin 302, 4-hop chain, invalid
    JSON, a review comment on `.env` and one with an empty body. No token is used or stored
    - _Requirements: 17.1.3_
  - [x] 5.5 `src/hosts/github.ts`: `createGithubHost(target, { token, timeoutMs, name,
    fetch? })` with the base URL from the target, GET only, `redirect: "manual"` loop
    (same origin only, at most 3 hops, token kept on that origin, errors name the status
    only), review comments with `path`, Secret-file and empty comments dropped, `commitUrl`
    and `pullUrl` from `webUrl`, messages with `name` and redacted. `hosts-github.test.ts`
    replays every fixture against both bases and asserts each request URL and which token it
    carried; property 5 (tokens stay on their host)
    - _Requirements: 5.1–5.7, 8.3, 17.1.3_
  - [x] 5.6 `src/hosts/create.ts`: `createHost(target, settings, { timeoutMs })`, the only
    kind-to-adapter map; `fake-host.ts` implements the new `GitHost` (with review comments and
    scripted answers). A grep test: `github.com` appears in `src/` only under `hosts/`, and
    nothing outside `hosts/` imports `hosts/github.ts`
    - _Requirements: 2.6, 5.6, 6.1_
- [x] 6. Context, review comments and echoes
  - [x] 6.1 `src/hosts/context.ts`: take a `GitHost`; scoped cache calls; warnings with
    `host.name`; rate-limit key `host-rate-limited-until:<host>`; pass 2 for review comments
    (last in the budget, one request per PR, `reviews:<n>` cache key, incomplete when
    unreached, counted in the summary warning). `hosts-context.test.ts`: budget position,
    shared PR fetched once, per-host rate limit, names in warnings
    - _Requirements: 6.2, 6.3, 6.4, 8.1, 8.2_
  - [x] 6.2 Echoes: `collectSources` takes the `GitHost` and adds up to 5 `review-<id>`
    Sources after the issues; `buildEchoes` uses `host.commitUrl`, removes its own URL
    helper, adds the host scope to `echoInputKey`; prompt text names review comments;
    `ECHO_PROMPT_VERSION = 3`, `RULE_ORDER_VERSION = 2`. Extend the echo tests: order, cap of
    5 in the prompt, rule order tries a review comment last, cached v2 echoes recomputed,
    Enterprise commit URLs
    - _Requirements: 5.6, 8.4, 8.5, 8.6, 8.7, 10.3, 17.1.6_
- [x] 7. Cache and `askHistory`
  - [x] 7.1 `src/cache/store.ts`: `SCHEMA_VERSION = 2`, table `host(host, project, key)`,
    `getHost`/`putHost` with a scope (and the null store); `openCache` at
    `cachePath(hadesHome, repoRoot)`; legacy `<repo-id>.db` never opened. `cache.test.ts`:
    v1 file rebuilt, two scopes never share a row, legacy file untouched
    - _Requirements: 10.1, 10.2, 10.4, 12.1, 12.3, 17.1.4_
  - [x] 7.2 `src/ask/options.ts` (`maxHostRequests` without a default, `hostTimeoutMs`,
    `hostTtlMs`; old names rejected), `src/ask/types.ts` (`host` field), `src/ask/ask-history.ts`
    (`readHostSettings`, `readRemoteTarget`, `createHost`, `deps.host`, budget 30 / 100 from
    the repo host's token, redaction with every Host token and the API key, config warnings).
    Update `git-call-budget.test.ts` (still at most 10) and the budget tests: no token, own
    token, only the other host's token, explicit value, 0
    - _Requirements: 7.1, 7.2, 7.3, 9.1–9.4, 17.1.5_
  - [x] 7.3 Extend `secrets.test.ts`: `GITHUB_TOKEN`, `HADES_GITHUB_ENTERPRISE_TOKEN`,
    `HADES_GITHUB_API_URL` with credentials and an `origin` with credentials never appear in
    the answer, warnings, errors, any cache row, or the git and test child environments
    - _Requirements: 3.7, 10.4, 17.5_
  - [x] 7.4 `src/index.ts`: export `GitHost`, `HostResult`, `HostPull`, `HostIssue`,
    `HostReviewComment`, `RemoteTarget`; no old names
    - _Requirements: 11.1_
- [x] 8. Hades home layout and report migration
  - [x] 8.1 `src/home/migrate.ts`: `migrateLegacyReports(hadesHome, repoRoot)` once per
    process per Repo; repo match as in `findNewestReport`; `link` + `unlink`, `EEXIST` with
    equal bytes removes the source, different bytes leave it; copy fallback for
    `EXDEV`/`EPERM`/`ENOTSUP`/`EINVAL`; `unlink` failure leaves both copies; warnings with
    file name and error code only. `home-migrate.test.ts`: moves keep mtimes, other repos
    untouched, equal and different destinations, a locked file (held open on Windows),
    invalid JSON, nothing deleted on any failure, legacy `.db` untouched, two concurrent
    calls
    - _Requirements: 12.4, 12.5, 12.6, 12.9, 12.10, 17.1.7_
  - [x] 8.2 `src/report/store.ts`: `reportPath`/`saveReport` write to the Repo folder;
    `findNewestReport` migrates first, reads the Repo folder and the legacy folder,
    de-duplicates by name (Repo folder wins); doc comments updated. `rankHaunted`,
    `readEscapedSouls` and `readLatestReport` use `defaultHadesHome()`. Update
    `report-store`, `report-latest` and `haunted-escaped` tests for the new layout and the
    legacy folder still being read
    - _Requirements: 12.1, 12.2, 12.8_
  - [x] 8.3 `scripts/history-path.ts` writes to `historyDir(hadesHome, repo)`;
    `history-path.test.ts` updated; `~/.hades/history/` left alone. Replace every remaining
    `join(homedir(), ".hades")` in the engine and scripts with `defaultHadesHome()`
    - _Requirements: 12.7_
- [x] 9. Nothing to revert
  - [x] 9.1 `listCandidates` adds `nothingToRevert`; `resurrect` reads the files of all
    commits in one call when there are Candidates and no host SHAs, removes Nothing-to-revert
    Candidates before the rules filter, the LLM loop and `limit`, adds one warning and
    `totals.skippedNothingToRevert` (optional in the read schema). Tests: marked in
    `list-candidates.test.ts`; skipped in the rules and LLM paths with the fake LLM never
    receiving those SHAs; host SHAs still labelled `lost` / `no source files to revert`; one
    extra git call
    - _Requirements: 14.1, 14.2, 14.3, 14.4, 17.1.8_
- [x] 10. Test context and Suggested tests
  - [x] 10.1 Report types `TestContext`, `SuggestedTest`, optional `testContext` and
    `suggestedTest` on `SummonEntry`; options `suggestTests` (default false) and
    `maxTestSuggestions` (1–50, default 5) in `config.ts`; export the types from `index.ts`
    - _Requirements: 13.1, 13.6_
  - [x] 10.2 `src/summon/test-context.ts`: one `git show` for all escaped SHAs, split by record
    and file, reverted files only, `omitSecretHunks`, cut to `excerptChars`; one `ls-tree` at
    the base for related tests (stem, same folder, nearby `test/`/`tests/`/`__tests__/`,
    Secret files excluded, ties by path, first 5); test command from the redacted options.
    `test-context.test.ts`: diff split with quoted paths, secret hunk omitted, ranking rules,
    exactly 2 git calls, none when nothing escaped
    - _Requirements: 13.1, 13.2, 17.1.9_
  - [x] 10.3 `src/summon/suggest-test.ts`: LLM chosen with `chooseLlm`, pool of 4, 60 s
    timeout with abort, nonce-marked untrusted-data prompt from Test context only, zod answer
    and path checks, one summary warning for failures, warning for `suggestTests` without an
    LLM; wired into `resurrect` after the summon loop. `suggest-test.test.ts` with a
    capturing fake LLM: valid answer stored with `added: false`, `verification: "not-run"`;
    absolute, `..`, non-test and Secret-file paths dropped; overlong code; timeout; 401;
    labels unchanged; no Secret-file marker in any prompt; the Repo's files and status
    unchanged
    - _Requirements: 13.3, 13.4, 13.5, 13.6, 13.7, 13.8, 17.1.9_
  - [x] 10.4 `scripts/summon-args.ts` adds `--suggest-tests`; `summon.ts` passes it and prints
    Test context and Suggested tests with "not added to the repo". Extend
    `summon-args.test.ts`
    - _Requirements: 13.9_
- [x] 11. MCP server (`packages/mcp-server`)
  - [x] 11.1 `env.ts`: watch `HADES_GITHUB_API_URL`, `HADES_GITHUB_ENTERPRISE_TOKEN` and
    `HADES_GIT_PATH`; `secrets()` adds `HADES_GITHUB_ENTERPRISE_TOKEN` only (the API URL and
    git path are not redacted). `ServerDeps.host`; `ask_history` passes `deps.host`, output
    field `host`, new description. `scripts/mcp-check.ts` env filter drops the Enterprise
    token. Update `env-redact`, `secrets`, `server` and `ask-history` tests
    - _Requirements: 11.2, 11.3, 11.4_
  - [x] 11.2 `summon` output `nothingToRevert` and summary marker; `resurrect` input
    `suggestTests`, entry fields `testContext` / `suggestedTest`, summary line "Hades shows
    suggested tests; it never adds them to your repo.", description with the new report
    location; `resurrection_report` same fields; `rank_haunted` and `resurrection_report`
    descriptions say they may tidy Hades's own storage under `~/.hades`, never the repo;
    `shapeReport` caps `fixDiff` and drops `suggestedTest.code` first when over budget
    (`codeOmitted`); guides that name `~/.hades/reports` updated. Extend the tool and budget
    tests
    - _Requirements: 11.6, 11.7, 11.8, 13.9_
  - [x] 11.3 Property P2: assert at least one generated run reaches an `escaped` entry with
    `testContext`, so its `sha` is checked; server tests use `host` everywhere
    - _Requirements: 11.5_
- [x] 12. README
  - [x] 12.1 Root `README.md`: `~/.hades/<repo-id>/` layout and the report move;
    `HADES_GITHUB_API_URL` (https, `/api/v3`), `HADES_GITHUB_ENTERPRISE_TOKEN` and
    `GITHUB_TOKEN` (one token per host), the 30 / 100 budget, `HADES_GIT_PATH`;
    `resurrect`'s `suggestTests` and "suggested tests are shown, never added"; tool table
    and safety promises updated. Status: Built gains GitHub Enterprise reads, review-comment
    echoes, Test context and unverified Suggested tests; engine verification of suggested
    tests stays "in this build, not built yet"; GitLab, Cerberus and the rest stay where they
    are. Also update `packages/engine/README.md` history-reader section for hosts, tokens and
    the cache location, and the built MCP tools line in `AGENTS.md` so it shows
    `resurrect(repo, limit?, shas?, suggestTests?)`
    - _Requirements: 11.9_
- [x] 13. Property tests
  - [x] 13.1 `history-properties.test.ts`: generator adds review comments to the fake host
    dataset (Secret-file paths, empty bodies, injection text, over 300 chars); property 2
    checks `review-comment` quotes against the dataset and that none comes from a dropped
    comment; property 4 uses `host.requests` and caps that cover the review pass
    - _Requirements: 17.2, 17.6_
  - [x] 13.2 `home-migrate.test.ts` property 4: generated legacy folders (this Repo, other
    repos, invalid, equal and different existing destinations); `(name, bytes)` multiset kept
    apart from removed exact duplicates, mtimes kept, other repos unchanged, newest Repo
    report found. `parsePropertyRuns`, temp Hades home
    - _Requirements: 17.4, 17.6_
- [x] 14. Checkpoint: core complete
  - `npm run build` with zero errors, `npm test` green, one pass of `npm run
    test:props:full`; all summoning-engine, history-reader and mcp-server tests still pass;
    no `hades-*` leftovers in the OS temp directory; `npx tsc --noEmit` passes for the engine and mcp-server test configs (fix the existing test type errors) and `npx tsc --noEmit` passes for the engine scripts config and `npx tsc --noEmit -p scripts` passes for the root `scripts/` folder (`scripts/tsconfig.json`)
- [x] 15. Real-repo check on dayjs
  - [x] 15.1 Back up `~/.hades` outside the repo; count legacy reports per repo; record dayjs
    and colord HEAD and `git status --porcelain=v2`
    - _Requirements: 18.2_
  - [x] 15.2 Run `npm run history-check -- E:\demo\dayjs <same file as the history-reader
    check>` with the host on, and `npm run mcp-check` (Nothing-to-revert counts)
    - _Requirements: 18.1.1, 18.1.2_
  - [x] 15.3 In a shell with a fresh `HADES_LLM_*` key: `npm run summon -- E:\demo\dayjs
    --test-command E:\demo\dayjs-tests.cmd --suggest-tests`. IF no Escaped soul results,
    record that and run the Suggested-test part on a generated fixture repo with a known
    escaped fix
    - _Requirements: 18.1.3_
  - [x] 15.4 Re-count reports (each original legacy dayjs and colord report in its Repo folder
    or still in the legacy folder; new reports from the Summon runs counted separately);
    confirm dayjs and colord HEAD and status unchanged.
    Record in `.kiro/specs/git-hosts/real-repo-check.md`: dayjs HEAD, token yes/no (never the
    value), host requests, echoes per Source kind, host warnings (a rate limit is recorded,
    not a failure), Nothing-to-revert counts, one Test context and Suggested test, migration
    counts, and that Enterprise is covered by fixtures only
    - _Requirements: 18.2, 18.3, 18.4, 18.5_
- [x] 16. Checkpoint: real-repo check recorded and reviewed before the optional task
  - `npm run build`, the full root `npm test` and one pass of `npm run test:props:full` again,
    after any fixes made during task 15
  - Result (run by the developer in PowerShell with Kiro closed, after all task 15 fixes):
    build clean; engine 78 files / 827 tests passed; mcp-server 17 files / 129 tests passed;
    `npm run test:props:full` (20 runs) engine 5/5 and mcp-server 7/7 passed. Real-repo
    results are in `real-repo-check.md`.
- [ ]* 17. Optional (gated): verify Suggested tests
  - [ ]* 17.1 `verifyTests` option (requires `suggestTests`); for each Suggested test, a
    temporary locked worktree at the base: write the test file there only, run the test
    command with the Summoning timeout and process-tree kill (must pass), reverse-apply the
    fix's source files and run again (must fail); `verification` becomes `verified`,
    `failed-at-head`, `passed-with-bug` or `lost` with a reason; worktree removed afterwards
    - _Requirements: 13.10_
  - [ ]* 17.2 Tests: each outcome on generated repos; working tree unchanged (existing
    property helper); no test file outside the temp worktree; timeout kills the tree; MCP
    `resurrect` accepts `verifyTests`; README status moves verification to Built
    - _Requirements: 13.10, 11.9_
- [x] 18. Review follow-ups
  - [x] 18.1 `src/home/migrate.ts` copy fallback: `copyFile(src, dst, COPYFILE_EXCL)` instead of
    a temp file plus a second `link`, which failed the same way on file systems with no hard
    links; `EEXIST` handling kept; `src` removed only after `dst` is verified; a `dst` this
    call created is removed on failure. `home-migrate.test.ts`: every `link` fails, an
    existing different `dst`, and a failing `copyFile`
    - _Requirements: 12.5_
  - [x] 18.2 `src/report/store.ts` `findNewestReport`: a same-name legacy report is dropped
    only when its bytes equal the Repo folder copy; different bytes stay listed before the
    newest-50 selection. Test: the reader finds a newer different-bytes legacy report
    - _Requirements: 12.8_

## Notes

- Record the spike result and obtain approval at task 2 before continuing.
- Task 4 is a pure move and rename; behaviour changes start in task 5.
- Each task ends with the root `npm run build` passing and the tests of the changed files and
  packages green. The full root `npm test` and `npm run test:props:full` run only at
  checkpoints 14 and 16. Task 14 is the core checkpoint.
- No script (`history-check`, `summon`, `mcp-check`) may run against the real `~/.hades`
  before task 15.1's backup. During development, scripts run with a temp Hades home: set
  `HOME` and `USERPROFILE` to a temp folder for that command. Generated tests always use a
  temp Hades home and run offline.
- Never write a token or key into any file, fixture or results document.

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
    { "id": 7, "tasks": ["8", "9"] },
    { "id": 8, "tasks": ["10"] },
    { "id": 9, "tasks": ["11"] },
    { "id": 10, "tasks": ["12", "13"] },
    { "id": 11, "tasks": ["14"] },
    { "id": 12, "tasks": ["15"] },
    { "id": 13, "tasks": ["16"] },
    { "id": 14, "tasks": ["17"] }
  ]
}
```
