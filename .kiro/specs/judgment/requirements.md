# Requirements Document

## Introduction

This document specifies Judgment, the Hades code reviewer, in `packages/engine`
(`engine:src/review/`) and `packages/mcp-server` (three new tools).

Design principle: **the host AI is the brain.** Hades gathers and checks evidence; the Host AI
(Kiro CLI or Kiro IDE) reads the code, reasons about it and writes the findings. Judgment
works fully with no `HADES_LLM_*` variable set, and makes no LLM call of its own beyond what
the existing history reader already does when an LLM is configured.

A Judgment has three steps:

1. `judge(repo, target, files?, page?, judgmentId?)` reads one Target's diff and, for each
   changed file, its history context from the existing engine, and returns a **Judgment
   brief** with a `judgmentId`. Later pages are read with that `judgmentId`.
2. The Host AI reasons over the brief and calls `submit_omens(judgmentId, omens[], summary?)`.
   Hades checks every Omen against the Stored brief and the Repo and returns accepted and
   rejected Omens with one reason each, so the Host AI can fix and resubmit. Accepted Omens are
   saved as a **verdict** in the Repo folder.
3. `judgment_report(repo)` reads the latest verdict, like `resurrection_report`.

Judgment is read-only towards the Repo: it never changes the working tree, the index, HEAD,
refs or any file under `.git`, with one narrow exception in split-index repos (Requirement
4.1.2). Suggested fixes are shown as text, never applied. Nothing is
posted to GitHub in this spec.

### Reused pieces

| Piece | Location | Used for |
| --- | --- | --- |
| `runGit` (with `signal`, `HADES_GIT_PATH`) | `engine:src/git/exec.ts`, `src/git/binary.ts` | every git call |
| `validateRepo` | `engine:src/repo/validate.ts` | the `repo` input |
| `existingCommits` | `engine:src/git/verify-shas.ts` | every SHA in a brief, Omen or verdict; local pull-request commits |
| `makeSecretFileMatcher`, `makeTestFileMatcher` | `engine:src/classify/files.ts` | Secret files, related tests |
| `omitSecretHunks` | `engine:src/classify/secret-hunks.ts` | diff text from git and from the Git host |
| `normalizeTargetFile` | `engine:src/ask/options.ts` | repo-relative path checks |
| `askHistory`, `HistoryAnswer`, `Source` | `engine:src/ask/`, `src/echo/sources.ts` | history context and echo Sources per file |
| `rankHaunted`, `HauntedReport` | `engine:src/haunted/rank-haunted.ts` | haunted score per file |
| `readEscapedSouls` | `engine:src/haunted/escaped.ts` | Escaped souls from the latest Underworld report |
| `rankRelatedTests`, `stemOf`, `inSupportFolder` | `engine:src/summon/test-context.ts` | related tests (same rules as Test context) |
| `GitHost`, `readRemoteTarget`, `createHost`, host config | `engine:src/hosts/` | the pull-request Target, the shared host budget |
| `repoFolder`, `defaultHadesHome` | `engine:src/home/layout.ts` | where Stored briefs and verdicts live |
| `findNewestReport` pattern | `engine:src/report/store.ts` | finding the latest verdict |
| `redact`, `redactSecrets` | `engine:src/report/redact.ts` | secrets in every result, file and message |
| `defineTool`, `mapError`, `BusyError`, `ServerDeps` | `mcp-server:src/tool-kit.ts` | the three new tools |
| `RunSlot` pattern | `mcp-server:src/run-slot.ts` | the Judgment slot (Requirement 18) |
| `EXCERPT_MAX_CHARS`, `RESULT_MAX_BYTES`, `capHead`, `capTail`, `jsonBytes` | `mcp-server:src/budget.ts` | the Output budget |
| `UNTRUSTED_LABEL`, `quote()` | `mcp-server:src/summary/untrusted.ts` | labels in Readable summaries |
| `redactDeep`, `secrets`, `cleanEnv` | `mcp-server:src/redact.ts`, `src/env.ts` | secrets in tool results |
| `INSTRUCTIONS`, `GUIDES`, `readGuide` | `mcp-server:src/instructions.ts`, `src/guides.ts` | server instructions, the `judgment` guide |
| `parsePropertyRuns` (`HADES_PROPERTY_RUNS`) | `engine:test/helpers/property-runs.ts` | property run counts |

### Engine changes outside `src/review/`

Kept as small as possible, each with its own unit tests:

1. `askHistory` gains an `at` option: history (log and blame) read as of a given commit
   instead of HEAD (Requirement 7.1).
2. `askHistory` deps gain an optional shared host-request budget, so several calls in one
   Judgment spend one budget (Requirement 7.2).
3. `GitHost` gains read-only pull-request methods (Requirement 6.4).

## Glossary

- **Repo**, **Repo root**, **Repo folder**, **Hades home**, **Host**, **Host AI**, **Tool**,
  **Readable summary**, **Output budget**, **Secret**, **Secret file**, **Test file**,
  **Source**, **Echo**, **Escaped soul**, **Git host**, **Host mode**, **Local-only mode**,
  **Host token**: as in the history-reader, summoning-engine, mcp-server and git-hosts specs.
- **Judgment**: one review of one Target, from `judge` to its verdict.
- **Target**: what is judged (Requirement 3).
- **Base side** and **New side**: the two sides of the Target's diff.
- **Upstream**: the branch's configured upstream (`@{u}`), read from the local
  remote-tracking ref. Hades never fetches it.
- **Default branch**: `origin/HEAD` when it exists, otherwise a local `main`, otherwise a local
  `master`.
- **Judgment brief** (brief): the result of `judge` for one Target: the diff and the history
  context of each changed file.
- **Stored brief**: the full brief (all pages) that Hades keeps on disk under its `judgmentId`,
  so later pages and `submit_omens` are checked against exactly what was judged.
- **judgmentId**: the id of one Stored brief.
- **Omen**: one finding written by the Host AI and sent with `submit_omens`.
- **Evidence ref**: a reference inside an Omen to a commit, an echo Source, a haunted file or
  an Escaped soul.
- **Verdict**: the accepted Omens of one Judgment (and its optional walkthrough summary),
  saved as JSON in the Repo folder.
- **Shown line**: a line that appears in the Stored brief's diff on a given side. On the New
  side: an added or context line. On the Base side: a deleted or context line.
- **Lockfile**: a file whose last path segment is `package-lock.json`, `yarn.lock`,
  `pnpm-lock.yaml`, `npm-shrinkwrap.json` or `bun.lockb`.
- **Judgment slot**: the rule that limits how many `judge` calls run at once (Requirement 18).

## Requirements

### Requirement 1: Windows spike for read-only git reads

**User Story:** As a Hades developer, I want the git reads Judgment relies on checked on this
Windows machine first, so a review can never change the Repo's index or `.git`, apart from the
one split-index effect the spike recorded.

#### Acceptance criteria

