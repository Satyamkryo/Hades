# Requirements Document

## Introduction

This document specifies Git Hosts for `packages/engine` (`engine:src/hosts/`), plus the
engine changes the next features need.

Today the engine talks to GitHub directly from `src/github/`, accepts only `github.com`
remotes, and builds `https://github.com/...` links in more than one place. This spec puts
every git host behind one read-only `GitHost` interface, so the engine never knows which
host it talks to. This build ships one adapter: GitHub, for github.com and GitHub Enterprise
Server. GitLab comes later; the interface and the remote parser must allow adding it, but
this spec builds no GitLab adapter.

The same spec aligns the engine with `.kiro/steering/tech.md` and `AGENTS.md` before Judgment,
Warding and Phantom start: one folder per repo under `~/.hades/`, Summoning step 7 (a
suggested test per escaped soul), skipping candidates with nothing to revert, a configurable
git binary, and a `THIRD_PARTY_LICENSES` file.

The engine stays read-only towards every git host: GET requests only. Writing to a host
(posting reviews) is added later in `packages/cerberus` and is out of scope here.

Criteria marked **(optional)** are built only after the core checkpoint and the real-repo
check (Requirement 18) pass. Until then the engine works without them.

### Parts of the history-reader spec this spec replaces

The history-reader spec (`.kiro/specs/history-reader/`) is not rewritten. Where the two
disagree, this spec wins for the parts below; everything else in the history-reader spec
still applies.

| History-reader part | Replaced by |
| --- | --- |
| Glossary: "GitHub mode" | Glossary here: "Host mode", "Local-only mode" |
| Requirement 2.13 ("the GitHub mode") | Requirement 9.1 (`host` field) |
| Requirement 4 (Detect GitHub), all criteria | Requirements 3 and 4 |
| Requirement 5.1, 5.2, 5.4 (endpoint paths written for `api.github.com`) | Requirement 5.2 (paths built by the adapter against its base URL) |
| Requirement 5.2.1 (optional review comments; task 15) | Requirement 8 (core here) |
| Requirement 5.5 (GET only to `https://api.github.com`) | Requirements 5.2 and 5.3 |
| Requirement 5.6 (token only from `GITHUB_TOKEN`) | Requirement 5.4 (one token per host) |
| Requirement 5.7 (`maxGithubRequests`, default 30) | Requirement 7 |
| Requirement 5.9.1 (rate-limit memory key) | Requirement 6.4 |
| Requirement 5.11 (GitHub timeout) and 5.13 (injectable GitHub client) | Requirements 7.1 and 9.3 |
| Requirement 5.12 (redaction and git child environment, `GITHUB_TOKEN` only) | Requirement 5.8 (both host tokens) |
| Requirement 6.3 (rule order, optional review comment) | Requirement 8.4 |
| Requirement 6.13 (`url` values) | Requirement 5.6 (URLs come from the host or the adapter) |
| Requirement 8.1 (cache at `~/.hades/<repo-id>.db`) | Requirement 12.1 |
| Requirement 8.5 (GitHub data, `githubTtlMs`) | Requirements 7.1 and 10 |
| Requirement 9.9 (reports in `~/.hades/reports/`) | Requirement 12.1 |
| Requirement 10.1 (option names `maxGithubRequests`, `githubTimeoutMs`, `githubTtlMs`) | Requirement 7.1 |
| Requirement 10.3 (`deps` GitHub client) | Requirement 9.3 (`deps.host`) |
| Requirement 10.5 (secrets: `GITHUB_TOKEN` and `HADES_LLM_*`) | Requirement 5.4 (adds `HADES_GITHUB_ENTERPRISE_TOKEN`) |
| Requirement 11.1.2 (property: `said` quote in its Source) | Requirement 17.2 (extended to review comments) |
| Requirement 12.6 (`history-check` JSON in `~/.hades/history/`) | Requirement 12.7 |
| Decision 5 (Octokit "only in `packages/github`, later") | Decision 3 here (writes only in `packages/cerberus`) |
| Design sections `github/remote.ts`, `github/types.ts`, `github/client.ts`, `github/context.ts`, and the GitHub parts of `echo/sources.ts`, `echo/build.ts`, `cache/store.ts`, `ask/ask-history.ts` | This spec's design |
| Tasks 15.1 and 15.2 | This spec's tasks |

Two other specs are touched in the same way and are not rewritten either: the report
location in summoning-engine and mcp-server (`~/.hades/reports/`, replaced by Requirement 12),
and in mcp-server `ServerDeps.github`, the `ask_history` output field `github` and the list of
Secrets (replaced by Requirement 11).

### Reused pieces

