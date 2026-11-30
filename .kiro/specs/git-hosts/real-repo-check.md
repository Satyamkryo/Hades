# Real-repo check: dayjs and colord

Task 15 of the git-hosts spec. First run of the new host, cache and layout code against the
real `~/.hades`. No token, key or key prefix appears in this file.

## State before and after

| | dayjs | colord |
| --- | --- | --- |
| HEAD (before and after) | `d3e43be0489ff1d010aca42b3115b6059215ed60` (`dev`) | `6f98b8080c421828d787cb781ba92168c27fc295` (`master`) |
| `git status --porcelain=v2` | clean, before and after | clean, before and after |
| Worktrees after all runs | 1 (the repo itself) | 1 (the repo itself) |

Backup: `E:\hades-home-backup-2026-11-29`. Before the runs, the real `~/.hades/reports` matched
it exactly (5 files, same names and sizes).

## Run 1: history-check, no token (task 15.2)

`npm run history-check -- E:\demo\dayjs src/index.js --lines 1,60 --symbol parseDate`

- Token: no. LLM: not set. RESULT: PASS.
- Host: 30 requests, `rateLimited: false`. This is the anonymous budget.
- 74 commits, 74 echoes: `said` 72, `inferred` 0, `none` 2.
- Echoes per Source kind: commit-message 72, pr-body 0, issue-body 0, review-comment 0.
- Warning: `GitHub request budget reached; 74 commits have no GitHub context`.
- Times: local 871 ms, llm-run 800 ms (no LLM configured, so the same rules), github 17 s.

## Run 2: mcp-check, no token (task 15.2)

`npm run mcp-check` (the script removes tokens and `HADES_LLM_*` from its environment).
Result: `failures: 0`, dayjs and colord worktrees and status unchanged.

- Host warning: `GitHub rate limit reached (resets at 2026-11-30T05:03:12.000Z)`, on
  `ask_history`. Run 1 had already used the 30 anonymous requests. A rate limit is recorded,
  not a failure.
- Nothing-to-revert: dayjs 13 candidates skipped, colord 10 candidates skipped.
- dayjs `resurrect`: baseline failed (the test script stops at a date prompt on this machine).
- colord `resurrect --limit 2`: 2 fixes, 0 escaped, 2 buried, 0 lost. The cancel-after-20s
  call aborted as designed.
- `hades_guide`: "This guide has not been written yet", as expected.

## Run 3: summon with tests and suggested tests (task 15.3, run by the user)

`summon --test-command E:\demo\dayjs-tests.cmd --suggest-tests`, with `HADES_LLM_*` set.

- Scanned 432, candidates 267, rejected by LLM 24, processed 26: escaped 8, buried 11, lost 7.
  13 candidates skipped as Nothing-to-revert.
- Suggested tests: 2 written, 3 failed with `LLM request timed out after 30s`.
  `maxTestSuggestions` is 5, so 5 of the 8 escaped souls were attempted (2 + 3). The other
  3 were not attempted.

### One escaped soul: `1b95ecd` "fix: [en-AU] locale use the same ordinal as moment (#2878)"

Test context:

- Files reverted: `src/locale/en-au.js`. Related tests: none in the run (the suggested path
  `test/locale/en-au.test.js` is a new file). Test command: `E:\demo\dayjs-tests.cmd`.
- Fix diff, not truncated: removes `ordinal: n => n` and adds an ordinal function that returns
  `[1st]`, `[2nd]`, `[3rd]`, `[4th]` style text.

Suggested test (`test/locale/en-au.test.js`, `added: false`, `verification: not-run`, never
written to the repo):

```js
import dayjs from '../../src'
import '../../src/locale/en-au'
describe('en-au locale ordinal', () => {
  it('uses English ordinal suffixes like moment', () => {
    const cases = [[1, '1st'], [2, '2nd'], [3, '3rd'], [4, '4th'], [11, '11th'], [12, '12th'], [13, '13th'], [21, '21st'], [22, '22nd'], [23, '23rd'], [31, '31st']]
    cases.forEach(([day, expected]) => {
      const d = dayjs(`2020-01-${String(day).padStart(2, '0')}`).locale('en-au')
      expect(d.format('Do')).toBe(expected)
    })
  })
})
```

The second suggested test is `test/locale/bg-monthsShort.test.js` for `f0c9a41`.

## Run 4: history-check with token and LLM (task 15.3, run by the user)

Same command as run 1, with `GITHUB_TOKEN` and `HADES_LLM_*` set. RESULT: PASS.

- Token: yes. Host: 100 requests, `rateLimited: false`.
- local: 74 commits, `said` 72, `none` 2, 834 ms. llm: `said` 72, `none` 2, 19 s.
  github: `said` 74, `none` 0, 65 s.