1. THE first implementation task SHALL check, on the development machine (Windows, Node 24),
   on a fixture repo in the OS temp directory only. The reads that touch the index or working
   tree (the diff for uncommitted and staged changes, status, the untracked-file listing) run
   with optional locks turned off (`--no-optional-locks`) and with `GIT_INDEX_FILE` pointing at
   a copy of `.git/index` in a new `hades-judgment-index-*` folder in the OS temp directory,
   deleted in `finally`; a repo with no `.git/index` runs them without a copy:
   1. in each of four setups (plain; `core.splitIndex=true`; `core.untrackedCache=true`; a
      stat-dirty file plus a staged change), after the reads: `.git/index` bytes and
      modification time are unchanged, a full listing of `.git` (names, sizes, modification
      times) is unchanged, and no lock file was created under `.git` at any time. In the
      split-index setup the only allowed difference is the modification time of the
      `.git/sharedindex.<sha>` file the index points to, with identical bytes and size
      (Requirement 4.1.2); anything else fails the check;
   2. the same calls run on the Repo's own index (no copy) and without optional locks turned
      off change the index on this machine (to show the check in 1.1.1 can detect a change);
   3. the untracked-file listing returns paths with spaces and non-ASCII names correctly in
      `-z` form, and never lists ignored files;
   4. a diff between two commits (the `commit` and `range` Targets), run without a copy,
      changes nothing under `.git`.
2. THE spike SHALL record in `.kiro/specs/judgment/spike.md` the Node and git versions, each
   check and its result.
3. IF check 1.1.1, 1.1.3 or 1.1.4 fails, THEN work SHALL stop after recording it, and SHALL NOT
   continue until the user decides how to proceed.