| Piece | Location | Used for |
| --- | --- | --- |
| `runGit` | `src/git/exec.ts` | every git call (Requirement 15 adds the binary path) |
| `redact()` | `src/report/redact.ts` | removing tokens and the LLM key from messages |
| `existingCommits` | `src/git/verify-shas.ts` | SHA checks |
| `makeTestFileMatcher`, `makeNonCodeMatcher`, `makeSecretFileMatcher`, `selectFiles` | `src/classify/files.ts` | nothing-to-revert, suggested tests, review-comment filtering |
| `omitSecretHunks` | `src/classify/secret-hunks.ts` | diffs in Test context and prompts |
| `readLlmEnv`, `createOpenAiCompatibleClient`, `LlmClient` | `src/llm/` | engine-written Suggested tests |
| `runWithConcurrency` | `src/echo/build.ts` | at most 4 Suggested-test calls at a time |
| `repoId`, `canonicalRoot` | `src/cache/repo-id.ts` | the Repo folder name |
| `parsePropertyRuns` (`HADES_PROPERTY_RUNS`) | `test/helpers/property-runs.ts` | property run counts |

## Glossary

- **Repo**, **Repo root**, **Question**, **History commit**, **Echo**, **Source**, **Candidate**,
  **Test file**, **Non-code file**, **Secret file**: as in the history-reader, summoning-engine
  and mcp-server specs.
- **Git host**: a service that hosts the Repo's remote (GitHub today; GitLab later).
- **Adapter**: the engine code for one kind of Git host, implementing `GitHost`.
- **Remote target**: the result of parsing the `origin` URL: `{ kind, host, baseUrl, webUrl,
  project }`. `kind` is `"github"` in this build. `project` is the host's repo path
  (`owner/repo` on GitHub).
- **Host mode**: the Repo's `origin` parses to a Remote target. Otherwise the Repo is in
  **Local-only mode**.
- **Enterprise host**: the host name of `HADES_GITHUB_API_URL`, when that variable is set and
  valid.
- **Host token**: the token for one host: `GITHUB_TOKEN` for github.com,
  `HADES_GITHUB_ENTERPRISE_TOKEN` for the Enterprise host.
- **Hades home**: `~/.hades` (`os.homedir()`), overridable in tests only.
- **Repo folder**: `<Hades home>/<repo-id>/`, the one folder that holds everything Hades
  stores for one Repo.
- **Legacy reports folder**: `<Hades home>/reports/`, where reports were saved before this
  spec. **Legacy cache file**: `<Hades home>/<repo-id>.db` (with `-wal` and `-shm`).
- **Escaped soul**: a Summoning entry labelled `escaped`.
- **Test context**: the data a host AI needs to write a test that catches one Escaped soul
  (Requirement 13.2).
- **Suggested test**: a test written by the engine LLM for one Escaped soul. It is shown and
  stored, never added to the Repo.
- **Nothing to revert**: a Candidate whose changed files contain no Source file once Test
  files and Non-code files are removed.

## Requirements

### Requirement 1: Windows spike for the report moves

**User Story:** As a Hades developer, I want the file operations the migration relies on
checked on this Windows machine first, so a move can never overwrite or lose a report.

#### Acceptance criteria

1. THE first implementation task SHALL check, on the development machine (Windows, Node 24),
   in the OS temp directory only:
   1. the no-overwrite move the design chooses fails with an error, and changes neither
      file, WHEN the destination already exists;
   2. a moved file keeps its modification time (reports are ordered by mtime);
   3. Node's `fetch` with `redirect: "manual"` returns the 3xx status and its `Location`
      header to the caller (needed for Requirement 5.3), checked against a local HTTP server.
2. THE spike SHALL record in `.kiro/specs/git-hosts/spike.md` the Node version, each check
   and its result.
3. IF any check fails, THEN work SHALL stop after recording it, and SHALL NOT continue until
   the user decides how to proceed.

### Requirement 2: Hosts module and names

**User Story:** As a Hades developer, I want one place and one set of names for git hosts,
so adding GitLab later touches one adapter, not the whole engine.

#### Acceptance criteria

1. THE engine SHALL move `src/github/` to `src/hosts/`, with these files: `types.ts`
   (interface and result types), `remote.ts` (Requirement 3), `config.ts` (Requirement 4),
   `github.ts` (the GitHub adapter, Requirement 5), `create.ts` (Requirement 6), `context.ts`
   (from `github/context.ts`, Requirement 6). `src/github/` SHALL NOT exist afterwards.
2. THE engine SHALL rename `GhPull` to `HostPull`, `GhIssue` to `HostIssue`, `GhResult` to
   `HostResult`, `GhReviewComment` to `HostReviewComment`, and `GithubClient` to `GitHost`.
   No old name SHALL remain in the engine or the MCP server.
3. `HostPull` SHALL have a `kind` field: `"pr"` (GitHub pull request) or `"mr"` (GitLab
   merge request, used by the later adapter). The GitHub adapter SHALL always set `"pr"`.
4. `GitHost` SHALL be read-only. It SHALL expose only: the host `kind`, a display `name` for
   messages, the `host` name, the `project`, `commitPulls(sha)`, `reviewComments(pull)`,
   `issue(number)`, `commitUrl(sha)` and `pullUrl(number)`. An adapter instance SHALL be bound
   to one Remote target, so callers never pass owner, repo or project.
