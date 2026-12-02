# Spike results: Judgment (task 1)

Sections 1 to 5 are round 1 (history, unchanged except for this note). Section 6 is round 2.

Status: **Decision taken (option 1 with one narrow split-index exception). Spike round 3 passes.
The proposal in section 7 is applied to `requirements.md`, `design.md` and `tasks.md` and waits
for the user's review. Task 3 has not started.**

History: round 1 (sections 1 to 5) failed on `git diff HEAD`. Round 2 (section 6) showed the index
copy works, except that in a split-index repo git updates the mtime of the `sharedindex.*` file.
Round 3 (section 8) allows exactly that and nothing else.

## 1. Versions

| Piece | Version |
| --- | --- |
| Node | v24.4.1 |
| git | 2.45.1.windows.1 |
| Windows | 10.0.26300 x64 |
| Vitest | run in `packages/engine` |

Test file: `packages/engine/test/spike/judgment-spike.test.ts` (OS temp directory only). Fixture:
tracked `tracked.txt` (committed, then `utimes` to a new time, content unchanged), `.gitignore`d
`ignored.log`, untracked `with space.txt` and `café.txt`.

## 2. Checks

| Check | Result |
| --- | --- |
| 1. The three reads with `--no-optional-locks` leave `.git/index` unchanged (hash and `mtimeMs`) | **FAIL**. Hash and `mtimeMs` both changed. |
| 1 fallback. Same reads with `GIT_OPTIONAL_LOCKS=0` and no flag | **FAIL**. Hash changed too. The variable is not a fix. |
| 2. Same reads without the flag change the index | Reproduced: the index changed (see 3 below). Not a stop condition. |
| 3. `ls-files -z --others --exclude-standard` returns exactly `["café.txt", "with space.txt"]`, no ignored file | **PASS** |

## 3. Which read changes the index

A one-off diagnostic (a throwaway Node script in the OS temp directory, deleted afterwards; it is
not part of the repo) ran each read in turn on a stat-dirty fixture and hashed the index after
each call:

| Call | Index after |
| --- | --- |
| `--no-optional-locks ls-files -z --others --exclude-standard` | unchanged |
| `--no-optional-locks status --porcelain=v2 -z` | unchanged |
| `--no-optional-locks diff --raw --numstat -p -z HEAD --` | **changed** (hash and `mtimeMs`) |
| Without the flag: `ls-files` | unchanged |
| Without the flag: `status --porcelain=v2 -z` | changed |

So `--no-optional-locks` protects `status` and `ls-files` on this machine, but not `git diff HEAD`.
`git diff` refreshes stat data in the index and writes it back, and the global flag does not stop
that on git 2.45.1. `GIT_OPTIONAL_LOCKS=0` fails the same way (the fallback in the design does
not work), most likely for the same call; I did not test each read separately with the variable.

## 4. Consequence

The design's `diff` call (`git --no-optional-locks diff --raw --numstat -p -z HEAD --`) can rewrite
`.git/index` of the user's repo. That breaks Requirement 4.1 (a review never changes the Repo) for
the `uncommitted` and `staged` Targets, and likely any Target that runs `diff` against the working
tree. A stat-dirty file is common (checkout, editor save, touch), so this is not a rare case.

## 5. Options for the decision (not tested, not chosen)

- Run `diff` against a private copy of the index: set `GIT_INDEX_FILE` to a temp copy of
  `.git/index` for the diff call only, so git refreshes the copy. Needs a test that the real index
  stays byte-identical.
- Avoid the working-tree refresh: for `uncommitted`, build the diff with `git diff-index`/
  `git diff --no-index`-style reads that do not refresh, or hash the files ourselves. Larger change.
- Accept the refresh as harmless (it changes only cached stat data, not content or staged state)
  and relax Requirement 1.1.1 and 4.1 to "no content, staging or ref change". This is a spec
  change and needs the user's call.

No task after 1.2 was started. Tasks in `tasks.md` are not ticked.

## 6. Round 2: reads on a copy of the index (GIT_INDEX_FILE)