- Echoes with a PR: 73 (57 distinct PRs). Echoes per Source kind in the github run
  (from the saved history file): commit-message 69, pr-body 5, issue-body 0, review-comment 0.
- Warning printed: `GitHub request budget reached; 71 commits have no GitHub context`.
  This was wrong: 73 commits had their PR, so none of the 71 was without context. They were
  missing review comments. See fix 3.

## What one commit costs on GitHub

| Step | Requests | Notes |
| --- | --- | --- |
| PR lookup (`commits/<sha>/pulls`) | 1 per commit | Also returns the PR body, so the body costs nothing extra |
| PR body | 0 | Comes with the PR lookup |
| Linked issue | 1 per issue, at most 3 per commit | Cached per issue number |
| Review comments | 1 per distinct PR | Read last, after every commit has its PR and issues |

The budget is spent in that order, so review comments get what is left. Cache hits are free.

Run 4 for the 74 commits: 74 PR lookups + 24 distinct linked issues = 98 requests. The
remaining 2 of the 100 went to review comments of the first PRs in budget order. That matches
the old warning: 73 commits with a PR, minus 2, is 71.

Reading everything for these 74 commits needs 74 + 24 + 57 distinct PRs = 155 requests. So:

- 100 requests (token) cover the PR and issue context of all 74 commits (98). Review comments
  come last, so only about 2 PRs got complete context (their review comments too); the other
  71 commits with a PR have none. 100 / 155 (about 65 %) is the share of the full cost that the
  budget covers, not a count of commits.
- 30 requests (no token) cover PR lookups for about 22 commits (30 / 1.32 requests per
  commit with its issues), with no review comments.

These are estimates from this one file. Commits that share a PR, and cached answers, lower the
real cost.

## Why review-comment and issue-body are 0

Both are 0 because of the rule order and the budget, not because of a failure.

- The echo takes the first non-trivial source in the order: commit message, PR body, linked
  issues, review comments. dayjs messages are almost always non-trivial, so 69 of 74 echoes
  quote the commit message and the later sources are never reached.
- The 5 `pr-body` echoes are the commits whose message was trivial (`chore:`) or where the LLM
  chose the PR body (2254635, 5f3f878, 1fe1b1d), and PR #123 for 5a4c2b5 and 53e17f7.
- `issue-body` only wins when the message is trivial and the PR has no body. That did not
  happen on this file.
- `review-comment` is the last source and the last in the budget: only about 2 PRs had their
  review comments read in run 4, and none in run 1.
- Not verified here: whether those 2 PRs had any review comments. No real run has shown a
  `review-comment` or `issue-body` echo against GitHub; fixtures cover both.

## Fixes made after runs 3 and 4

Built with `npm run build` (clean). Only the changed tests were run; no full suites. Type
checks clean for `packages/engine/scripts`, `packages/engine/test`, `packages/mcp-server/test`
and the new `scripts/`. None of the fixes was re-run live, so the real-repo numbers above are
from before the fixes.

1. **Suggested-test timeout.** The 30 s came from the LLM client's default, which fired before
   the designed 60 s timer. `chooseLlm` takes an optional timeout, and the suggested-tests step
   builds its client with `SUGGEST_TEST_TIMEOUT_MS` (60 s). An injected client is used as it
   is. The step no longer reuses the confirmation client. Result: new test (a local server that
   answers after 300 ms; a 100 ms client times out, a 5 s client succeeds);
   `choose-llm` 6 passed, `suggest-test` 27 passed.
2. **Related tests.** A file named `index` (and `index.d`) uses its parent folder name as the
   stem (`src/plugin/duration/index.js` gives `duration`); a top-level `index.js` keeps `index`.
   Tests under `__mocks__`, `__fixtures__`, `fixtures` and `helpers` folders are left out,
   matched by folder name, ignoring case. Result: 2 new tests; `test-context` passed.
3. **Budget warning.** Commits are counted once each: no PR lookup, PR found but review
   comments missing, PR found but issues missing. The text is
   `N commits have no <host> context; M more are missing review comments` (parts with a zero
   count are left out; singular forms are used). Run 4 would now read
   `GitHub request budget reached; 71 commits are missing review comments`. Three existing
   expectations changed (including `1 commits` to `1 commit`); 3 new tests;
   `hosts-context` 26 passed.
4. **`summon.ts` progress.** The script passes `onProgress` and prints one line per event
   (`scan`, `baseline`, `choose`, `summon 3/26: abcdef0 started` and `... escaped`, `done`),
   through `scripts/summon-progress.ts` to standard output. 1 new test; `summon-progress` and
   `summon-script` passed.
5. **Type-check `scripts/`.** New `scripts/tsconfig.json`. The task 14 checkpoint line in
   `tasks.md` now includes `npx tsc --noEmit -p scripts`. Clean.
   While running task 15.2, `scripts/mcp-check.ts` did not compile: lines 53 and 65 held
   literal `\n` text instead of line breaks (already so in the committed file). Both lines were
   repaired; nothing else changed in them.