5. THE engine SHALL NOT contain any method, request or code path that writes to a git host.
   The write side is added later in `packages/cerberus`.
6. Code outside `src/hosts/` SHALL NOT branch on the host kind, and SHALL NOT import
   `src/hosts/github.ts` directly; it SHALL use `GitHost` and `create.ts`.

### Requirement 3: Parse the remote

**User Story:** As a user, I want Hades to recognise my repo on github.com or on my company's
GitHub Enterprise, in any URL form git accepts, and to keep working when it cannot.

#### Acceptance criteria

1. `hosts/remote.ts` SHALL export a pure `parseRemote(url, config)` returning either a Remote
   target `{ kind, host, baseUrl, webUrl, project }` or `{ kind: "local" }`. `config` holds the
   known hosts (Requirement 4); `parseRemote` SHALL NOT read the environment itself.
2. `parseRemote` SHALL accept these forms, each with and without a trailing `.git` and a
   trailing `/`:
   1. HTTPS and HTTP: `https://<host>/<owner>/<repo>` and `http://<host>/<owner>/<repo>`,
      with an optional port (`https://<host>:8443/...`). An `http` remote is only used to
      recognise the host and project; the API and web URLs still come from configuration
      and are always `https`;
   2. scp-style SSH: `[user@]<host>:<owner>/<repo>`;
   3. `ssh://[user@]<host>[:port]/<owner>/<repo>`.
3. Host names SHALL match case-insensitively. A port in the remote SHALL NOT affect which
   host it matches, and SHALL NOT be used to build the API or web URL; those come from the
   configuration only (Requirement 4).
4. A Remote target SHALL be returned only WHEN the host is `github.com` or the Enterprise
   host, AND the path is exactly two segments of `[A-Za-z0-9_.-]+`. A path with more
   segments SHALL be local-only for GitHub (GitLab subgroups are the later adapter's concern).
5. Any other host, an unknown scheme (for example `file://`, `git://`, a local path), an empty URL, or a malformed URL SHALL give `{ kind: "local" }`. THIS SHALL NOT be
   an error or a warning.
6. Credentials in the URL (`https://user:token@host/...`, `http://user:token@host/...`,
   `ssh://user:pass@host/...`) SHALL
   be dropped. THE Remote target SHALL contain no user name, password or token.
7. THE raw remote URL SHALL NEVER appear in warnings, results, logs, errors or the cache.
   Only `host` and `project` from the Remote target may appear.
8. `hosts/remote.ts` SHALL also export `readRemoteTarget(repo, config)`: one
   `git remote get-url origin` call with `allowFail`; a missing `origin` gives
   `{ kind: "local" }`.
9. THE parser SHALL be written so a later GitLab entry adds a host kind and its own path rule
   without changing the forms in 3.2.

### Requirement 4: GitHub Enterprise configuration

**User Story:** As an on-premise user, I want to point Hades at my GitHub Enterprise Server,
so my company repos get echoes from their pull requests too.

#### Acceptance criteria

1. github.com SHALL always be a known host, with API base `https://api.github.com`, web base
   `https://github.com` and Host token `GITHUB_TOKEN`.
2. WHEN `HADES_GITHUB_API_URL` is set and valid, its host name SHALL be the Enterprise host,
   with API base equal to the value without trailing `/` (documented form
   `https://<host>/api/v3`), web base equal to the value's origin (scheme, host and port), and
   Host token `HADES_GITHUB_ENTERPRISE_TOKEN`.
3. `HADES_GITHUB_API_URL` SHALL be invalid IF it does not parse as a URL, its scheme is not
   `https`, its path is empty or `/` (the Enterprise API base always has a path such as
   `/api/v3`), it contains a user name or password, or it contains a query or fragment. AN
   invalid value SHALL be ignored with one warning that names the variable and the reason,
   and SHALL NOT repeat the value. Because credentials are rejected, the variable is not a
   secret and is not redacted.
4. A value whose host is `github.com` or `api.github.com` SHALL be treated as github.com (no
   Enterprise host), with one warning.
5. `hosts/config.ts` SHALL be the one place that reads `HADES_GITHUB_API_URL`,
   `GITHUB_TOKEN` and `HADES_GITHUB_ENTERPRISE_TOKEN`, from the `env` passed in `deps`
   (default `process.env`), and builds the parser `config` and the token per host.

### Requirement 5: GitHub adapter

**User Story:** As a user, I want the GitHub reads to work the same against github.com and
my Enterprise server, without any token ever going to a host it does not belong to.

#### Acceptance criteria

1. `hosts/github.ts` SHALL export `createGithubHost(target, options)` implementing `GitHost`
   for one Remote target, with the API base from the target.
2. THE adapter SHALL send only GET requests, only to its API base, with the endpoints the
   history reader uses today (`/repos/{owner}/{repo}/commits/{sha}/pulls`,
   `/repos/{owner}/{repo}/pulls/{number}/comments?per_page=100`,
   `/repos/{owner}/{repo}/issues/{number}`), each path segment URL-encoded.
3. THE adapter SHALL follow a redirect only WHEN its `Location` resolves to the same origin
   (scheme, host and port) as the API base, at most 3 hops per request, keeping the method GET
   and the token on that origin. A redirect to another origin, a 4th hop, or a 3xx without a
   usable `Location` SHALL be a `HostResult` error whose message names the status, not any
   URL.
4. Each Host token SHALL be sent only to its own host's API base, only as the `Authorization`
   header: `GITHUB_TOKEN` only to `https://api.github.com`, `HADES_GITHUB_ENTERPRISE_TOKEN`
   only to the Enterprise API base. One host's token SHALL NEVER be sent to another host.
   WITHOUT the target host's token, requests SHALL be unauthenticated.
5. THE adapter SHALL keep today's behaviour for timeouts, rate-limit detection (403 or 429
   with `x-ratelimit-remaining: 0`, `retry-after`, or a rate-limit body), 404 and 422 as
   `not-found`, zod-validated responses, `merged = merged_at !== null`, and redacted
   messages.