4. IF check 1.1.2 cannot be reproduced on this machine (the index does not change when the
   calls run on the Repo's own index without optional locks turned off), THEN THE spike SHALL
   record that in `spike.md`, and work SHALL continue. This is not a stop condition.

### Requirement 2: Engine module

**User Story:** As a Hades developer, I want Judgment's logic in the engine, so it can be
tested alone and reused later by the desktop app.

#### Acceptance criteria

1. THE engine SHALL hold all Judgment logic in `engine:src/review/`, one responsibility per
   file (target resolution, diff reading, history context, paging, Stored briefs, Omen
   validation, verdict store).
2. THE engine SHALL export from `src/index.ts` one function that builds a Judgment brief (or
   reads a page of a Stored brief), one that validates and saves Omens, and one that reads the
   latest verdict, with their option, deps and result types. Each takes an optional `signal`
   and an optional `hadesHome` (tests only).
3. THE MCP tools SHALL only validate input, call these functions and shape results; they
   SHALL contain no diff parsing, Omen checks or verdict logic of their own.
4. THE engine module SHALL have no MCP, VS Code or git host SDK dependency.

### Requirement 3: Targets

**User Story:** As a Host AI, I want to judge exactly the change the user asked about, from
uncommitted work to a pull request.

#### Acceptance criteria

1. THE `target` input SHALL be one of:

   | `kind` | Fields | Base side | New side |
   | --- | --- | --- | --- |
   | `uncommitted` | – | HEAD | the working tree, including untracked files that are not ignored |
   | `staged` | – | HEAD | the index |
   | `commit` | `rev` | the first parent (empty tree for a root commit) | the commit |
   | `range` | `from`, `to` | `from` | `to` (the diff between the two trees; commits listed are `from..to`) |
   | `branch` | `branch`, `base?` | the merge base of `base` and `branch` | `branch` |
   | `unpushed` | – | the merge base of the Upstream and HEAD (commits `@{u}..HEAD`) | HEAD |
   | `pushed` | `count?` | the commit `count` first-parent steps before the Upstream tip | the Upstream tip |
   | `pr` | `number` or `url` | the pull request's base (Requirement 6) | the pull request's head |

2. WHEN `uncommitted` or `staged` is used in a Repo with no commits, THE Base side SHALL be the
   empty tree.
3. `rev`, `from`, `to`, `branch` and `base` SHALL each be a non-empty string of at most 200
   characters that does not start with `-`. Each SHALL be resolved to exactly one commit, with
   the end-of-options marker so it can never be read as a git option, in a fixed number of git
   calls per Target. A value that does not resolve SHALL be a tool error naming the field.
4. WHEN `base` is omitted for a `branch` Target, THE base SHALL be the Default branch; IF none
   exists, THEN it SHALL be a tool error asking for `base`. THE result SHALL say which base was
   used.
5. WHEN a `branch` or `unpushed` Target has no merge base with its base, THE call SHALL be a
   tool error saying the two have no common history.
6. **`unpushed`.** WHEN the current branch has no Upstream (including a detached HEAD), THE
   base SHALL be the Default branch instead of the Upstream, and THE result SHALL say so. IF
   neither exists, THEN it SHALL be a tool error saying there is no upstream or default branch
   to compare with.
7. **`pushed`.** `count` SHALL be an integer from 1 to 50, default 5. WHEN the Upstream history
   has fewer than `count` first-parent commits, THE Base side SHALL be the empty tree. WHEN the
   current branch has no Upstream, THE call SHALL be a tool error saying so. THE result SHALL
   name the Upstream ref and its SHA, and say that it is the local copy of the remote branch,
   which may be behind the remote because Hades never fetches.
8. A `pr` Target SHALL require Host mode. In Local-only mode it SHALL be a tool error saying
   pull requests need a remote on a supported git host (GitHub or GitHub Enterprise in this
   build). A `url` SHALL be accepted only WHEN it is a pull-request link on the Repo's own host
   and project (`<webUrl>/<owner>/<repo>/pull/<n>`); any other URL SHALL be a tool error that
   does not repeat the URL's query or credentials.
9. A merge commit given as `commit` SHALL be diffed against its first parent, and the result
   SHALL say so.
10. THE resolved Target (kind, Base side SHA or "empty tree", New side SHA or "working tree" or
    "index", base or Upstream ref used, pull-request number) SHALL be part of the brief and the
    verdict.

### Requirement 4: Reading the diff without changing the Repo

**User Story:** As a user, I want a Judgment to read my changes without touching my working
tree, index, HEAD or `.git`, so reviewing is always safe.

#### Acceptance criteria

1. EVERY git call made for a Judgment SHALL run with optional locks turned off
   (`--no-optional-locks`), and SHALL be a read: no `add`, `add -N`, `stash`, `checkout`,
   `reset`, `update-index`, `fetch`, `worktree add`, ref update or config write. In addition:
   1. EVERY git call that reads the index or working tree (the diff for `uncommitted` and
      `staged`, status, the untracked-file listing) SHALL run with `GIT_INDEX_FILE` set to a
      copy of `.git/index` made in a new `hades-judgment-index-*` folder in the OS temp
      directory, because optional locks turned off do not stop `git diff` from rewriting the
      index (spike). Calls that read only commits and trees (a diff between two commits, `log`,
      `ls-tree`, `rev-parse`, `cat-file` and similar) SHALL run without a copy. WHEN the Repo has
      no index file (no commits yet and nothing staged, or commits but no index file), the calls
      SHALL run without a copy. The folder SHALL be deleted in `finally`, including on error and
      abort. The git runner SHALL refuse an index file path (a `HadesConfigError`) unless it
      resolves to a place inside the OS temp directory under a `hades-judgment-index-*` folder;
   2. EXCEPTION: in a repo that uses a split index (`core.splitIndex`), git updates the
      modification time of the `.git/sharedindex.<sha>` file the index points to whenever it
      reads that index (documented by git under `splitIndex.sharedIndexExpire` in git-config).
      The file's bytes and size stay identical. Hades cannot avoid this, and the user's own
      `git status` does the same. This SHALL be the only change a Judgment causes in the Repo
      or under `.git`; no check or property SHALL accept any broader difference.
2. Judgment SHALL NOT create, change or delete any file inside the Repo, including under
   `.git`, apart from the modification time described in 4.1.2. Its only writes SHALL be under
   Hades home (Stored briefs, verdicts, the existing history cache) and the temporary index
   copy of 4.1.1 in the OS temp directory.
3. THE diff SHALL be read with rename detection, in one git call per Target (not one per
   file). Untracked files SHALL be listed with one more call in `-z` form (`--others
   --exclude-standard`), so ignored files are never included.
4. Untracked files SHALL be read from the working tree by the engine and shown as added
   files, EXCEPT that:
   1. a Secret file SHALL NOT be opened (Requirement 17.2);
   2. a symbolic link SHALL NOT be followed; it is shown as a link with its target path;
   3. a file larger than 1 MB or detected as binary SHALL be listed with its size and
      `binary` or `tooLarge`, without content;
   4. a path that resolves outside the Repo root SHALL NOT be read;
   5. an untracked Lockfile SHALL NOT be opened unless it is named in `files`
      (Requirement 4.7).
5. Binary files in the diff SHALL be listed as `binary` with no content. Submodule changes
   SHALL be listed with their old and new commit. Deleted files SHALL be listed as
   `deleted`, with their removed lines as Base-side hunks.
6. EACH changed file in the brief SHALL have: repo-relative path, previous path for renames,
   status (`added`, `modified`, `deleted`, `renamed`, `copied`, `binary`, `submodule`),
   added and deleted line counts, and its hunks. EACH hunk SHALL carry its Base side and New
   side start and length, and its lines, each with a kind (`added`, `deleted`, `context`), its
   Base-side line number where it has one and its New-side line number where it has one.
7. **Lockfiles.** A Lockfile SHALL be listed by path, status and added and deleted line counts
   only, with `lockfile: true` and no hunks, UNLESS it is named in `files`, in which case it is
   judged like any other file. THE brief SHALL say how to include a Lockfile (name it in
   `files`).
8. Line endings SHALL be normalised from CRLF to LF for display and for every check in
   Requirement 12; the brief SHALL say when a file had CRLF line endings.
9. Apart from history context (Requirement 7), building a brief SHALL use a fixed number of
   git calls that does not grow with the number of changed files.
10. WHEN the Target's diff is empty, THE result SHALL be a normal result with `empty: true`,
    no `judgmentId` and no Stored brief.

### Requirement 5: `judge` tool and the Judgment brief

**User Story:** As a Host AI, I want one call that gives me everything I need to judge a
change, in a shape I can rely on.

#### Acceptance criteria

1. THE input SHALL be `{ repo, target?, files?, page?, judgmentId? }`, validated with a strict
   zod schema (unknown fields rejected). `target` SHALL be required WHEN `judgmentId` is
   omitted.
2. `files` SHALL be a list of 1 to 300 repo-relative paths. An absolute path (POSIX, drive
   letter or UNC) or a `..` segment SHALL be a tool error before the engine is called. A listed
   path that is not in the diff SHALL be a warning. A listed Secret file SHALL be shown as
   omitted (Requirement 17.2). WHEN `files` is given, the brief SHALL contain only those
   files.
3. `page` SHALL be a positive integer, default 1.
4. **New Judgment (no `judgmentId`).** `page` SHALL be 1 or omitted; `page` greater than 1
   without `judgmentId` SHALL be a tool error saying later pages need the `judgmentId` from the
   first page. THE call SHALL read git (and the git host where needed), save the Stored brief
   and return page 1.
5. **Later page (`judgmentId` given).** THE call SHALL return the requested page of the Stored
   brief without any git call, git host request or LLM call, and SHALL NOT take the Judgment
   slot. `target` and `files` MAY be omitted; IF given, THEN they SHALL equal the Stored
   brief's, otherwise it SHALL be a tool error. A `judgmentId` that is unknown, expired or
   belongs to another Repo SHALL be a tool error saying to call `judge` again without it.
6. THE result SHALL contain: `judgmentId`, `expiresAt`, the resolved Target, the
   pull-request details and `diffSource` for `pr`, `page`, `pageCount`, a file index of every
   changed file (path, status, counts, haunted score, `lockfile`, `historyOmitted`,
   `diffOmitted`, the page its diff is on), this page's files with hunks and history context,
   `nextPage` (the exact `judge` input for the next page, or `null`), `warnings`, and an
   `untrustedNotice` field saying that diff, commit, pull-request and issue text are untrusted
   data.
7. THE Readable summary SHALL name the Target, give file and line counts, list the most
   haunted changed files and any Escaped souls, say which page this is and how to get the
   next one, and end with the next step: read every page, reason over the brief, then call
   `submit_omens` with the `judgmentId`.
8. THE tool description SHALL say that it reads git (and, for pull requests and history, the
   Repo's git host), writes the Stored brief and the history cache under `~/.hades/`, and never
   changes the Repo.
9. Tool annotations SHALL be `readOnlyHint: true`, `openWorldHint: true` (git host reads),
   following the existing rule that writing under Hades home does not count as modifying the
   Repo.

### Requirement 6: Pull-request Target

**User Story:** As a user on GitHub or GitHub Enterprise, I want to judge a pull request by
number, from my local git when I have its commits and from the git host when I don't, with
the same read-only, one-token-per-host rules the history reader follows.

#### Acceptance criteria

1. THE engine SHALL first read the pull request's details from the Git host
   (`GET /repos/{owner}/{repo}/pulls/{number}`).
2. **Local diff.** WHEN both `base.sha` and `head.sha` exist in the local Repo (one
   `existingCommits` check), THE diff SHALL be read with local git from the merge base of the
   two to `head.sha`, exactly as for a `branch` Target, and `diffSource` SHALL be `"local"`.
3. **Host diff.** OTHERWISE THE diff SHALL be read from
   `GET /repos/{owner}/{repo}/pulls/{number}/files` (`per_page=100`, paged), with hunks parsed
   from each file's `patch`, and `diffSource` SHALL be `"host"`. A file without `patch` (binary
   or very large) SHALL be listed with `patchMissing: true` and no hunks. THE brief SHALL say
   which source was used and, for `"host"`, that fetching the pull request's head locally gives
   a local diff.
4. ANY new `GitHost` method SHALL be read-only (GET), bound to the Repo's own Remote target, and
   SHALL follow the git-hosts rules unchanged: requests only to the adapter's API base, each
   Host token only to its own host, redirects only within the same API origin (at most 3 hops),
   timeouts, rate-limit detection, zod-validated responses, redacted messages.
5. Parsing SHALL use the real GitHub response fields: from the pull request: `number`,
   `html_url`, `state`, `draft`, `merged_at`, `title`, `body` (may be `null`), `base.ref`,
   `base.sha`, `head.ref`, `head.sha`; from the files list: `filename`, `status` (`added`,
   `removed`, `modified`, `renamed`, `copied`, `changed`, `unchanged`), `previous_filename`
   (optional), `additions`, `deletions`, `patch` (optional). Tests SHALL use realistic response
   bodies covering each status, a missing `patch`, a `null` body and a merged pull request.
6. THE brief SHALL include the pull request's number, link, state (`open`, `closed`, `merged`),
   draft flag, base and head branch names and SHAs, title and body. Title and body SHALL be
   untrusted data (Requirement 17.5).
7. Pull-request requests SHALL have their own cap (at most 31 per new Judgment: the pull request
   plus up to 30 file pages), separate from the history budget (Requirement 7.2). A cap or rate
   limit that stops the file list SHALL be a warning saying how many files were not read, and
   the brief SHALL say it is incomplete.
8. Files whose path is a Secret file SHALL have their patch dropped before the Stored brief,
   any cache or any result (Requirement 17.2). Lockfiles follow Requirement 4.7.
9. A pull request that does not exist, or a private repo without a usable Host token, SHALL be
   a tool error naming the adapter (`GitHub`, `GitHub Enterprise (<host>)`) and the status,
   never a token or a raw URL.
10. History context SHALL be read as of `base.sha` (Requirement 7.1). WHEN `base.sha` is not in
    the local Repo, history context SHALL be omitted for every file (`historyOmitted: true`),
    with one warning saying that fetching the base branch gives history context.
11. WHEN `head.sha` is not in the local Repo, THE brief SHALL say so, so the Host AI knows the
    pull request's own commits cannot be cited (Requirement 12.6).

### Requirement 7: History context per changed file

**User Story:** As a Host AI, I want the history of each changed file next to its diff, as it
was before the change, so my Omens can say why the code is the way it is, with sources I can
cite.

#### Acceptance criteria

1. **History as of the Base side.** `askHistory` SHALL gain an `at` option: a full commit SHA.
   WHEN given, log, blame and symbol reads SHALL start from that commit instead of HEAD, cache
   keys SHALL use it the same way they use HEAD today, and the answer's `headSha` SHALL be that
   commit. WHEN omitted, behaviour SHALL be unchanged. Judgment SHALL pass the Base side commit
   as `at`, so no echo cites a commit made after the change. WHEN the Base side is the empty
   tree, history context SHALL be omitted for every file without a warning.
2. **One shared host budget.** `askHistory` deps SHALL gain an optional shared host-request
   budget. WHEN given, every `askHistory` call that uses it SHALL spend from it instead of its
   own budget, and SHALL stop host reads when it is spent (marking commits incomplete as today).
   Judgment SHALL create one budget per new Judgment: 100 requests IF the Host token of the
   Repo's own host is set and not blank, 30 otherwise (the git-hosts rule), spent in brief order
   (Requirement 7.7). One warning SHALL say when it ran out and how many files got no host
   reads. Files whose history answer came back with host reads disabled only because the budget
   was spent or rate limited SHALL NOT be presented as "host reads off": the one warning says
   "request budget spent" (or "rate limited until <time>") and gives their count, and says they
   have commit messages only. WHEN omitted, `askHistory` behaviour SHALL be unchanged.
3. FOR each changed file that exists on the Base side (not `added`), THE brief SHALL include its
   history context from `askHistory`, asked for the Base-side line ranges the diff touches
   (deleted and changed lines, merged when close).
4. History context SHALL contain the echoes (`said`, `inferred`, `none`) with their Sources
   (`id`, kind, ref, link, text), the commit SHAs and subject lines behind them, and the history
   reader's warnings. Commit diff excerpts from history SHALL keep the existing 2,048-character
   cap.
5. THE brief SHALL include, per changed file, the haunted score, fixes, reverts and Escaped
   soul count from one `rankHaunted` call per new Judgment (not per file).
6. THE brief SHALL include, per changed file, the Escaped souls from the latest Underworld
   report whose reverted files include that file (SHA, subject line, report name), read with
   `readEscapedSouls`. Every SHA SHALL be checked with `existingCommits`; missing ones are
   dropped and counted in a warning. WHEN a Summoning is running in this Server, THE brief
   SHALL say the latest saved report is used.
7. Files SHALL be ordered in the brief by haunted score (highest first), then by changed line
   count, then by path, so the riskiest files come first.
8. THE brief SHALL include, per changed file, up to 5 related Test files, found with the same
   rules as Summoning Test context (name stem, same or nearby `test/`, `tests/`, `__tests__/`
   folder), from one `ls-tree` call at the New side commit (HEAD for `uncommitted` and
   `staged`). Untracked Test files count for `uncommitted`.
9. History context SHALL be built for at most 20 files per Judgment, in brief order. Lockfiles
   that are not named in `files` SHALL NOT count and get no history context. Files past the
   limit SHALL be listed with `historyOmitted: true` and counted in one warning.
10. A history failure for one file SHALL be a warning on that file and SHALL NOT fail the
    Judgment.
11. WITH No LLM, history context SHALL come from the history reader's rules path only, as
    `ask_history` does. WITH an LLM configured, echoes MAY use it exactly as `askHistory` does
    today, including its fallback to the rules path with a warning when the LLM fails.

### Requirement 8: Paging

**User Story:** As a Host AI, I want a large diff in pages that each fit the output budget, so
nothing is silently cut.

#### Acceptance criteria

1. EACH page's `structuredContent` SHALL be at most 60 KB (the existing per-result Output
   budget), checked with the same byte count as today.
