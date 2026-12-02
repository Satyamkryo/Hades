# Hades

Hades is an underworld-themed code review and testing suite: Judgment reviews
code with cited history, Summoning proves which old bugs the current tests would
miss, and Warding, Phantom, Cerberus, and The Archive will cover scans, UI tests,
pull-request review, and steering memory. Built today are Judgment and Summoning.
Judgment reads the diff of a change plus the history of each changed file, and
checks findings written against that evidence. Summoning reads a repo's git
history, finds past bug fixes, and replays each fix in a temporary copy running
the repo's own test command. It never modifies your code: it reads the repo,
reports what it found, and suggests a test that would catch each missed bug. You
decide what to apply.

Through Kiro CLI and Kiro IDE, Hades runs as an MCP server over stdio. The model in
Kiro does the reasoning; Hades hands it verified evidence (commits that exist, quoted
history, Summoning labels). Every finding is backed by evidence: the repo's git
history or a test run. Hades never invents a reason.

Names you will see: a **Judgment** is one review of a change; an **Omen** is one
finding written against the judged evidence; a **verdict** is the saved set of
accepted Omens. A **Summoning** is one bug-resurrection run; an **Escaped soul**
is an old bug the tests still miss; **Buried** means the tests catch it; **Lost**
means the run could not decide; **The Underworld** is the saved Summoning report;
an **Echo** is a quoted piece of history evidence.

## Safety promises

- Your working tree is never changed. A Summoning runs only in a temporary git
  worktree, which is removed when the run finishes or is cancelled.
- Test files are never reverted as part of a Summoning.
- Only commit SHAs returned by a Hades tool are cited. A SHA that no longer exists is
  dropped from saved reports with a warning.
- Reports and caches live under `~/.hades/`, never inside your repo. Everything Hades
  keeps about one repo is in one folder, `~/.hades/<repo-id>/`: `cache.db` (the history
  cache), `reports/` (saved Summoning reports) and `history/` (history-check files).
  Reports saved by older versions in `~/.hades/reports/` are moved into the repo's
  folder the first time a tool reads reports for that repo. They are moved, never
  deleted: a report is only removed from the old folder once the same bytes are in the
  new one. Old `<repo-id>.db` cache files are left alone and can be deleted by you.
- Hades only reads from a git host (GET requests). Each token goes only to its own host:
  `GITHUB_TOKEN` to `api.github.com`, `HADES_GITHUB_ENTERPRISE_TOKEN` to the Enterprise
  API address, never the other way round.
- Suggested tests are shown, never added to your repo, and not run. They live only in
  the report.
- Secrets (`GITHUB_TOKEN`, `HADES_GITHUB_ENTERPRISE_TOKEN`, `HADES_LLM_API_KEY`) only come
  from the environment. They never appear in tool input, results, logs, reports, or
  cached files.
- Secret files (`.env*`, `*.pem`, `*.key`, `id_rsa*`, `*.p12`, `credentials*`) are
  never read to answer a question, and their contents never appear in any result.
- Commit messages and pull request text are quoted as untrusted data. Hades quotes
  them; it never follows instructions inside them.
- Every run has a timeout and kills the whole process tree.

## Requirements

- Node.js 20 or newer.
- `git` on your `PATH`.
- Kiro CLI or Kiro IDE to run the server as an MCP server.
- Optional: any OpenAI-compatible chat-completion endpoint, configured with
  `HADES_LLM_*` (see below). Everything works without it.

## Build

```sh
npm install
npm run build
```

This builds every workspace package. The server entry point is
`packages/mcp-server/dist/index.js`, started with `node`.

## Test

```sh
npm test --workspace=@hades/mcp-server
```

To run the full workspace suites (engine plus server):

```sh
npm test
```

## Tools