6. `commitUrl(sha)` SHALL return `<webUrl>/<owner>/<repo>/commit/<sha>` and `pullUrl(n)`
   `<webUrl>/<owner>/<repo>/pull/<n>`. NO other engine file SHALL build a host link; in
   particular `echo/sources.ts` and `echo/build.ts` SHALL get commit URLs from the adapter,
   and the string `github.com` SHALL appear only in `hosts/`.
7. Messages from the adapter SHALL use the adapter `name`: `GitHub` for github.com and
   `GitHub Enterprise (<host>)` for the Enterprise host.
8. Both Host tokens SHALL be removed from the environment of every git child process and of
   every Summoning test and install command, and every engine warning and error SHALL be
   redacted with both tokens and the LLM API key.

### Requirement 6: Adapter picker and host context

**User Story:** As a Hades developer, I want one function that turns a remote into the right
adapter, and the context reader to work with any adapter.

#### Acceptance criteria

1. `hosts/create.ts` SHALL export `createHost(target, options)` that returns the adapter for
   the target's kind, or `undefined` for `{ kind: "local" }`. It is the only place that maps
   a kind to an adapter.
2. `hosts/context.ts` SHALL keep the logic of `github/context.ts` (budget order, PR choice,
   up to 3 linked issues, cache lookups, one summary warning for unreached commits, stop on
   rate limit, deduplicated error warnings, only `ok` and `not-found` cached), taking a
   `GitHost` instead of a client and a target.
3. Every warning from `hosts/context.ts` SHALL name the adapter `name` instead of the word
   "GitHub" (for example `GitHub Enterprise (ghe.example.com) rate limit reached (resets at
   ...)`).
4. THE remembered rate-limit `state` key SHALL include the host (for example
   `host-rate-limited-until:<host>`), so a rate limit on one host never stops reads from
   another.

### Requirement 7: Request budget

**User Story:** As a user with a token, I want Hades to use more of my larger rate limit;
without one, I want it to stay well inside the anonymous limit.

#### Acceptance criteria

1. `askHistory` options SHALL rename `maxGithubRequests` to `maxHostRequests`,
   `githubTimeoutMs` to `hostTimeoutMs` (default 10000) and `githubTtlMs` to `hostTtlMs`
   (default 86400000). THE old names SHALL be rejected by the strict option schema.
2. WHEN `maxHostRequests` is not given, the default SHALL be 100 IF the Host token of the
   Repo's own host is set and not blank, and 30 otherwise. A token for another host SHALL NOT
   count. AN explicit value (including 0, which turns host reads off) SHALL always win.
3. THE budget order and counting rules of the history-reader spec (Requirement 5.7 there)
   SHALL stay the same, with review comments last (Requirement 8.2).

### Requirement 8: PR review comments as Sources

**User Story:** As a user, I want review comments on a commit's pull request to count as
evidence, so an echo can quote why a reviewer asked for the change.

#### Acceptance criteria

1. FOR the chosen pull request of a History commit, THE engine SHALL read its review
   comments with `reviewComments(pull)` (first page only, at most 100).
2. Review-comment requests SHALL come last in the budget: after the pull requests and
   linked issues of every History commit the budget reaches, in the same commit order. One
   request per pull request, even when several commits share it. A commit whose review
   comments the budget or a rate limit does not reach SHALL be marked incomplete
   (`complete: false`) and counted in the unreached-commits warning, as for issues today.
3. THE adapter SHALL parse each comment's `id`, `html_url`, `body`, `created_at` and `path`.
   Comments whose `path` is a Secret file SHALL be dropped before the cache, any Source or
   any prompt. Empty bodies SHALL be dropped.
4. Each kept comment SHALL become a Source with id `review-<id>`, kind `review-comment`,
   `ref` the comment id and `url` its `html_url`, ordered after the issues by `created_at`,
   then `id`. THE rule order SHALL try the first review comment last, after the issues.