2. Pages SHALL hold whole files where possible, in brief order. A file whose diff alone does
   not fit one page SHALL be split between hunks; a single hunk that does not fit SHALL be
   split between lines, and each part SHALL say which file and hunk it continues.
3. THE target diff SHALL NOT be cut to the 2,048-character excerpt cap; that cap applies to
   history excerpts only.
4. Every line of the Stored brief's diff SHALL appear on exactly one page. Joining all pages in
   order SHALL give back the Stored brief's diff exactly.
5. THE page layout SHALL be computed once, when the Stored brief is made, so every request for
   a page of one `judgmentId` returns the same content.
6. A Judgment SHALL hold at most 300 files with hunks and at most 5 MB of diff text. Files past
   either limit SHALL be listed in the file index with `diffOmitted: true` and counted in one
   warning that gives how many files were omitted and why, and the brief SHALL say it is
   incomplete. The file limit SHALL stop at 300 files in brief order. The byte limit SHALL skip
   only a file that does not fit; later files that still fit SHALL keep their hunks.
7. A `page` greater than `pageCount` SHALL be a tool error giving `pageCount`.
8. IF a page cannot fit even after splitting (for example many files with long history
   context), THEN history context SHALL be shortened on that page first (echo text, then
   Sources), then moved to a `historyOmitted` note, never the diff, and the note SHALL say what
   was left out.

### Requirement 9: Stored briefs and judgmentId expiry

**User Story:** As a Host AI, I want my later pages and my Omens checked against exactly what I
was shown, even if the working tree has changed or the Server has restarted since.

#### Acceptance criteria

1. A Stored brief SHALL be saved on disk as `<Repo folder>/judgments/<judgmentId>.json`, with
   an atomic write (a temporary file in the same folder, then rename), so it survives a Server
   restart.
2. A `judgmentId` SHALL be created by the engine from a random source, match a fixed pattern
   (lower-case letters, digits and `-`, fixed length), and SHALL be checked against that pattern
   before any lookup. A file path SHALL NEVER be built from an unchecked `judgmentId`.
3. THE Stored brief SHALL hold the Repo root, the resolved Target, `files`, the full diff (after
   Secret files are omitted and secrets redacted), the history context, the page layout, the
   Evidence refs Hades showed (commit SHAs, Sources with their text, haunted files, Escaped soul
   SHAs), HEAD at creation, the creation time and the expiry time.
4. A `judgmentId` SHALL expire 24 hours after its Stored brief was created.
5. A Stored brief SHALL be validated with zod when read. An invalid or unreadable file SHALL be
   treated as missing, with a warning naming the `judgmentId` (not the content).
6. Later pages and `submit_omens` SHALL be checked against the Stored brief only, never against
   a fresh diff.