6. **PR #123 for `5a4c2b5` and `53e17f7`: both belong to it. No lookup bug.** Both commits are
   in PR #123's own commit list (55 commits, "Locale && Plugin"), both have message `chore:`
   by the repo owner dated 2018-05-09, and `0d9a01e` is "Merge pull request #123". GitHub's
   per-commit lookup returned #123 for `5a4c2b5`, and for `53e17f7` on the second try (the first
   query printed nothing; Hades got #123 for both in run 4). Both quote the same PR body
   because their own message is trivial. This is correct behaviour.
7. **List markers.** For `pr-body` and `issue-body` quotes, one leading `* `, `- ` or `+ ` is
   removed, and only if the trimmed text is still a part of the source text (the check
   `history-check` uses). Applied on the rule path and on the LLM path. Commit messages and
   review comments are left as written. `RULE_ORDER_VERSION` went from 2 to 3 so cached echoes
   are recomputed. 5 new tests (rule order 4, LLM path 1). Note: the `d0e6738` quote that starts
   with `* ` is from its **commit message** (a squash message with bullets), not from the PR
   body, so this fix does not change it. In run 4 it was the only quote starting with a list
   marker.
   Decision (review of task 15): commit messages stay as written, with no list-marker trimming.

## Reports and migration

- Legacy reports before: 5 (colord 3, dayjs 2), in the old `reports/` folder. Other repos: 0.
- Moved into Repo folders: 5. Stayed in the legacy folder: 0. All 5 have the same size as in
  the backup.
  - colord: `~/.hades/7843fd62a0b08750/reports` holds 3 migrated + 2 new = 5.
  - dayjs: `~/.hades/ec43eb52814a07ab/reports` holds 2 migrated + 3 new = 5.
- Total reports now: 10 = 5 legacy + 5 new. `resurrection_report` is read-only and wrote none:
  it only calls `readLatestReport`, and the only server code that calls `saveReport` is the
  `resurrect` tool. The 5 new reports, by file time (local, IST) and the call that wrote each:

  | Report file (Repo folder) | Written at | Written by |
  | --- | --- | --- |
  | `dayjs-d3e43be-2026-11-30T04-48-04-999Z` (dayjs) | 10:18:05.002 | a `resurrect` run that is not in the `mcp-check` log (see below) |
  | `dayjs-d3e43be-2026-11-30T04-48-05-774Z` (dayjs) | 10:18:05.784 | `mcp-check` call "dayjs resurrect (expect baseline failed)"; its output prints this path |
  | `colord-6f98b80-2026-11-30T04-50-23-231Z` (colord) | 10:20:23.234 | `mcp-check` call "colord resurrect limit 2"; its output prints this path |
  | `colord-6f98b80-2026-11-30T04-50-23-633Z` (colord) | 10:20:23.637 | a `resurrect` run that is not in the `mcp-check` log (see below) |
  | `dayjs-d3e43be-2026-11-30T05-06-12-630Z` (dayjs) | 10:36:12.638 | run 3, the summon script of the user |

  - The two `mcp-check` `resurrection_report` calls printed `-774` (dayjs) and `-633`
    (colord) only because those were the newest files at that moment. For colord that file was
    not the `mcp-check` run itself.
  - The cancelled colord `resurrect` started at about 10:20:23 and was aborted after 20 s, so it
    cannot have written `-633` (0.4 s later, with 2 finished entries).
  - The two unattributed files are real, different runs, not copies: the dayjs pair has
    different temporary worktree folders, the colord pair has different test durations. Each
    was written 0.4 to 0.8 s from the `mcp-check` file of the same Repo, so a second
    `resurrect` run of the same sequence was running at the same time. The files do not say who
    started it; it may have been another client of the same repos (for example a second run
    of `mcp-check`). Not found out in this check.
  - Per Repo: colord 3 migrated + 2 new = 5, dayjs 2 migrated + 3 new = 5. The 5 legacy
    reports are all still present.
  - The dayjs `resurrect` calls did save reports although the baseline failed (status
    `baseline-failed`, no entries, 1.9 KB each).
- Not moved, as designed: 4 old dayjs files in `~/.hades/history/` and the top-level
  `ec43eb52814a07ab.db` are left in place and ignored. The new run wrote its own `cache.db` and
  `history/` files in the Repo folder.
- One `hades-test-repo-*` folder was left in the OS temp directory by an interrupted test run
  of mine (a tool timeout killed it); it held no links and was removed.

## Coverage notes

- GitHub Enterprise is covered by the recorded-fixture tests only; no real Enterprise server
  was used.
- The Suggested tests were not run or verified (optional task 17).