Chosen fix (option 1): every read that touches the working tree or index (diff for uncommitted and
staged, status, ls-files) runs with `GIT_INDEX_FILE` set to a copy of `.git/index` in a new
`hades-judgment-index-*` folder in the OS temp directory. The folder is deleted in `finally` and is
registered with the temp-leak check. A repo with no `.git/index` runs without a copy.

Test: `packages/engine/test/spike/judgment-spike.test.ts` (rewritten). Check 1 passes when, after
the reads: `.git/index` bytes (sha256) and mtime are unchanged, AND a full listing of `.git` (every
file and folder: size and mtime) is unchanged, AND no `*.lock` event was seen under `.git` while the
reads ran (a recursive `fs.watch` on `.git`, with the reads run asynchronously so events arrive;
this catches an `index.lock` that is gone by the end), AND the temp folder is gone. The reads are
the three from round 1 plus the staged diff (`diff --cached --raw --numstat -p -z HEAD --`), each
with `--no-optional-locks`. Results were recorded to a file by the test and deleted afterwards.

### 6.1 Check 1, four setups

| Setup | Index bytes + mtime | `.git` listing | `*.lock` seen | Result |
| --- | --- | --- | --- | --- |
| plain (stat-dirty file, untracked files) | unchanged | unchanged | none | **PASS** |
| `core.untrackedCache=true` (cache populated) | unchanged | unchanged | none | **PASS** |
| stat-dirty file + a staged change | unchanged | unchanged | none | **PASS** |
| `core.splitIndex=true` | unchanged | **changed**: `sharedindex.<sha>` mtime moved (size 264 unchanged) | none | **FAIL** |

The watcher works: it reported nothing in the three passing setups and reported the `sharedindex`
touch in the split-index setup.

Split index detail: after `git update-index --split-index` the fixture has one
`.git/sharedindex.a2f12c9d…` file. The reads on the copy did not change the content size of any
file and made no lock, but updated that file's modification time (`…695` ms to `…915` ms). The
git documentation confirms this behaviour: in `git-config`, entry `splitIndex.sharedIndexExpire`
(https://git-scm.com/docs/git-config), it says "a shared index file is considered modified (for the
purpose of expiration) each time a new split-index file is either created based on it or read from
it." It happens on a read of a copy because the copy still points at the shared file inside `.git`.

### 6.2 Split-index fix tested: `-c core.splitIndex=false`

Same fixture, reads with `-c core.splitIndex=false` added: **FAIL**, same result. A
`sharedindex.<sha>` file in `.git` still had its mtime changed, nothing else. The instruction was to
stop if this fails, so no other fix was tried.

### 6.3 Other round 2 checks

| Check | Result |
| --- | --- |
| Baseline, round 1 reads on the real index, per read | Only `diff HEAD` changed the index (flag on). `diff --cached`, `status` and `ls-files` did not. |
| No index (no commits, nothing staged): `status`, `ls-files`, `diff <empty tree>` | **PASS**: no copy used, no `.git/index` created, `.git` unchanged, no lock. |
| Diff between two commits (`diff a b`, `diff b^ b`), stat-dirty working tree, no copy | **PASS**: index and `.git` listing unchanged, no lock. |
| Check 2 (without the flag, index changes?) | Reproduced: **changed**. Not a stop condition. |
| Check 3 (untracked listing exact) | **PASS**: `["café.txt", "with space.txt"]`, no ignored file. Run on the index copy this time. |
| Temp leak | No `hades-*` folder left in the OS temp directory; each `hades-judgment-index-*` folder was gone right after its reads. |

### 6.4 Open decision

Only repos that use a split index are affected, and the effect is a changed modification time on a
`sharedindex.*` file, not a change in content, index, refs or locks. Options (not tested, not
chosen):

- Accept it for split-index repos only and word Requirement 4.1 as "no content, index, ref or lock
  change; the mtime of a split-index shared file may change".
- Detect a split index (`core.splitIndex`, or a `sharedindex.*` file referenced by the index) and
  skip the working-tree reads for it with a clear message. `commit` and `range` Targets are
  unaffected.
