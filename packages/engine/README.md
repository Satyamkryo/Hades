# @hades/engine

The Hades engine. It holds the logic only: no UI, no MCP, no git host SDK. Other packages call it.

## Trust warning

**Only run summoning on repos you trust.** Summoning runs the repo's own test command
(`npm test` by default), and that command runs the repo's own scripts. If you set
`installCommand`, the engine also runs the repo's install scripts. Both execute arbitrary
code from the repo on your machine, with your user's permissions. The engine does not
sandbox them.

## What summoning does

Summoning checks whether a repo's tests would catch its own old bugs.

1. Scans recent history for commits that look like bug fixes (messages with fix/bug/crash/
   hotfix, closing issue links, reverts). Small histories, or histories with few matching
   messages, are reviewed by diff instead of by message.
2. Asks an LLM to confirm each candidate really is a bug fix.
3. For each confirmed fix, creates a temporary `git worktree` at the current `HEAD`,
   undoes the fix there, and runs the test command with a timeout.
4. Labels the result, deletes the worktree, and returns a report.

Only non-test source files of the fix are undone. Test files are never reverted. Your real
working tree is never touched. Hades never modifies your code.

Before any fix is summoned, the tests run once on the unmodified `HEAD` (the baseline). If
the baseline fails, nothing is summoned and the report status is `baseline-failed`.

## Labels

| Label | Meaning |
| --- | --- |
| `escaped` | The bug came back and the tests still passed. The tests would miss it. |
| `buried` | The bug came back and the tests failed. The tests catch it. |
| `lost` | The run could not give a verdict. The entry carries a `lostReason`. |

Lost reasons:

- `revert did not apply`: the fix could not be undone cleanly (for example later commits
  changed the same lines).
- `timeout`: the test run exceeded `timeoutMs`.
- `dependency setup failed`: linking or installing dependencies in the worktree failed.
- `no source files to revert`: the fix only changed test or non-code files (only seen for
  host-chosen `shas`; otherwise such commits are skipped, see Options).
- `fix changes dependencies`: the fix changed a lockfile or the dependency fields of
  `package.json`, so the old dependencies cannot be linked in. Set `installCommand` to
  summon these.
- `flaky tests`: reserved for reruns, which are not built yet (see `rerunOnFail`).
- `test command failed to start`: the test command could not be launched.
- `parent commit not available`: the fix commit has no parent in this clone.
- `internal error: <detail>`: an unexpected failure while processing that fix.

## Report

`resurrect()` returns an `UnderworldReport`. Its `status` is one of:

- `ok`: the baseline passed and fixes were processed. See `entries`.
- `baseline-failed`: the tests fail on the untouched `HEAD`. See `baseline.reason` and
  `baseline.excerpt`. No fix is summoned, and no LLM call is made.
- `no-tests`: the repo has no test suite (no `scripts.test` in `package.json`, or it is the
  `no test specified` placeholder) and you did not pass `testCommand`. No worktree is
  created. Confirmed fixes are listed in `unguarded` (SHA, message, rules, reason, all
  changed files), and `entries` is empty. These are past fixes with nothing guarding them.

The report also holds `rejected` (the LLM said "not a bug fix"), `llmErrors`, `warnings`,
`totals`, the redacted resolved `options`, and `droppedUnverified`. Every SHA in a report
is checked against the repo before it is returned.

## Use from code

```ts
import { resurrect } from "@hades/engine";

const report = await resurrect("/absolute/path/to/repo", {
  limit: 10,
  testCommand: "npm test",
  timeoutMs: 120_000,
});

for (const entry of report.entries) {
  console.log(entry.label, entry.sha, entry.lostReason ?? "");
}
```

Signature: `resurrect(repoPath, options?, deps?)`.

- `repoPath` must be an absolute path to the top level of a git repo (git 2.30 or newer).
- `options` is described below. Invalid options throw `HadesConfigError` before any git
  command runs.
- `deps.llm` lets you pass your own LLM client (used by tests). If omitted, the engine
  builds a client from the environment variables below.

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `testCommand` | `"npm test"` | Command run in each worktree. |
| `timeoutMs` | `120000` | Time limit for each test run. |
| `limit` | none | Stop after this many confirmed fixes. |
| `maxCommits` | `500` | Most recent commits to scan. |
| `maxLlmChecks` | `50` | Most LLM confirmation calls (errors count). |
| `extraTestPatterns` | `[]` | Extra glob patterns for files treated as tests (never reverted). |
| `extraNonCodePatterns` | `[]` | Extra glob patterns for files treated as non-code (never reverted). |
| `installCommand` | none | Command that installs dependencies in a worktree. Runs install scripts. |
| `installTimeoutMs` | `600000` | Time limit for `installCommand`. |
| `alwaysInstall` | `false` | Run `installCommand` even when `node_modules` could be linked. Requires `installCommand`. |
| `excerptChars` | `4000` | Most characters of test output kept per entry. |
| `rerunOnFail` | `0` | Accepted (0 to 3) but reruns are not built yet, so it has no effect. |
| `suggestTests` | `false` | Ask the LLM for a Suggested test for each Escaped soul (needs `deps.llm` or the `HADES_LLM_*` variables). Without an LLM the report gets one warning saying the host can write the test from the Test context. |
| `maxTestSuggestions` | `5` | Most Suggested tests asked for (1 to 50). At most 4 calls run at a time, each with a 60 second limit. |