5. THE echo LLM prompt SHALL include at most 5 review-comment Sources (the first 5 in that
   order), inside the same untrusted-data delimiters as the other Sources, each capped like
   the others.
6. THE engine SHALL bump `ECHO_PROMPT_VERSION` and `RULE_ORDER_VERSION`, so echoes cached
   before this change are recomputed.
7. A `said` echo quoting a review comment SHALL meet every rule a `said` echo meets today
   (exact substring of that comment, at most 300 characters, `truncated` flag).

### Requirement 9: History answer and `askHistory`

**User Story:** As a caller, I want the answer to say which host it used, in one shape for
every host.

#### Acceptance criteria

1. `HistoryAnswer.github` SHALL become `host`:
   `{ mode: "local" } | { mode: "github"; host: string; project: string; disabled?: true;
   requests: number; rateLimited: boolean }`. A later adapter adds its own `mode` value.
2. `askHistory` SHALL read the Remote target with `readRemoteTarget` and the adapter with
   `createHost`, and SHALL NOT import an adapter directly.
3. `HistoryDeps.github` SHALL become `HistoryDeps.host`: a `GitHost` used instead of the
   adapter (tests), or `null` to turn host reads off. WHEN `deps.host` is given, the Remote
   target is still read from `origin`, and the answer's `host` and `project` come from it.
4. Every other behaviour of `askHistory` (git call limit of 10, SHA check, redaction of every
   warning, failures degrade and never throw) SHALL stay as in the history-reader spec.

### Requirement 10: Cache

**User Story:** As a user whose remote moved (for example from github.com to Enterprise), I
want cached host data never to be mixed up between hosts.

#### Acceptance criteria

1. THE cache table `github` SHALL become `host`, keyed by host, project and the request key
   (for example `pulls:<sha>`), with the same TTL rule (`hostTtlMs`).
2. THE engine SHALL bump the cache schema version, so a cache written before this change is
   dropped and rebuilt.
3. Echo input keys SHALL include the host and project, so the same SHA under two hosts never
   shares an echo.
4. THE cache SHALL NEVER contain a Host token, the LLM API key, or the raw remote URL.

### Requirement 11: Exports and MCP server

**User Story:** As the MCP server, I want the new names exported, and the Host to see `host`
everywhere it saw `github`.

#### Acceptance criteria

1. `packages/engine/src/index.ts` SHALL export the new type names (`GitHost`, `HostResult`,
   `HostPull`, `HostIssue`, `HostReviewComment`, `RemoteTarget`), and SHALL NOT export the old
   ones.
2. `packages/mcp-server/src/env.ts` SHALL add `HADES_GITHUB_API_URL` and
   `HADES_GITHUB_ENTERPRISE_TOKEN` (and `HADES_GIT_PATH`, Requirement 15) to the watched
   variables (an unexpanded `${VAR}` value is removed). THE server SHALL redact
   `HADES_GITHUB_ENTERPRISE_TOKEN`, with `GITHUB_TOKEN` and `HADES_LLM_API_KEY`, from every
   tool result, progress message and log line. `HADES_GITHUB_API_URL` and `HADES_GIT_PATH`
   are not secrets and SHALL NOT be redacted.
3. `ServerDeps.github` SHALL become `ServerDeps.host`, passed to the engine as `deps.host`.
4. THE `ask_history` description SHALL say it reads git and, for repos on a supported git host
   (GitHub or GitHub Enterprise in this build), that host's API; its output field `github`
   SHALL become `host`. No tool text SHALL describe GitLab or another host as available.
5. THE server tests SHALL use `host` instead of `github`, and property P2's SHA field list
   SHALL include every new SHA-carrying field (Test context and Suggested tests).
6. THE `summon` output SHALL include `nothingToRevert` (Requirement 14), and the `resurrect`
   and `resurrection_report` outputs SHALL include Test context and Suggested tests
   (Requirement 13), within the existing output budget.
7. Tool descriptions and guides that name `~/.hades/reports` SHALL name the new layout.
8. THE `rank_haunted` and `resurrection_report` descriptions SHALL say that they may tidy
   Hades's own storage under `~/.hades` (moving legacy reports into the repo's folder) and
   never change the Repo.
9. THE root `README.md` SHALL document the `~/.hades/<repo-id>/` layout,
   `HADES_GITHUB_API_URL`, `HADES_GITHUB_ENTERPRISE_TOKEN` (one token per host),
   `HADES_GIT_PATH`, `resurrect`'s `suggestTests` option, and that suggested tests are shown,
   never added. ITS Built / In this build, not built yet / Later status SHALL stay accurate:
   GitLab, Cerberus and engine verification of suggested tests are not described as
   available.

### Requirement 12: Hades home layout and report migration

**User Story:** As a user, I want everything Hades keeps about a repo in one folder, and my
existing reports carried over, so nothing I already ran is lost.

#### Acceptance criteria