- Make a full, unsplit copy first (`git update-index --no-split-index` on the copy). That read of
  the shared file probably touches it too, so it needs its own test.

### 6.5 Proposal

Written in section 7 after the decision (option 1, with the exception worded exactly).

## 7. Proposal (applied; for review)

Decision: option 1 (index copy), with one narrow exception for split-index repos. The rule:

> A Judgment changes nothing in the Repo or `.git` (bytes, mtimes, locks, refs), with one
> exception: in a split-index repo, git updates the modification time of the
> `.git/sharedindex.<sha>` file the index points to whenever that index is read. Its bytes and
> size stay identical. Hades cannot avoid it, and the user's own `git status` does the same.

### 7.1 `requirements.md`

- **Overview (line 24).** Adds "with one narrow exception in split-index repos (Requirement
  4.1.2)" after "any file under `.git`".
- **Requirement 1 (story, 1.1 to 1.4).** The spike runs the reads that touch the index or working
  tree with `--no-optional-locks` and `GIT_INDEX_FILE` pointing at a copy of `.git/index` in a new
  `hades-judgment-index-*` temp folder, deleted in `finally`, no copy when there is no index.
  - 1.1.1: in four setups (plain, `core.splitIndex=true`, `core.untrackedCache=true`, stat-dirty
    plus staged) `.git/index` bytes and mtime unchanged, a full listing of `.git` (names, sizes,
    mtimes) unchanged, and no lock file created under `.git` at any time. Split-index setup: the only
    allowed difference is the mtime of the `.git/sharedindex.<sha>` file the index points to, with
    identical bytes and size (4.1.2); anything else fails.
  - 1.1.2: the same calls on the Repo's own index (no copy) and without optional locks turned off
    change the index (detects a change).
  - 1.1.3: untracked listing correct (unchanged).
  - 1.1.4 (new): a diff between two commits, without a copy, changes nothing under `.git`.
  - 1.3 stop condition now covers 1.1.1, 1.1.3 and 1.1.4. 1.4 (check 1.1.2 not reproducible) is
    reworded to match, still not a stop condition.
- **Requirement 4.1.** Every git call runs with `--no-optional-locks` and is a read. Sub-items:
  - 4.1.1: every call that reads the index or working tree (diff for `uncommitted` and `staged`,
    status, untracked listing) runs with `GIT_INDEX_FILE` on a copy in a new `hades-judgment-index-*`
    folder in the OS temp directory; calls that read only commits and trees run without a copy; no
    copy when the Repo has no `.git/index`; the folder is deleted in `finally`, also on error and abort.
  - 4.1.2: "EXCEPTION: in a repo that uses a split index (`core.splitIndex`), git updates the
    modification time of the `.git/sharedindex.<sha>` file the index points to whenever it reads that
    index (documented by git under `splitIndex.sharedIndexExpire` in git-config). The file's bytes and
    size stay identical. Hades cannot avoid this, and the user's own `git status` does the same. This
    SHALL be the only change a Judgment causes in the Repo or under `.git`; no check or property SHALL
    accept any broader difference."
- **Requirement 4.2.** "...apart from the modification time described in 4.1.2", and the only writes
  are under Hades home plus the temporary index copy of 4.1.1.
- **Requirement 21.5.1 (property 1).** The compared state now includes the `.git` listing (names,
  sizes, mtimes); generated repos include a split-index repo; the one allowed difference is the
  mtime of the referenced `sharedindex.<sha>` file, with identical bytes and size.

Added for consistency, not on your list: the overview line, 4.2 and the Requirement 1 story would
otherwise contradict the exception, and 4.2 had to name the temp copy as a write outside Hades home.

### 7.2 `design.md`

- Intro: the "nothing writes to `.git`" sentence names the split-index exception.
- Spike section: rewritten for the index copy, four setups, the `.git` listing and lock watch, the
  allowance and its unit test, commit/range diff and no-index checks.