Every Escaped soul in the report carries `testContext`: the SHA, the commit message, the
reverted files, the fix diff of those files (secret-file hunks omitted, at most
`excerptChars`), the test command, and up to 5 related test files. It never holds test
output. With `suggestTests`, an entry may also carry `suggestedTest` (`path`, `code`,
`explanation`, `added: false`, `verification: "not-run"`). Suggested tests are shown, never
added to the repo, and not run: they live only in the report, and a failed or invalid answer
changes no label.

Commits that only changed test or non-code files are skipped before any LLM call and before
`limit`; the report has one warning and `totals.skippedNothingToRevert`. Host-chosen `shas`
are still summoned and end as `lost` (`no source files to revert`).

Without `installCommand`, the engine links the repo's existing `node_modules` into each
worktree. Run `npm install` in the repo first.

## LLM environment variables

The engine talks to an OpenAI-compatible `/chat/completions` endpoint. All three are
required, and a missing one is named in the error.

| Variable | Meaning |
| --- | --- |
| `HADES_LLM_BASE_URL` | Base URL of the API, without `/chat/completions`. |
| `HADES_LLM_API_KEY` | API key. Never logged, never in reports, hidden from test commands. |
| `HADES_LLM_MODEL` | Model name. |

## History reader

`askHistory()` answers "what does history say about this file?": the commits
that touched a file, line range or symbol, one echo (history evidence) per
commit, and warnings.

```ts
import { askHistory } from "@hades/engine";

const answer = await askHistory("/absolute/path/to/repo", "src/pay.ts", {
  lines: [10, 20],
  symbol: "charge",
});
```

Signature: `askHistory(repo, file, options?, deps?)`.

- `repo` must be an absolute path to the top level of a git repo. `file` is a
  repo-relative path (deleted files have history too). Invalid input throws
  `HadesConfigError` before any git call.
- Everything is read-only: git and the git host are only read (GET requests), and nothing
  is written to the repo, `.kiro/` or the host. Hades keeps its files for a repo in one
  folder, `~/.hades/<repo-id>/`: `cache.db` (the history cache), `reports/` (saved Summoning
  reports) and `history/` (history-check files). Override the home with `deps.hadesHome`;
  it is never inside the repo. Reports saved by older versions in `~/.hades/reports/` are
  moved into the repo's folder the first time reports are read for that repo (a hard link,
  then removing the old name); a file is removed only when the same bytes are at the new
  place, nothing is overwritten, and a failure leaves the file where it was. The legacy
  folder is still read for files that could not be moved. Old `~/.hades/<repo-id>.db`
  files are never opened or deleted.
- Host context (linked PRs, issues and review comments) is optional. The host comes from
  the repo's `origin`: `github.com`, or the GitHub Enterprise Server named by
  `HADES_GITHUB_API_URL`. An unknown host or no remote means git only, never an error. Each
  question makes at most `maxHostRequests` host requests: 30 without the host's own token,
  100 with it (0 turns host reads off). Pass your own `GitHost` as `deps.host`, or `null`
  to turn it off. Without a token the client works unauthenticated.
- Echoes come from the commit message, PR and issue bodies, review comments, or from an
  LLM when one is configured (`deps.llm`, or the `HADES_LLM_*` variables from the LLM
  section above). `deps.llm: null` turns the LLM off; fewer than `maxLlmChecks` commits
  get an LLM slot, the rest use the rule order.
- Secrets come only from the environment, one token per host: `GITHUB_TOKEN` is sent only
  to `api.github.com`, `HADES_GITHUB_ENTERPRISE_TOKEN` only to the Enterprise API address
  (`HADES_GITHUB_API_URL`: `https`, ending in `/api/v3`), and the `HADES_LLM_*` variables
  go to the LLM. They are stripped from git child processes and redacted from every
  warning. `HADES_GIT_PATH` (absolute path to `git`) selects the git program; it is not a
  secret.- `deps` also takes `llmModel`, `now` (clock, used by tests) and `env`
  (environment, used by tests), as `resurrect()` does.

Options: `lines` (a `[start, end]` tuple), `symbol` (function name),
`maxCommits` (50), `excerptChars` (4000), `maxHostRequests` (30 without the host's own
token, 100 with it), `hostTimeoutMs` (10000), `hostTtlMs` (86400000), `maxLlmChecks` (5).

## Run from the command line

From the repo root:

```
npm run summon -- <absolute repo path> [--limit N] [--test-command "<cmd>"] [--timeout <seconds>] [--suggest-tests]
```

- `--limit N`: positive integer, maps to `limit`.
- `--test-command "<cmd>"`: non-empty, maps to `testCommand`.
- `--timeout <seconds>`: positive whole number of seconds, maps to `timeoutMs`.
- `--suggest-tests`: maps to `suggestTests`. The summary then prints the Test context and
  each Suggested test, marked "not added to the repo".

The script prints a summary, then writes the full JSON report to
`~/.hades/<repo-id>/reports/<repo name>-<short sha>-<timestamp>.json` and prints that path. It
refuses to write a report inside the target repo.

Exit codes:

| Code | Meaning |
| --- | --- |
| `0` | Finished: status `ok` or `no-tests`. |
| `2` | Baseline failed. |
| `1` | Error (bad arguments, bad config, missing LLM variables, git failure). |
| `130` | Stopped with Ctrl+C. |

**Ctrl+C:** the script prints, but does not run, the commands to remove any worktrees this
run left behind (removing a `node_modules` link first, then `git worktree unlock`, then
`git worktree remove --force`). Run them yourself if you stop a run midway.