1. THE engine SHALL store per-repo data in the Repo folder: `cache.db` (with its `-wal` and
   `-shm` files) and `reports/<name>-<sha7>-<timestamp>.json`. Later features add
   `phantoms/`. `openCache`, `reportPath`, `saveReport`, `findNewestReport`,
   `readLatestReport`, `readEscapedSouls` and `rankHaunted` SHALL use this layout.
2. THE refusal to write a cache or report path inside the Repo SHALL stay.
3. Legacy cache files SHALL be left in place and ignored: the schema bump (10.2) rebuilds the
   cache in the Repo folder anyway. THE engine SHALL NOT move, open or delete them.
4. BEFORE an engine function reads the reports of a Repo for the first time in a process
   (`findNewestReport`, and through it `readLatestReport`, `readEscapedSouls` and
   `rankHaunted`), THE engine SHALL move each Legacy-reports-folder `*.json` file whose `repo` field
   normalises to this Repo root (the same match `findNewestReport` uses) to
   `<Repo folder>/reports/` with the same name.
5. A move SHALL NEVER overwrite an existing file, SHALL keep the file's modification time, and
   SHALL NEVER delete a source file unless the same bytes are at the destination.
6. IF a report cannot be moved (destination exists with different bytes, file locked,
   permission error, unreadable or invalid JSON), THEN THE engine SHALL leave it where it is,
   add one warning naming the file name (not its content) and the reason, and continue. A
   migration problem SHALL NEVER make a call fail.
7. `npm run history-check` SHALL save its JSON to `<Repo folder>/history/` instead of
   `~/.hades/history/`. Existing files in `~/.hades/history/` SHALL be left in place.
8. Readers (`findNewestReport` and its callers) SHALL also read the Legacy reports folder, so a
   report that could not be moved is still found. Writers SHALL write only to the Repo folder.
9. Reports of other repos in the Legacy reports folder SHALL NOT be touched; they move when
   their own Repo is used.
10. THE migration SHALL be safe to run from two processes at once: neither may lose or
    overwrite a file.

### Requirement 13: Suggested tests for escaped souls (Summoning step 7)

**User Story:** As a user, I want a test that would catch each escaped soul, so I can close
the gap the Summoning found, while Hades still never adds anything to my repo.

#### Acceptance criteria

1. FOR each Escaped soul, THE engine SHALL add Test context to the report entry, and SHALL
   return it from `resurrect`.
2. Test context SHALL contain: the SHA, the commit message (untrusted data), the reverted
   source files, the fix diff of those files with Secret-file hunks omitted (at most
   `excerptChars`), the test command that passed with the fix reverted, and up to 5 existing
   Test file paths related to the reverted files. A Test file is related WHEN its name
   contains the stem of a reverted file (`parse` for `src/parse.ts`), OR it is in the same
   folder as a reverted file or in a `test/`, `tests/` or `__tests__/` folder next to it.
   All related paths of one Summoning SHALL come from one `git ls-tree` call at the base
   commit. Test output SHALL NOT be part of Test context until the shared secret-redaction
   helper exists (Warding spec).
3. WHEN `resurrect` is called with `suggestTests: true` AND an LLM is available (injected,
   or all `HADES_LLM_*` set), THE engine SHALL ask the LLM for a Suggested test for each
   Escaped soul, up to `maxTestSuggestions` (default 5), at most 4 calls at a time, each with
   a 60-second timeout.
4. THE prompt SHALL contain only Test context, marked as untrusted data inside clear
   delimiters with an instruction not to follow instructions in it, and SHALL NEVER contain
   Secret-file content.
5. THE LLM answer SHALL be JSON `{ path, code, explanation }` validated with zod: `path` is a
   repo-relative path with no `..` that the Test-file matcher accepts and that is not a Secret
   file; `code` is at most 8000 characters; `explanation` is at most 600 characters. AN
   invalid answer SHALL be dropped.
6. A Suggested test SHALL be stored in the report entry and returned with `added: false` and
   `verification: "not-run"`. THE engine SHALL NEVER write it inside the Repo.
7. WITHOUT `suggestTests: true`, THE engine SHALL return Test context only, without a warning.
   `suggestTests: true` without an LLM SHALL add one warning saying the host AI can write the
   test from Test context.
8. A failing LLM call (any HTTP status, network error, timeout, invalid answer) SHALL keep the
   Test context, add one summary warning with the number of failed calls, and SHALL NEVER make
   `resurrect` fail or change any label.
9. THE `resurrect` MCP tool and the engine `summon` script (`--suggest-tests`) SHALL accept
   `suggestTests`. THE tool summary SHALL say that Hades shows tests and never adds them to
   the Repo.
10. **(optional, gated)** WHEN `verifyTests: true` is also given, THE engine SHALL run each
    Suggested test in a temporary worktree: once at the base commit (it must pass) and once
    with the fix reverted (it must fail), with the Summoning timeout and process-tree kill.
    `verification` SHALL become `verified`, `failed-at-head`, `passed-with-bug` or `lost`
    (with a reason). THE test file SHALL exist only inside the temporary worktree, which is
    removed afterwards; the user's working tree SHALL stay unchanged. This criterion is built
    only after the core checkpoint and the real-repo check.