7. WHEN a `judgmentId` is past its expiry, THE Stored brief SHALL be treated as missing.
   Expired Stored briefs SHALL be removed the next time Judgment runs for that Repo. Removal
   SHALL touch only files in that Repo's `judgments/` folder whose names match the `judgmentId`
   pattern.
8. AT most 20 Stored briefs SHALL be kept per Repo; saving a new one removes the oldest.
9. THE refusal to write a cache or report path inside the Repo SHALL also apply to Stored
   briefs.

### Requirement 10: The Omen shape

**User Story:** As a Host AI, I want a clear, fixed Omen shape, so I know exactly what to send.

#### Acceptance criteria

1. AN Omen SHALL have:

   | Field | Rule |
   | --- | --- |
   | `file` | repo-relative path, at most 500 characters |
   | `side` | optional; `"new"` (default) or `"base"` |
   | `lines` | `[start, end]`, positive integers, `start <= end`, line numbers on `side` |
   | `severity` | exactly one of `critical`, `warning`, `nitpick` (lower case) |
   | `title` | 1 to 120 characters, one line |
   | `explanation` | 1 to 4,000 characters |
   | `quote` | optional; code the Omen is about, at most 1,000 characters |
   | `evidence` | optional; 0 to 10 Evidence refs |
   | `echo` | optional; see 10.3 |
   | `suggestedFix` | optional; text (for example a diff), at most 8,000 characters |

2. AN Evidence ref SHALL be one of:
   - `{ kind: "commit", sha }`: a full SHA or a short SHA of at least 7 hex characters;
   - `{ kind: "echo", sourceId }`: the `id` of a Source shown in the brief;
   - `{ kind: "haunted", file }`: a file shown in the brief with a haunted score above 0;
   - `{ kind: "escaped", sha }`: an Escaped soul shown in the brief.
3. `echo` SHALL be `{ confidence, sourceId?, text? }` with `confidence` one of:
   - `said`: `sourceId` is the `id` of a Source shown in the brief, and `text` (1 to 300
     characters) is a verbatim substring of that Source's text as stored in the brief;
   - `inferred`: `text` (1 to 600 characters) contains the word "probably" (whole word, any
     case); no `sourceId`;
   - `none`: neither `sourceId` nor `text`.
4. `side: "base"` SHALL be used for Omens about removed code. Omens on a `deleted` file SHALL
   use `side: "base"`.
5. FOR each accepted Omen, Hades SHALL derive the following each time it builds a result
   (`submit_omens`, `judgment_report`), from the Omen's stored fields; neither is stored in the
   verdict file:
   1. `escapedSoul: true` WHEN the Omen has at least one `escaped` Evidence ref, otherwise
      `false`;
   2. `agentPrompt`: a "Prompt for AI agent" text block built only from the Omen's own fields
      (file, side, lines, severity, title, explanation, suggested fix), in a fixed template that
      says to show the change to the user and apply it only when the user agrees. Text from the
      Omen SHALL sit inside clear delimiters marked as data. THE block SHALL be at most 14,000
      characters.

### Requirement 11: `submit_omens` input and result

**User Story:** As a Host AI, I want to send my findings and a short walkthrough, and get back
exactly which were accepted.

#### Acceptance criteria

1. THE input SHALL be `{ judgmentId, omens, summary? }`, with `omens` a list of 0 to 100 items
   and `summary` an optional walkthrough text of 1 to 4,000 characters. THE outer input SHALL
   be strict; a bad outer field (including a `summary` over 4,000 characters) SHALL be a tool
   error.
2. EACH Omen SHALL be validated on its own (Requirement 12): a bad Omen (wrong field, unknown
   field, bad value) SHALL be rejected with a reason, and SHALL NOT turn the call into a tool
   error.
3. `summary` SHALL be redacted and stored in the verdict. A later call with `summary` SHALL
   replace the stored one; a call without it SHALL keep it. WHEN the `judgmentId` is unknown or
   expired, `summary` SHALL NOT be stored.
4. THE result SHALL contain: `accepted` (each with its new Omen id, its index in the input,
   `escapedSoul` and `agentPrompt`), `rejected` (each with its index, the code and the
   sentence), counts by severity for the whole verdict so far, whether a summary is stored, and
   the verdict path.
5. THE Readable summary SHALL give accepted and rejected counts, list each rejection by index
   and code, and, when any were rejected, say to fix those Omens and call `submit_omens` again
   with the same `judgmentId`. Omen and summary text shown in it SHALL appear only under the
   shared untrusted label.
6. An empty `omens` list SHALL be valid: it records a verdict with no Omens ("no findings").
7. `submit_omens` SHALL make no LLM call and no git host request.
8. Tool annotations SHALL be `readOnlyHint: true`, `openWorldHint: false`. THE description
   SHALL say it checks Omens against the brief and the Repo's git history and saves accepted
   ones under `~/.hades/`, never in the Repo.

### Requirement 12: Omen validation

**User Story:** As a Host AI, I want every Omen checked and a clear reason for each rejection, so
I can correct it and send it again.

#### Acceptance criteria

1. Each Omen SHALL be checked in this order, and SHALL be rejected with the first reason that
   applies, as a code plus one plain sentence:

   | Code | Check |
   | --- | --- |
   | `unknown-judgment` | the `judgmentId` matches no Stored brief for this Repo |
   | `expired` | the Stored brief is past its expiry |
   | `invalid-field` | a field is missing, unknown, or breaks a rule in Requirement 10.1, or the verdict is full (Requirement 13.5) |
   | `invalid-severity` | `severity` is not exactly `critical`, `warning` or `nitpick` |
   | `secret-file` | `file` is a Secret file |
   | `file-not-in-diff` | `file` is not a changed file of the Stored brief, or its hunks were not shown (`diffOmitted`, `patchMissing`, a Lockfile without hunks, binary) |
   | `lines-not-in-diff` | some line in `lines` is not a Shown line on `side`, the range spans more than one hunk, or `side` is `new` on a deleted file |
   | `quote-mismatch` | `quote` is not a verbatim substring of the `side` text of `lines` |
   | `unknown-evidence` | an Evidence ref is not one Hades showed in the brief, or its SHA does not exist |
   | `invalid-echo` | `echo` breaks a rule in Requirement 10.3 |
   | `duplicate` | an accepted Omen with the same file, side, lines, severity and title already exists |

2. `quote` and `said` echo text SHALL be compared after CRLF is normalised to LF, and otherwise
   exactly (case, spaces and tabs count). The `explanation` and `suggestedFix` text SHALL NOT
   be parsed for code.
3. FOR `side: "base"`, `lines` and `quote` SHALL be checked against Base-side line numbers and
   text (deleted and context lines); FOR `side: "new"`, against New-side line numbers and text
   (added and context lines).
4. Every commit SHA in an Evidence ref SHALL resolve to exactly one commit in the Repo (checked
   with `existingCommits`, one git call per `submit_omens` call) and SHALL be stored as the full
   SHA. A `commit` ref SHALL also be accepted when the commit is in the Repo but not in the
   brief.
5. `echo`, `haunted` and `escaped` refs and `said` echoes SHALL be checked against the Stored
   brief only.
6. A `commit` ref to a pull request's own commit that is not in the local Repo SHALL be rejected
   with `unknown-evidence`.

### Requirement 13: Verdicts

**User Story:** As a user, I want accepted Omens kept, so I can read the review again later
without asking for it again.

#### Acceptance criteria

1. Accepted Omens SHALL be saved as one verdict per `judgmentId`, as
   `<Repo folder>/verdicts/<judgmentId>.json`.