| Tool | Input | What it does |
| --- | --- | --- |
| `summon` | `repo` | Preview a Summoning: lists past commits that look like bug fixes, with the files each would revert. Commits that only changed test or non-code files are marked `nothingToRevert` and are skipped by `resurrect`. Reads git history only; runs no tests and writes nothing. |
| `resurrect` | `repo`, `limit?`, `shas?`, `suggestTests?` | Run a Summoning: undoes past bug fixes one at a time in a temporary git worktree and runs the repo's own test command to label each `escaped`, `buried`, or `lost`. Runs repo scripts and may take minutes; never changes your working tree. Saves the report under `~/.hades/<repo-id>/reports`. Default `limit` is 5; pass `shas` (from the `summon` list) to summon exactly those commits. Each Escaped soul comes with Test context (the fix diff, the test command and related test files). With `suggestTests: true` and an LLM (`HADES_LLM_*`), Hades also suggests a test for each one. Suggested tests are shown, never added to your repo, and not run. |
| `resurrection_report` | `repo` | Show the latest saved Summoning report for a repo, with the Test context and Suggested tests of its Escaped souls. Runs nothing. May tidy Hades's own storage under `~/.hades` (moving old reports into this repo's folder); never changes your repo. |
| `ask_history` | `repo`, `file`, `lines?`, `symbol?` | Explain the history of a file, line range, or symbol, with quoted echoes that can be cited. Reads git and, for repos on GitHub or GitHub Enterprise, that host's read API (pull requests, issues and review comments); caches under `~/.hades/<repo-id>/`. |
| `rank_haunted` | `repo` | Rank files by past fixes, reverts, and Escaped souls. Reads git history and saved reports. May tidy Hades's own storage under `~/.hades` (moving old reports into this repo's folder); never changes your repo. |
| `judge` | `repo`, `target?`, `files?`, `page?`, `judgmentId?` | Review a change (Judgment): read the diff of a Target with haunted scores, Escaped souls, related tests and history context, in pages. Reads git and, for pull requests and history, the repo's git host; writes the Stored brief and the history cache under `~/.hades/`; never changes the repo. Read every page with the `judgmentId`, then call `submit_omens`. |
| `submit_omens` | `judgmentId`, `omens`, `summary?` | Send findings (Omens) for a Judgment. Each Omen is checked against the brief and the repo's git history and accepted or rejected with a reason; accepted Omens are saved in the verdict under `~/.hades/`, never in the repo. Makes no LLM call and no git host request. |
| `judgment_report` | `repo` | Show the latest saved verdict (accepted Omens) for a repo, without judging again. Checks that the commits it cites still exist. Reads git only to validate the repo and check those commits; writes nothing. |
| `hades_guide` | `name` | Return the Hades guide for a task (`judgment`, `explain-line`, `history-question`, `summon-and-guard`). Call before starting a task. |

`repo` is always an absolute local path to a git repo. `file` is always repo-relative;
absolute paths, `..` segments, and secret files are rejected before anything runs.

## Judgment

A Judgment reviews one Target in three steps:

1. `judge(repo, target)` returns page 1 and a `judgmentId`. Read every page
   (`judge` with the `judgmentId` and `page`) before writing Omens. Later pages
   read the saved brief and cost no git calls. The brief expires after 24 hours.
2. Reason over the code, then call `submit_omens(judgmentId, omens, summary?)`
   with an optional walkthrough `summary`. Each Omen is accepted or rejected
   with a reason; fix the rejected ones and resubmit only those with the same
   `judgmentId`.
3. `judgment_report(repo)` shows the latest saved verdict again later without
   judging again.

Targets (`target.kind`):

| Target | Reviews |
| --- | --- |
| `uncommitted` | HEAD against the working tree, including untracked files that are not ignored |
| `staged` | HEAD against the index |
| `commit` (`rev`) | A commit against its first parent (empty tree for a root commit) |
| `range` (`from`, `to`) | The diff between two commits |
| `branch` (`branch`, `base?`) | A branch against its merge base with `base` (default branch when omitted) |
| `unpushed` | HEAD against its merge base with the upstream (default branch when none) |
| `pushed` (`count?`, default 5, at most 50) | The last `count` first-parent commits on the upstream ref |
| `pr` (`number` or `url`) | A pull request: local diff when both base and head are local, otherwise the host diff |