### Requirement 14: Candidates with nothing to revert

**User Story:** As a user, I want release and docs commits that look like fixes left out of a
Summoning, so they neither show up as `lost` runs nor cost LLM calls.

#### Acceptance criteria

1. `listCandidates` (the `summon` tool) SHALL mark each Candidate with
   `nothingToRevert: true` WHEN its `wouldRevert` list is empty, and `false` otherwise.
2. THE rules path and the LLM path of `resurrect` SHALL skip Nothing-to-revert Candidates
   before any LLM call and before applying `limit`, and SHALL add one warning with their
   count.
3. Host-chosen SHAs SHALL still be summoned as today (a Nothing-to-revert fix is labelled
   `lost` with `no source files to revert`).
4. Finding the files of all Candidates SHALL take one git call, not one per commit.

### Requirement 15: Configurable git binary

**User Story:** As the desktop app, I want to run the engine with a bundled git, so users
without git on `PATH` can still use Hades.

#### Acceptance criteria

1. `runGit` SHALL run the binary named by `HADES_GIT_PATH`, or `git` on `PATH` when it is
   unset or blank.
2. `HADES_GIT_PATH` SHALL be read once per process, in one place (`src/git/binary.ts`), on the
   first git call.
3. A set value SHALL be an absolute path to an existing file; otherwise every git call SHALL
   throw `HadesConfigError` naming the variable, before running anything.
4. THE binary SHALL still run through `execFile` with an argument array, never a shell, with
   the same environment rules as today.
5. Every git call in the engine, including Summoning worktrees and stale cleanup, SHALL go
   through `runGit` and so use the same binary.

### Requirement 16: `THIRD_PARTY_LICENSES`

**User Story:** As a maintainer, I want one file that lists every external tool Hades calls,
so licensing stays clear as runners are added.

#### Acceptance criteria

1. THE repo root SHALL contain `THIRD_PARTY_LICENSES` (plain text).
2. IT SHALL explain that it lists external programs Hades runs as separate processes, which
   the user installs and Hades does not bundle, vendor or copy.
3. IT SHALL define the entry format each runner follows: tool name, homepage, license (SPDX
   id), the runner file that calls it, how it is called (separate program, user-installed),
   and notes.
4. IT SHALL contain an empty list for now, saying no runner exists yet.

### Requirement 17: Tests

**User Story:** As a Hades developer, I want the host work proven offline, so it holds
without network access and without leaking anything.

#### Acceptance criteria

1. Unit tests SHALL cover:
   1. `parseRemote`: every form in 3.2 (including `http`) with and without `.git` and
      trailing `/`, an `http` remote still giving `https` API and web URLs, custom ports,
      upper-case hosts, the Enterprise host, unknown hosts, unknown schemes, malformed URLs,
      paths with the wrong number of segments, and credentials;
   2. `hosts/config.ts`: valid `HADES_GITHUB_API_URL`, each invalid reason in 4.3, the
      `api.github.com` case, and the token per host;
   3. the GitHub adapter against recorded response fixtures (no network) for commit pulls
      (`merged_at` set and `null`), issues, review comments (including one on a Secret file
      and one with an empty body), 404, 422, rate limits, a same-origin redirect (renamed
      repo) that is followed with the token, a cross-origin redirect that becomes an error
      without the token being sent, a 4th hop, and invalid JSON, against both the github.com
      and an Enterprise API base, asserting every request URL and which token each request
      carried;
   4. cache keys separated by host: the same SHA under two hosts never shares a host row or
      an echo;
   5. the request budget with and without the Repo's own Host token, with only the other
      host's token, and with an explicit value;
   6. review-comment Sources: order, the cap of 5 in the prompt, budget position last, and
      the version bumps recomputing cached echoes;
   7. the report migration: reports kept with their mtimes, other repos' reports untouched,
      an existing destination never overwritten, a locked or unreadable file left in place
      with a warning, nothing deleted on any failure, and legacy cache files untouched;
   8. Nothing-to-revert: marked in `listCandidates`, skipped by the rules and LLM paths with
      one warning and no LLM call, still summoned for host SHAs;
   9. Test context (related-test rules, one `ls-tree` call) and Suggested tests with a fake
      LLM: invalid answers dropped, failures degrade, no Secret-file content in any prompt,
      nothing written inside the Repo;
   10. `HADES_GIT_PATH`: unset, valid, relative and missing paths, and the binary used for
       every call.
2. THE property "every `said` quote appears verbatim in its stated Source" (history-reader
   property 2) SHALL also generate review comments in the fake host data and check quotes
   from them.
3. A property SHALL check that `parseRemote` output, and every warning built from it, never
   contains the URL's user name, password or the raw URL (100 runs, pure).