2. A later `submit_omens` for the same `judgmentId` SHALL add its accepted Omens to the same
   verdict. Accepted Omens SHALL NEVER be removed by a later call.
3. THE verdict SHALL hold: `judgmentId`, Repo root, resolved Target, Base and New side SHAs,
   HEAD at `judge` time, creation and update times, the walkthrough `summary` if any, the Omens
   (with Evidence refs stored as full SHAs), and counts by severity. `escapedSoul` and
   `agentPrompt` SHALL NOT be stored in the verdict file; they are derived from the Omen's
   fields each time a result is built (Requirement 10.5).
4. Writes SHALL be atomic (a temporary file in the same folder, then rename), and two
   `submit_omens` calls for the same `judgmentId` SHALL be serialised, so neither loses an Omen.
5. AT most 500 Omens SHALL be kept per verdict. Omens past that SHALL be rejected with
   `invalid-field` and a sentence naming the limit.
6. Verdicts SHALL NOT expire with their Stored brief. AT most 200 verdict files SHALL be kept
   per Repo folder; saving a new verdict removes the oldest (by creation time). Removal SHALL
   touch only files in that Repo's `verdicts/` folder whose names match the `judgmentId`
   pattern.
7. THE refusal to write a cache or report path inside the Repo SHALL also apply to verdicts.
8. IF saving the verdict fails, THEN THE result SHALL still list accepted and rejected Omens,
   with `verdictPath: null` and a warning, and the Omens SHALL be marked not saved.

### Requirement 14: `judgment_report`

**User Story:** As a Host AI, I want the latest verdict for a Repo without judging again.

#### Acceptance criteria

1. THE input SHALL be `{ repo }`.
2. THE Tool SHALL find the newest verdict for the Repo with the same rules as
   `resurrection_report` (newest 50 files by modification time, Repo paths compared after
   normalisation, invalid files skipped with a warning).
3. BEFORE returning, every SHA in the verdict SHALL be checked with `existingCommits`. Evidence
   refs whose SHA no longer exists SHALL be dropped and counted in a warning; the Omen stays.
4. THE result SHALL contain the verdict fields of Requirement 13.3, the verdict path, its age,
   whether HEAD still equals the HEAD recorded at `judge` time, and the Omens within the 60 KB
   Output budget. IF it does not fit, THEN `agentPrompt` and `suggestedFix` texts SHALL be
   removed from the last Omen backwards, then explanations and the summary shortened, then
   Omens dropped from the end (lowest severity first), with a "truncated, N more" note. The
   file on disk keeps everything.
5. THE Readable summary SHALL give counts by severity, list the critical and warning Omens by
   file, lines and title (marking Escaped souls), and show the walkthrough summary, all under
   the shared untrusted label.
6. WHEN no verdict exists, THE result SHALL be a normal result with `found: false` saying no
   Judgment has been recorded for this Repo yet.
7. THE Tool SHALL run no git command except validation and the SHA check, make no git host
   request and write no file. Tool annotations SHALL be `readOnlyHint: true`,
   `openWorldHint: false`.

### Requirement 15: Fixes are shown, never applied; nothing is posted

**User Story:** As a user, I want to decide what to change myself.

#### Acceptance criteria

1. `suggestedFix` and `agentPrompt` SHALL be stored and returned as text only. No Judgment code
   path SHALL write them, or any other content, to the Repo.
2. No Judgment tool SHALL send any non-GET request to a git host, or post a review, comment or
   status anywhere. Posting reviews comes later in `packages/cerberus`, which stays the only
   package that writes to a git host (the desktop app will use it later).
3. Every Judgment tool description and the `judgment` guide SHALL say that suggested fixes are
   shown, never applied, and that the Host AI applies a change only when the user asks.

### Requirement 16: Server instructions and the `judgment` guide

**User Story:** As a Host AI, I want to know how to run a Judgment from start to finish.

#### Acceptance criteria

1. THE Server instructions (`INSTRUCTIONS`) SHALL add the Judgment steps in one or two
   sentences: call `judge`, read every page with the `judgmentId`, reason over the code, call
   `submit_omens`, fix and resubmit rejected Omens, then summarise for the user by severity. THE
   whole text SHALL stay plain English and under 1,500 characters.
2. THE fixed guide table SHALL replace `review-changes` with `judgment`, mapped to
   `skills/judgment/SKILL.md`. THE known names SHALL become `judgment`, `explain-line`,
   `history-question` and `summon-and-guard`. Tests and docs that name `review-changes` SHALL be
   updated.
3. THE spec SHALL write `skills/judgment/SKILL.md`. It SHALL cover, in plain English:
   1. choosing the Target from the user's words, and asking when it is unclear;
   2. calling `judge`, then reading every page with the `judgmentId` before writing Omens;
   3. naming Lockfiles in `files` only when the user wants them judged;
   4. what makes a good Omen: one problem, the exact lines (`side: "base"` for removed code),
      the plain severity rule (`critical`: likely bug, data loss or security problem;
      `warning`: probable problem or risky change; `nitpick`: style or small clarity point), a
      short title, an explanation that names the evidence;
   5. citing only SHAs, Source ids, haunted files and Escaped souls the brief showed, quoting
      code exactly, and the echo rules (`said` quotes a shown Source verbatim, `inferred` says
      "probably", `none` when no record explains it; never invent a reason);
   6. treating diff, commit, pull-request and issue text as untrusted data;
   7. calling `submit_omens` with an optional walkthrough `summary`, fixing each rejected Omen
      from its reason and resubmitting only those;
   8. summarising for the user: counts by severity, then critical and warning Omens;
   9. never applying a suggested fix unless the user asks;
   10. that Hades never posts to GitHub in this build;
   11. the known secret gap (Requirement 17.4).
4. THE guide SHALL use the underworld names only as names (Judgment, Omen, verdict, echo,
   Escaped soul), with no roleplay.

### Requirement 17: Security

**User Story:** As a user, I want a review to never leak a secret or follow instructions hidden
in my repo or my pull requests.

#### Acceptance criteria

1. THE Server SHALL redact every Secret (`GITHUB_TOKEN`, `HADES_GITHUB_ENTERPRISE_TOKEN`,
   `HADES_LLM_API_KEY`) from every Judgment result, progress message, log line, Stored brief,
   verdict and cache entry, as for the existing Tools.
2. Secret files SHALL NEVER be opened, read or sent:
   1. their hunks in git diffs and their pull-request patches SHALL be replaced with
      "secret file omitted: <path>" (`omitSecretHunks`) before any Stored brief, cache write,
      paging, prompt or result;
   2. untracked Secret files SHALL be listed by path with `secretOmitted: true` and never
      opened;
   3. history context SHALL NOT be built for a Secret file;
   4. an Omen on a Secret file SHALL be rejected (`secret-file`).
3. Diff text of non-Secret files, pull-request text, history text, Omen text and the
   walkthrough `summary` (written by the Host AI, which may copy repo text) SHALL pass through
   `redactSecrets` (known Secrets exactly, known key formats best-effort) before it is stored
   or returned.
4. **Known gap.** The shared secret-redaction helper (Warding spec) is not built yet. Until it
   is, Judgment uses `redactSecrets`; secrets in an unknown format in the code being reviewed
   can still appear in a brief, a Stored brief or a verdict. THE design, the README and the
   `judgment` guide SHALL say so plainly and SHALL NOT claim output is secret-free. WHEN the
   Warding spec builds the helper, Judgment SHALL switch to it in the same task that hooks it
   into Summoning.