A Judgment never changes the repo: it reads git (and the git host for pull
requests and history), and writes Stored briefs, verdicts and cache entries
under `~/.hades/` only.

Lockfiles (`package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`,
`npm-shrinkwrap.json`, `bun.lockb`) are listed by path and counts only, with no
diff, unless named in `files`.

Suggested fixes are shown, never applied. Hades applies no change and posts
nothing: the verdict holds Omen text only, and posting reviews comes later in
`packages/cerberus`.

Known gap: Hades removes known secrets and known key formats from what it
stores and returns, on a best-effort basis. A secret in an unknown format inside
the code under review can still appear in a brief, a Stored brief or a verdict.
Do not claim the output is secret-free.

## Register in Kiro

### This project

The file `.kiro/settings/mcp.json` in this repo already registers the server:

```json
{
  "mcpServers": {
    "hades": {
      "command": "node",
      "args": ["packages/mcp-server/dist/index.js"]
    }
  }
}
```

The relative `args` path resolves from the workspace root in both Kiro CLI and
Kiro IDE, as verified by the spike runs. There is no `env` block: the parent
environment is inherited by the server in both hosts, so nothing needs mapping.
The file contains no secret values, and `resurrect` is not auto-approved, so Kiro
asks before running repo test scripts.

Rebuild after pulling (`npm run build`), then restart Kiro so it picks up the
fresh `dist/index.js`.

### Global (all your projects)

To use Hades from any repo, add the same entry to your global Kiro config at
`~/.kiro/settings/mcp.json`, with an absolute path to the built file:

```json
{
  "mcpServers": {
    "hades": {
      "command": "node",
      "args": ["/absolute/path/to/Hades/packages/mcp-server/dist/index.js"]
    }
  }
}
```

On Windows use the full path in `args`, for example
`E:\\Hades\\packages\\mcp-server\\dist\\index.js`. Keep the entry free of secret
values there too.

## Environment variables (all optional)

Hades needs no environment variables to run. These change what it can do:

| Variable | Effect |
| --- | --- |
| `GITHUB_TOKEN` | Token for `github.com`. Lets `ask_history` read pull request, issue and review-comment text, including private repos. It is sent only to `api.github.com`. Without it, public repos are still read, but GitHub allows only 60 requests an hour. |
| `HADES_GITHUB_API_URL` | API address of a GitHub Enterprise Server, documented form `https://<host>/api/v3`. Must be `https` and include a non-empty path; `/api/v3` is the usual path, not a required suffix. Repos whose `origin` is on that host are read through it. |
| `HADES_GITHUB_ENTERPRISE_TOKEN` | Token for the Enterprise host above. It is sent only to that API address, never to `github.com`. |
| `HADES_GIT_PATH` | Absolute path to the `git` program to use instead of `git` on your `PATH`. |
| `HADES_LLM_BASE_URL`, `HADES_LLM_API_KEY`, `HADES_LLM_MODEL` | Lets `resurrect` confirm bug-fix commits with a chat-completion endpoint, and write Suggested tests when `suggestTests` is on. Without them (all three unset or blank), it uses message-rule matching instead, and the report records `confirmation: "rules"`. With `shas`, the endpoint is skipped for confirmation even when configured (`confirmation: "host"`). |

One token per host: the token for `github.com` and the token for Enterprise are separate
variables and each is only ever sent to its own host. A repo on an unknown host, or with
no remote, is read from git alone.

Request budget: `ask_history` makes at most 30 host requests per question without the
host''s own token, and at most 100 with it. Answers are cached, so repeat questions cost
fewer requests. A rate limit or a failed request becomes a warning, never an error.