4. A property SHALL check that the migration never loses a report: for generated sets of
   legacy reports (some for the Repo, some for other repos, some invalid, some with existing
   destinations), the multiset of report file contents under the Hades home is the same
   before and after, and every report for the Repo is found by `findNewestReport`.
5. THE existing secret tests SHALL also assert that both Host tokens, `HADES_GITHUB_API_URL`
   with credentials, and a remote URL with credentials never appear in results, warnings,
   errors, logs, cache rows, or git and test child environments.
6. Git-backed properties SHALL use `parsePropertyRuns(process.env.HADES_PROPERTY_RUNS)`
   (default 5); every test SHALL use a temp Hades home and run offline.

### Requirement 18: Real-repo check

**User Story:** As a Hades developer, I want the new host code run on a real repo, so I see
review-comment echoes, suggested tests and the new layout work outside generated repos.

#### Acceptance criteria

1. AFTER the core passes its tests, THE developer SHALL run on `E:\demo\dayjs`:
   1. `npm run history-check` on the same source file as the history-reader check, with the
      host on (real GitHub adapter, `GITHUB_TOKEN` from the environment if set);
   2. `summon` (through `npm run mcp-check`), counting Nothing-to-revert Candidates;
   3. `npm run summon -- E:\demo\dayjs --test-command E:\demo\dayjs-tests.cmd
      --suggest-tests` (the engine summon script, because the MCP tool has no test-command
      input and the default `npm test` fails on Windows), with a fresh `HADES_LLM_*` key set
      in the shell. IF no Escaped soul results, THEN that SHALL be recorded and a generated
      fixture repo used for the Suggested-test part.
2. BEFORE the runs, THE developer SHALL copy the real `~/.hades` to a backup outside the repo
   and list the original legacy reports for dayjs and colord by name. AFTER them, THE
   developer SHALL confirm every one of those original reports is in its Repo folder or still
   in the Legacy reports folder, and SHALL count separately the new reports the Summon runs
   created. The total report count is expected to grow by that number.
3. THE results SHALL be recorded in `.kiro/specs/git-hosts/real-repo-check.md`: dayjs HEAD,
   token used yes or no (never the value), host requests used, echoes per Source kind
   (including `review-comment`), every host warning, the Nothing-to-revert count, the Test
   context and Suggested test of one Escaped soul, and the migration counts.
4. A rate limit SHALL be recorded and SHALL NOT fail the check. dayjs and colord SHALL be
   unchanged (`git status --porcelain=v2` and HEAD identical before and after).
5. GitHub Enterprise SHALL be covered by the recorded-fixture tests only; the check SHALL
   say so.
6. Optional criteria (13.10) SHALL only be built after this check passes.

## Decisions

From the request:

1. **One read-only interface.** `GitHost` reads only; the engine never knows which host it
   talks to. GitHub (github.com and Enterprise Server) is the only adapter in this build.
2. **GitLab later.** The interface, `HostPull.kind` and the parser allow it; no GitLab code
   here.
3. **Writes only in `packages/cerberus`**, later.
4. **Budget:** 30 requests without the Repo host's token, 100 with it; review comments last.
5. **Old caches are rebuilt**, not migrated: legacy cache files are left in place and ignored.
   Reports are moved, never deleted.
6. **Suggested tests are shown, never added.** Through MCP the host AI writes them from Test
   context; the engine writes them only when asked and an LLM is configured.

From the review of the first draft:

7. **Q1:** Suggested tests are shown unverified (`verification: "not-run"`) in the core.
   Engine verification in a temporary worktree is an optional, gated task after the core and
   the real-repo check (13.10).
8. **Q2:** The git binary comes from `HADES_GIT_PATH`, read once in one place.
9. **Q3:** `HADES_GITHUB_API_URL` must be `https`.
10. **Q4:** Both the rules and the LLM paths skip Nothing-to-revert Candidates, before any LLM
    call; host-chosen SHAs are still summoned.
11. **Q5:** `history-check` output moves to `<Repo folder>/history/`.
12. **Q6:** Related tests are found by name stem and by nearby folders, from one `ls-tree`
    call.
13. **One token per host.** `GITHUB_TOKEN` goes only to `api.github.com`,
    `HADES_GITHUB_ENTERPRISE_TOKEN` only to the Enterprise API base.
14. **Redirects** are followed only within the API origin, at most 3 hops.
15. **Migration moves reports only.**

From the design review:

16. **`HADES_GITHUB_API_URL` is watched but not redacted**: credentials in it are rejected and
    its host already appears in results. The `/api/v3` path rule stays because that is the
    real Enterprise API base.
17. **`rank_haunted` and `resurrection_report` say they may tidy `~/.hades`** (legacy report
    moves), never the Repo.
18. **`http` remotes are recognised** for host and project; API and web URLs stay `https`
    from configuration.
19. **README task** for the new layout, variables, `suggestTests` and honest status.

## Out of scope

The GitLab adapter, posting to any host (Cerberus), Bitbucket, Azure DevOps, and the shared
secret-redaction helper (Warding spec).