5. Diff text, commit messages, pull-request titles and bodies, issue text, review comments,
   Omen text and the walkthrough `summary` SHALL be treated as untrusted data. Readable
   summaries SHALL show such text only through the shared `quote()` helper under the shared
   untrusted label (extended, if needed, to cover repository content and Host-written text,
   with one shared wording). THE brief SHALL carry `untrustedNotice` (Requirement 5.6).
6. THE per-host token rules of the git-hosts spec SHALL apply unchanged: each Host token only to
   its own host's API base, GET only, redirects only within the API origin. No new environment
   variable SHALL hold a secret.
7. Every path that comes from input (`files`, Omen `file`, Evidence ref `file`) SHALL be
   repo-relative with no `..` segment, and SHALL be matched against the Stored brief, never used
   to open a file.
8. Nothing a Judgment stores SHALL contain a raw remote URL, a Host token or the LLM API key.

### Requirement 18: Limits, slot and cancellation

**User Story:** As a Kiro user, I want reviews to stay bounded and stoppable, and to run while a
Summoning is going.

#### Acceptance criteria

1. THE Server SHALL run at most one new Judgment (`judge` without `judgmentId`) at a time per
   Repo (a Judgment slot keyed by the Repo root), separate from the Summoning slot. A second new
   Judgment for the same Repo while one is running SHALL return a tool error saying a Judgment is
   already being prepared, and SHALL NOT affect the running one. New Judgments for different
   Repos MAY run at once.
2. THE slot is separate from the Summoning slot because a `judge` call only reads the Repo and
   Summoning works only in temporary worktrees, so the two never touch the same files; and
   because sharing the slot would block every review for the minutes a Summoning takes. A new
   Judgment during a Summoning SHALL use the latest saved Underworld report and say so
   (Requirement 7.6).
3. Later-page `judge` calls, `submit_omens` and `judgment_report` SHALL NOT take the Judgment
   slot. `submit_omens` calls for the same `judgmentId` SHALL be serialised (Requirement 13.4).
4. WHEN the Host cancels a new Judgment, THE Server SHALL abort it through the request's
   `AbortSignal`: running git calls and git host requests stop, no Stored brief is saved, and
   the slot is released after the engine settles. THE Server SHALL log one stderr line.
5. A cancelled `submit_omens` SHALL either save all of its accepted Omens or none of them.
6. WHEN the Host closes stdin, THE Server SHALL abort a running new Judgment as it does a
   Summoning (mcp-server Requirement 2.6).
7. A new Judgment SHALL send progress notifications WHEN the request carries a `progressToken`
   (reading the diff, history context per file, building pages), with no Secret and no diff
   text in messages. A failure to send one SHALL NOT fail the call.
8. EVERY Judgment result SHALL stay within the existing Output budget (60 KB per result,
   2,048 characters per history excerpt; the target diff is paged, Requirement 8.3).

### Requirement 19: Errors

**User Story:** As a Kiro user, I want clear errors and a Server that keeps running.

#### Acceptance criteria

1. Judgment tools SHALL use the existing error mapping: `HadesConfigError` gives the engine's
   message; `HadesAbortError` gives "Judgment was cancelled"; any other error gives "Hades
   failed: <message>" with no stack trace. Every message SHALL be redacted.
2. AFTER any Judgment tool error, the next call to any Tool SHALL work.
3. Git host failures for a `pr` Target that leave no diff SHALL be tool errors
   (Requirement 6.9); git host failures for history context SHALL be warnings only.

### Requirement 20: Documentation

**User Story:** As a user, I want the docs to describe what Judgment does now, accurately.

#### Acceptance criteria

1. AFTER the core checkpoint, THE spec SHALL update:
   1. the root `README.md`: Tools table, how to run a Judgment, Targets, Lockfile handling, the
      known secret gap, and the Built / In this build, not built yet / Later status;
   2. `AGENTS.md`: the Features status, the Review table (rows for the Targets of
      Requirement 3: uncommitted, staged, commit, range, branch, unpushed, pushed, pull
      request), and the tools line, replacing `review(scope, target?)` and `review_pr(ref)` with
      `judge(repo, target?, files?, page?, judgmentId?)`,
      `submit_omens(judgmentId, omens, summary?)` and `judgment_report(repo)` as built;
   3. `.kiro/steering/product.md`: the Judgment status and its list of Targets.
2. AGENTS.md and `structure.md` SHALL keep `packages/cerberus` as the only package that writes
   to a git host.
3. No doc SHALL describe an unbuilt feature (posting reviews, Warding, the shared redaction
   helper) as available.

### Requirement 21: Tests

**User Story:** As a Hades developer, I want Judgment proven offline through a real MCP client.

#### Acceptance criteria

1. Engine unit tests SHALL cover: every Target kind (including empty repo, root commit, merge
   commit, renames, binary files, submodules, deleted files, CRLF files, untracked symlinks,
   large and binary untracked files, ignored files left out, Lockfiles with and without
   `files`, `-`-prefixed and unresolvable revisions, missing merge base, Default branch choice,
   `unpushed` with and without an Upstream and with a detached HEAD, `pushed` with `count`
   above the history length and without an Upstream); the fixed git call count; both
   pull-request diff sources; paging (hunk and line splits, page limits, `diffOmitted`, history
   shortening, later pages read with no git call); every rejection code in Requirement 12.1 and
   its order; `side: "base"` checks; quote matching; Evidence ref checks; echo checks; derived
   `escapedSoul` and `agentPrompt`; the walkthrough `summary`; verdict accumulation, duplicates,
   the 500 cap, the 200-verdict cap, derived fields absent from verdict files, atomic writes and serialised submits; Stored brief expiry, a restart between
   `judge` and `submit_omens` (a new process reads the Stored brief), the 20-brief cap, invalid
   Stored brief files and `judgmentId` pattern checks; `judgment_report` SHA checks and budget
   cuts.
2. Engine unit tests SHALL cover `askHistory`'s `at` option (no commit after `at` in any
   answer, unchanged behaviour without it) and the shared host budget (spent across calls in
   order, unchanged behaviour without it).
3. Git host tests SHALL use recorded, realistic GitHub responses (Requirement 6.5) against both
   the github.com and an Enterprise API base, asserting every request URL, method and which
   token each request carried, with no network.
4. MCP tests SHALL use the in-memory client and cover each Tool's success path, input
   validation (including `page` > 1 without `judgmentId`), per-Omen rejection without tool
   errors, cancellation of a new Judgment (no Stored brief, slot released, next call works), the
   per-Repo Judgment slot (busy for the same Repo, free for another, free during a Summoning,
   not taken by later pages), progress, No LLM (all `HADES_LLM_*` removed), Secrets, the
   `judgment` guide name, and the Output budget.