- `reviewGit` section: `reviewGit` gets an `indexFile` option; new `withIndexCopy(repo, fn)` (copy
  to `hades-judgment-index-*`, registered with the temp registry, removed in `finally`, `undefined`
  when no index, not a git call). Which reads use the copy: DIFF on the working tree, DIFF `--cached`,
  UNTR. Which do not: DIFF between two commits, `log`, `ls-tree`, `rev-parse`, `merge-base`,
  `for-each-ref`, `cat-file`. The "Split-index note" states the exception, cites
  `splitIndex.sharedIndexExpire`, and records that `-c core.splitIndex=false` does not help.
- **A consequence the specs did not state before:** `runGit` strips `GIT_INDEX_FILE` from the child
  environment (`git/exec.ts`, `REPOSITORY_ENV_OVERRIDES`). The design adds `RunGitOptions.indexFile`,
  applied after the stripping, so an inherited value still never reaches git. This is a fourth small
  change outside `src/review/` (placed in task 3.2). The index path is found without a git call:
  `.git` directory gives `.git/index`; `.git` file (linked worktree, submodule) gives the `gitdir:`
  target plus `/index`.
- Target command table: `[copy]` on DIFF (working tree), DIFF `--cached` and UNTR for `uncommitted`
  and `staged`, with a legend; UNTR definition notes it runs on the copy. Call counts are unchanged
  (copying is not a git call).
- Property 1: split-index repo added to the generated setups; snapshot adds the bytes of every
  `sharedindex.*` file and takes its own `status` on an index copy; the one allowance is the
  referenced file's mtime with identical bytes and size; anything else, including a lock file left
  behind, fails; the allowance has the same unit check as the spike.
- Test list: `judgment-git-read.test.ts` also covers `withIndexCopy`.

### 7.3 `tasks.md`

- 1.1 and 1.2 rewritten to the new spike (index copy, four setups, allowance, check 4, no-index).
  Task 1 is still not ticked.
- 3.2 adds `RunGitOptions.indexFile` (with an exec test) and `withIndexCopy` (with its tests: copy
  made, deleted after success, error and abort, no copy without an index, `.git` as directory and as
  `gitdir:` file).
- 10.1 adds the split-index repo and the exact allowance.
- Overview: "three small changes elsewhere" becomes "four".

## 8. Round 3: spike with the split-index allowance

Test: `packages/engine/test/spike/judgment-spike.test.ts`. The split-index setup passes when the only
difference in `.git` is the mtime of the `sharedindex.<sha>` file the index points to (its raw id is
found in the index bytes), with identical bytes (sha256) and size, and no `*.lock` event was ever
seen. A unit test proves the allowance rejects: a byte change, a size change, a `sharedindex` file the
index does not reference, an added file, a removed file, and any other changed file. The `-c
core.splitIndex=false` branch of round 2 was removed.

Run (only this file): **1 file, 10 tests, all passed**. Split-index setup: one `sharedindex.<sha>` file
in the fixture, allowed change recorded as `changed sharedindex.c331cc3a… (264:…097 -> 264:…490)`
(same size 264, mtime only), no other change, no lock event, temp folder gone. The three other setups
(plain, untracked cache, stat-dirty plus staged) again showed no change and no lock. Check 2 still
reproduces (index changes without the copy and the flag), check 3 passes, no `hades-*` folder was
left in the OS temp directory.

## 9. Additions approved with the spike

- `runGit` `indexFile` is refused with a `HadesConfigError` unless its resolved path is inside
  `os.tmpdir()` under a `hades-judgment-index-*` folder (Requirement 4.1.1, design `reviewGit`,
  tested in `test/git-exec.test.ts`, task 3.2).
- Index path without a git call: a relative `gitdir:` resolves against the folder holding the `.git`
  file; a linked worktree uses its own index (`.git/worktrees/<name>/index`); a repo with commits but
  no index file runs without a copy (design `reviewGit`, task 3.2 tests).
- The Requirement 22 check script compares a full `.git` listing (names, sizes, mtimes) before and
  after, for the clone and for `E:\demo\dayjs`, with the same sharedindex allowance as property 1
  (Requirements 22.2.4 and 22.5, design check-script section, task 14.1).