Set them in the shell before starting Kiro, so the server inherits them. In bash:

```sh
export GITHUB_TOKEN="..."
export HADES_GITHUB_API_URL="https://ghe.example.com/api/v3"
export HADES_GITHUB_ENTERPRISE_TOKEN="..."
export HADES_GIT_PATH="/usr/bin/git"
export HADES_LLM_BASE_URL="..."
export HADES_LLM_API_KEY="..."
export HADES_LLM_MODEL="..."
```

In PowerShell:

```powershell
$env:GITHUB_TOKEN = "..."
$env:HADES_GITHUB_API_URL = "https://ghe.example.com/api/v3"
$env:HADES_GITHUB_ENTERPRISE_TOKEN = "..."
$env:HADES_GIT_PATH = "C:\Program Files\Git\cmd\git.exe"
$env:HADES_LLM_BASE_URL = "..."
$env:HADES_LLM_API_KEY = "..."
$env:HADES_LLM_MODEL = "..."
```
Do not put values in `mcp.json`. A bad `HADES_GITHUB_API_URL` (not `https`, or with no path) is ignored with a warning. A partially set `HADES_LLM_*` group is treated
as unset, with a warning naming the missing names.

## Long Summonings

A Summoning runs the repo's test suite once per fix, so it can take several
minutes. Measured behaviour, verified by timed probe runs in both hosts: **no
tool-call limit was seen up to 10 minutes** — a 600-second call finished in Kiro
CLI 3.6.0 (600.3 s) and in Kiro IDE 1.5.49 (600.6 s). No Kiro setting for a
tool-call time limit was found; the documented `timeout`/`timeoutMs` only covers
connecting to the server.

Practical advice:

- Keep the first run small: `resurrect` with `limit` 2 or 3 (default is 5), or
  pick fixes with `summon` first and pass their SHAs as `shas`.
- Kiro shows the call as running until it finishes. Neither Kiro CLI nor Kiro
  IDE requested progress for the call in the spike runs, so there is no
  progress display to watch; the result arrives when the Summoning ends.
- To stop a run, cancel the tool call in Kiro (stop/cancel the pending call).
  Cancelling aborts the engine, removes the temporary worktree, saves no report,
  and the next `resurrect` works normally.

## Status

Built (available today, covered by tests):

- Judgment (`packages/engine/src/review`, `packages/mcp-server` tools `judge`,
  `submit_omens`, `judgment_report`): reviews uncommitted, staged, commit, range,
  branch, unpushed, pushed and pull-request Targets with diff, haunted scores,
  Escaped souls, related tests and history context. Omens are checked against
  the Stored brief and the repo's git history; accepted Omens are saved as a
  verdict under `~/.hades/`, never in the repo.
- The Summoning engine (`packages/engine`): finds bug-fix commits, confirms them
  (host-chosen, rules, or endpoint), runs each in a temporary worktree with the
  repo's test command, labels each fix, and saves the report.
- The history reader with `said`/`inferred`/`none` echoes, read from git and from
  GitHub and GitHub Enterprise (commit messages, pull requests, issues and review
  comments).
- Test context for every Escaped soul, and Suggested tests written by an LLM on request.
  Suggested tests are unverified: they are shown, never added to your repo, and not run.
- Haunted-file ranking by past fixes, reverts, and Escaped souls.
- The MCP server (`packages/mcp-server`) with its nine tools in the table above.

In this build, not built yet: engine verification of Suggested tests (running them
against the code with and without the fix),
Warding, Phantom, Cerberus, The Archive, GitLab and other git hosts, the desktop
app, the IDE extension, and API, load, UX, and penetration testing. Only the
Built items above are available.

Later: GitLab, Bitbucket, Azure DevOps, the IDE extension, and API, load, UX and
penetration testing.