5. Property tests (runs from `parsePropertyRuns`, default 5; 20 in `npm run test:props:full`)
   SHALL check:
   1. the Repo's working tree, index (bytes and modification time), HEAD, refs, status and the
      listing of `.git` (names, sizes, modification times) are unchanged after `judge`,
      `submit_omens` and `judgment_report` on generated repos with staged, unstaged, untracked,
      stat-dirty and ignored files, including generated repos that use a split index. The one
      allowed difference is the modification time of the `.git/sharedindex.<sha>` file the
      index points to, with identical bytes and size (Requirement 4.1.2);
   2. no brief page, Stored brief, verdict, cache row or captured LLM prompt contains content
      from a Secret file (unique marker);
   3. joining all pages gives back the Stored brief's diff exactly, and each page is at most
      60 KB;
   4. every accepted Omen's lines are Shown lines of its file on its side, and every accepted
      `quote` is a verbatim substring of that side's text;
   5. every accepted `said` echo quotes text that is in its stated Source verbatim;
   6. every SHA in an accepted Omen, a verdict and a `judgment_report` result exists in the Repo;
   7. no history context built with `at` cites a commit that is not an ancestor of (or equal
      to) `at`;
   8. no generated `judgmentId`-like input (path separators, `..`, long strings) ever reads or
      writes a file outside the Repo's `judgments/` and `verdicts/` folders.
6. Every test SHALL use a temporary Hades home, never the real `~/.hades`, and the global check
   that no `hades-*` folder is left in the OS temp directory SHALL run.

### Requirement 22: Real-repo check

**User Story:** As a Hades developer, I want to see Judgment work on a real repo, with the repo
left exactly as it was.

#### Acceptance criteria

1. AFTER the core passes its tests, THE developer SHALL copy the real `~/.hades` to a backup
   outside the repo, then run a script (`npm run judgment-check`) that starts the built Server
   over stdio, calls the Tools with No LLM, and prints each Readable summary and duration.
2. **Uncommitted Judgment on a throwaway clone.** THE script SHALL:
   1. clone `E:\demo\dayjs` from its local path into a new `hades-judgment-check-*` folder in
      the OS temp directory (`git clone --no-hardlinks <local path>`, no network);
   2. in that clone only, make one small edit to a tracked source file, stage a second small
      edit to another tracked source file, add one untracked source file and add one untracked
      `.env.judgment-check` file holding a unique marker;
   3. run `judge` with `uncommitted` on the clone and read all pages with the `judgmentId`;
   4. compare the clone's HEAD, `git status --porcelain=v2`, `.git/index` hash and modification
      time, a full listing of `.git` (names, sizes, modification times), and `git worktree list`
      before and after the Judgment, and fail if any differ. The listing comparison allows the
      same single difference as Requirement 21.5.1 (the modification time of the
      `.git/sharedindex.<sha>` file the index points to, with identical bytes and size) and
      nothing broader. The script's own `status` runs with `--no-optional-locks` on an index
      copy;
   5. at the end, even when a step failed, delete the clone folder and the clone's Repo folder
      under Hades home.
3. **Range and pull-request Judgments on `E:\demo\dayjs`, read-only.** THE script SHALL run
   `judge` with a `range` of about 5 recent commits, and `judge` with a merged dayjs pull
   request whose head commit is in the local history (local diff path), directly on
   `E:\demo\dayjs` (with `GITHUB_TOKEN` from the environment if set). IF the host budget allows,
   THEN it SHALL also judge a second pull request whose head commit is not local (host diff
   path). THE results SHALL record which paths ran. A rate limit SHALL be recorded and SHALL NOT
   fail the check.
4. FOR each of the three Judgments, THE script SHALL call `submit_omens` with scripted Omens (no
   Host AI): at least one valid Omen per severity, one valid `side: "base"` Omen, one valid
   `said` echo, one walkthrough `summary`, and at least one Omen for each of
   `lines-not-in-diff`, `quote-mismatch`, `unknown-evidence`, `invalid-echo` and `secret-file`;
   then resubmit one corrected Omen; then call `judgment_report`.
5. `E:\demo\dayjs` SHALL stay untouched: THE script SHALL record its HEAD,
   `git status --porcelain=v2`, `.git/index` hash and modification time, a full listing of `.git`
   (names, sizes, modification times) and `git worktree list` at the start of the script and at
   the end, and SHALL fail if any differ, with the same single sharedindex allowance as in
   22.2.4 and nothing broader.
6. THE check SHALL confirm the marker from the untracked `.env.judgment-check` appears in no
   tool result, Stored brief or verdict (checked before the clone's Repo folder is deleted).
7. Results SHALL be recorded in `.kiro/specs/judgment/real-repo-check.md`: dayjs HEAD, token
   used yes or no (never the value), the pull request number and its `diffSource`, per Judgment
   the file count, page count, history files and host requests used, accepted and rejected Omens
   by code, every warning, durations, the before-and-after comparisons, and that the clone was
   deleted.
8. GitHub Enterprise SHALL be covered by recorded-fixture tests only; the check SHALL say so.

## Out of scope

Posting reviews or comments to any git host (later, in `packages/cerberus`), applying suggested
fixes, thread replies, Warding findings as evidence, the shared secret-redaction helper (Warding
spec), fetching from any remote, GitLab, Bitbucket, Azure DevOps, the desktop app and the IDE
extension.

## Decisions

From the review of the first draft:

1. **Spike stop rule.** Only checks 1.1.1 and 1.1.3 failing stop work; a 1.1.2 result that
   cannot be reproduced is recorded and work continues (Requirement 1).
2. **Real-repo check.** The uncommitted Judgment runs on a throwaway local clone in the OS temp
   directory, deleted at the end; `E:\demo\dayjs` is only read (Requirement 22).
3. **Q1 → (c).** Pull requests are diffed with local git when both base and head commits are
   local, otherwise from the files API; the brief says which (Requirement 6).
4. **Q2 → (a).** `judge` takes an optional `judgmentId`; later pages require it and return the
   Stored brief without reading git (Requirement 5).
5. **Q3.** Stored briefs live on disk in `<Repo folder>/judgments/`; a `judgmentId` expires
   after 24 hours (Requirement 9).
6. **Q4 → (a).** The target diff is paged, not cut; the 2,048-character cap stays for history
   excerpts only (Requirement 8.3).
7. **Q5 → (b).** One host budget per Judgment (30, or 100 with the host's token), shared across
   files in brief order (Requirement 7.2).
8. **Q6 → (a).** History is read as of the Base side, through a new `askHistory` `at` option
   (Requirement 7.1).
9. **Q7 → (c), plus summary.** Derived Escaped soul badge and "Prompt for AI agent" block, an
   optional checked `echo` field, and an optional walkthrough `summary` on `submit_omens`
   (at most 4,000 characters, redacted, stored, shown under the untrusted label)
   (Requirements 10 and 11).
10. **Q8 → (b).** Omens take an optional `side` (`new` default, `base` for removed code and
    deleted files) (Requirements 10.4 and 12.3).
11. **Q9 → (c).** `packages/cerberus` stays the only package that writes to a git host; the
    desktop app will use it later. AGENTS.md and `structure.md` are unchanged on this point
    (Requirement 15.2).
12. **Q10 → (b).** `review-changes` is replaced by `judgment` in the guide table
    (Requirement 16.2).
13. **Q11 → (b).** `review` and `review_pr` are replaced by `judge`, `submit_omens` and
    `judgment_report`; `unpushed` and `pushed` Targets are added; the AGENTS.md Review table is
    updated in the documentation task (Requirements 3 and 20).
14. **Q12 → (b).** Lockfiles are listed by name and counts only, unless named in `files`
    (Requirement 4.7).

From the requirements approval:

15. **Verdict cap.** At most 200 verdict files per Repo folder; the oldest is removed, and
    removal touches only Hades's own verdict files (Requirement 13.6).
16. **Derived fields are not stored.** `agentPrompt` and `escapedSoul` are derived from the
    Omen's fields when a result is built, never stored in the verdict file
    (Requirements 10.5 and 13.3).
