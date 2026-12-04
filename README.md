# Hades

**A code reviewer that lives in Kiro. Kiro thinks, Hades digs.**

Hades is an underworld-themed code review and testing suite, running as an MCP
server inside Kiro IDE and Kiro CLI. Judgment reviews code with cited history,
Summoning proves which old bugs the current tests would miss, Warding scans code
with security scanners, the Archive writes a steering file of the repo's bug
history, and Cerberus posts a verdict to a pull request as a review. A live
dashboard shows every step as it happens. Phantom will cover UI tests.

Built: Judgment, Summoning, Warding, the Archive, Cerberus and the dashboard.

![The Hades dashboard during a Judgment](assets/screenshots/dashboard-live.png)

Judgment reads the diff of a change plus the history of each changed file, and
checks findings written against that evidence. Summoning reads a repo's git
history, finds past bug fixes, and replays each fix in a temporary copy running
the repo's own test command. It never modifies your code: it reads the repo,
reports what it found, and suggests a test that would catch each missed bug. You
decide what to apply.

Through Kiro CLI and Kiro IDE, Hades runs as an MCP server over stdio. The model in
Kiro does the reasoning; Hades hands it verified evidence (commits that exist, quoted
history, Summoning labels, scanner Findings). Every finding is backed by evidence: the repo's git
history, a scanner finding, or a test run. Hades never invents a reason.

Names you will see: a **Judgment** is one review of a change; an **Omen** is one
finding written against the judged evidence; a **verdict** is the saved set of
accepted Omens. A **Summoning** is one bug-resurrection run; an **Escaped soul**
is an old bug the tests still miss; **Buried** means the tests catch it; **Lost**
means the run could not decide; **The Underworld** is the saved Summoning report;
an **Echo** is a quoted piece of history evidence. A **Warding** is one security
scan; a **Finding** is one problem a scanner reported. **The Archive** is the
two steering files of the repo's bug history (in this build, the Steering file
only). A **Cerberus review** is one pull request review posted from a verdict.

## Quick start (Windows)

In PowerShell:

```powershell
irm https://raw.githubusercontent.com/Satyamkryo/Hades/main/install.ps1 | iex
```

This checks for git and Node.js 20.3+, clones Hades into `~\Hades` (set
`HADES_DIR` to choose another folder), builds it, and registers the server in
your global Kiro config `~\.kiro\settings\mcp.json` (the old file is kept as
`mcp.json.bak`). Restart Kiro afterwards. Run it again to update.

Use Node.js 22 LTS. If the install stops while building `better-sqlite3`
("Could not find any Visual Studio installation"), your Node version has no
ready-made build of it: switch to Node 22 LTS, or install the Visual Studio Build
Tools with the "Desktop development with C++" workload, then run the command again
with `HADES_DIR` set to a new folder.

On macOS or Linux, or to set things up by hand, follow
[Build](#build) and [Register in Kiro](#register-in-kiro) below; both ways give
the same result.

## Try it in Kiro

Open any git repo in Kiro and ask:

- `Use the Hades judge tool on this repo with target commit HEAD, then review it and submit your Omens.`
- `Use the Hades ward tool on this repo.`
- `Use the Hades resurrect tool on this repo with limit 2.`
- `Use archive_preview on this repo, then archive_write with that previewId.`
- `Use the hades_dashboard tool.`

The dashboard window also opens on its own the first time Kiro calls a Hades tool.

## Safety promises

- Your working tree is never changed, except for the Archive files and only on
  your confirmation: `archive_write` and `archive_remove` write only
  `.kiro/steering/hades-archive.md` (the Hook file is not written yet) and only
  when you confirm with `confirm: true` and the `previewId` from
  `archive_preview`. A Summoning runs only in a temporary git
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
- Hades only reads from a git host (GET requests), except for one Cerberus
  review posted per `cerberus_post` call, and only on your confirmation. Each
  token goes only to its own host: `GITHUB_TOKEN` to `api.github.com`,
  `HADES_GITHUB_ENTERPRISE_TOKEN` to the Enterprise API address, never the
  other way round. Posting uses a separate Write token per host (see the
  environment table), sent only to its own host.
- Suggested tests are shown, never added to your repo, and not run. They live only in
  the report.
- Secrets (`GITHUB_TOKEN`, `HADES_GITHUB_ENTERPRISE_TOKEN`,
  `HADES_GITHUB_WRITE_TOKEN`, `HADES_GITHUB_ENTERPRISE_WRITE_TOKEN`,
  `HADES_LLM_API_KEY`) only come
  from the environment. They never appear in tool input, results, logs, reports, or
  cached files.
- Secret files (`.env*`, `*.pem`, `*.key`, `id_rsa*`, `*.p12`, `credentials*`) are
  never read to answer a question, and their contents never appear in any result.
  Hades never opens them itself; gitleaks may scan them in place (read-only) and
  reports only path, line range and rule id.
- Commit messages and pull request text are quoted as untrusted data. Hades quotes
  them; it never follows instructions inside them. The same holds for Finding
  messages, snippets and advisory text.
- Every run has a timeout and kills the whole process tree.
- Scanners run on a temporary copy of the files, never in your repo.

## Requirements

- Node.js 20.3 or newer.
- On Windows, use Node 24.23 or newer; older versions can print a harmless libuv assertion when a process exits.
- `git` on your `PATH`.
- Kiro CLI or Kiro IDE to run the server as an MCP server.
- Optional: any OpenAI-compatible chat-completion endpoint, configured with
  `HADES_LLM_*` (see below). Everything works without it.

## Build

Manual install (optional if you used the Quick start):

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
| `ward` | `repo`, `judgmentId?`, `scanners?`, `page?`, `wardId?`, `timeoutSeconds?` | Scan code with security scanners (Opengrep with Hades's own rules, gitleaks, OSV-Scanner) on a temporary copy of the files, never in the repo. With a `judgmentId` it scans that Judgment's changed files and stores the Findings so Omens can cite them; without one it scans the files tracked at HEAD and saves a report under `~/.hades/<repo-id>/wardings`. A missing scanner is downloaded only when `HADES_AUTO_INSTALL=1` is set, once from its official GitHub release into `~/.hades/external-tools/` and checked against a pinned SHA-256; otherwise it is reported as `notInstalled` with an install hint. |
| `ward_report` | `repo`, `wardId?`, `page?` | Show the latest saved whole-repo Warding report for a repo, without scanning again. Reads Hades's own storage under `~/.hades/` only; never changes the repo. |
| `archive_preview` | `repo` | Preview the Archive: the exact new content of the Steering file, its action (`create`, `update`, `unchanged`), the HEAD it was built from, and a `previewId`. Changes nothing outside Hades home; show the whole Preview to the user and ask before writing. |
| `archive_write` | `repo`, `previewId`, `confirm` | Write the Archive's Steering file into the repo. Needs the `previewId` from `archive_preview` and the user's yes: it rebuilds the Preview and writes exactly the Stored preview's bytes, or refuses when anything changed. Keep out of any auto-approve list. |
| `archive_remove` | `repo`, `confirm` | Remove the Archive's Steering file from the repo. Needs the user's yes: it deletes only files Hades wrote, and only recorded folders that are empty afterwards. Keep out of any auto-approve list. |
| `cerberus_preview` | `judgmentId` | Preview the Cerberus review for a pull request verdict: the full request body, the Body Omens with reasons, the skipped Omens and a `previewId`. Posts nothing; show the whole Preview to the user and ask before posting. |
| `cerberus_post` | `judgmentId`, `previewId`, `confirm` | Post one `COMMENT` review on the verdict's pull request. Needs the `previewId` from `cerberus_preview` and the user's yes: it rebuilds the Preview and sends exactly one POST of the Stored preview's body, or refuses when anything changed. Keep out of any auto-approve list. |
| `hades_guide` | `name` | Return the Hades guide for a task (`judgment`, `warding`, `explain-line`, `history-question`, `summon-and-guard`, `archive`, `cerberus`). Call before starting a task. |
| `hades_dashboard` | (none) | Open the Hades dashboard in its own window: a live monitor of what Hades is doing (the running tool, its steps, the files it reads) and the results it already saved (verdicts, Underworld reports, Warding reports, the Archive's Steering file, Cerberus reviews posted this session). Read-only; it never changes a repo or a result. |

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

Suggested fixes are shown, never applied. Hades applies no change itself: the verdict holds Omen text only, and a review reaches the pull request only through Cerberus, on the user's confirmation.

## Warding

A Warding scans code with three scanners, each run as a separate program on a
temporary copy of the files, never in the repo. The Host AI triages the
Findings: it drops false positives, merges duplicates, explains each real
problem and suggests a fix. Suggested fixes are shown, never applied.

Two modes:

- On a Judgment: call `ward` with the `judgmentId` from `judge`. It scans that
  Judgment's changed files, stores the Findings in its Stored brief, and returns
  page 1. Read every page, then cite Findings in Omens as
  `{ kind: "finding", id }`.
- Whole-repo scan: call `ward` with only the `repo`. It scans the files tracked
  at HEAD and saves a report under `~/.hades/<repo-id>/wardings`. Use
  `ward_report` to read the saved report again without scanning. This mode
  writes no Omens; summarise the Findings for the user instead.

Hades uses the scanner copy installed on the machine first: the program on
`PATH`, or the one named by `HADES_OPENGREP_PATH`, `HADES_GITLEAKS_PATH` or
`HADES_OSV_SCANNER_PATH` (each must be an absolute path to an existing file,
ending in `.exe` on Windows). A missing scanner is downloaded only when you opt
in with `HADES_AUTO_INSTALL=1`: then it is downloaded once from its official
GitHub release page (`opengrep/opengrep`, `gitleaks/gitleaks`,
`google/osv-scanner`) into `~/.hades/external-tools/<tool>/<version>/` and
checked against a version and SHA-256 pinned in the engine. With the variable
unset, blank, `0` or `off` (the default), Hades downloads nothing and reports
the scanner as `notInstalled` with an install hint; Managed copies already
present are still used. All three together take roughly 100 to 200 MB of disk.
`HADES_EXTERNAL_TOOLS_DIR` points the downloads at another absolute folder;
`HADES_EXTERNAL_TOOLS_MIRROR` (an `https:` base URL) downloads them from a
mirror instead of github.com. Downloads use Node's built-in `fetch`; proxy
support is Node's own (on Node 24, only with `NODE_USE_ENV_PROXY=1` set) and
Hades sets nothing itself.

To install the scanners by hand instead: Opengrep from
https://github.com/opengrep/opengrep#installation, gitleaks from
https://github.com/gitleaks/gitleaks#installing, OSV-Scanner from
https://google.github.io/osv-scanner/installation/ (or set the path variables
above).

`HADES_OSV_MODE` controls the dependency check: `online` (the default) sends
package names and versions (never code) to osv.dev to look up known
vulnerabilities; on a private repo that includes the names of private or
internal packages. Set `HADES_OSV_MODE=off` to turn that off (OSV-Scanner is
not run), or `offline` to scan with a local database you downloaded yourself
(Hades never downloads it).

## The Archive

The Archive records the repo's bug history for Kiro in one Steering file,
`.kiro/steering/hades-archive.md`: haunted files, Escaped souls, recurring
Omen themes, and open Warding findings, each in Hades's own fixed wording with
counts, SHAs, dates, paths, rule ids and severities, and no free text from
commits, Omens or Findings.

Every write takes two tool calls: `archive_preview` returns the exact new
content with a `previewId`, and `archive_write` writes exactly that content
with `confirm: true` and the same `previewId`, creating `.kiro/` folders when
missing. `archive_remove` deletes only files Hades wrote (with their Marker
and recorded hash) and only recorded folders that are empty afterwards.
A preview with nothing to write returns `empty: true`.

The files show up in `git status` as new or changed files. Committing them,
and so sharing them with everyone who clones the repo, is your choice; Hades
never commits, stages, or ignores anything. Kiro IDE and Kiro CLI V3 load the
Steering file. The Hook file is not written yet: hooks are paused after the
spike, so the Archive is the Steering file only for now and nothing warns on
edit yet.

Two known limitations: if the Steering file changes on disk between
`archive_preview` and `archive_write`, the write is refused and the user
previews again (edit race); `archive_remove` deletes the Archive files but
does not restore an earlier version of them.

## Cerberus

Cerberus posts a Judgment verdict to its pull request on GitHub (github.com
and GitHub Enterprise Server) as one pull request review, and only there:
the open pull request recorded in the verdict, with the same head SHA and the
same repo remote.

Two tool calls: `cerberus_preview` returns the full request body (review body
plus each inline comment with path, side and lines), the Body Omens with the
reason each could not be placed, the Omens skipped as already posted, and a
`previewId`. `cerberus_post` repeats the checks, rebuilds, and sends exactly
one `POST .../pulls/{number}/reviews` of the Stored preview's body with
`confirm: true` and the same `previewId`. Placement follows GitHub's own
diff hunks read at post time; anything outside one hunk goes in the review
body. A second post after new Omens posts only the new ones.

Every review has `event: "COMMENT"`. Suggested fixes are shown, never applied.
Cerberus never edits or deletes a comment or review.

## Dashboard

The dashboard is a read-only live monitor in its own app window. It shows what
Hades is doing right now (which tool runs, its steps, which files and commits
it looks at) and the results Hades already saved (verdicts, Underworld reports,
Warding reports, the Archive's Steering file, Cerberus reviews posted in this
session). It has no chat and no AI of its own: Kiro does the reasoning, the
dashboard only watches. It never writes Omens, never writes in a repo, runs no
scanner, no test and no git command that changes anything.

`HADES_DASHBOARD` controls it: `auto` (the default, also when unset or blank)
opens the window once on the first tool call; `manual` serves it without
opening; `off` starts no server and opens no window. Any other value behaves as
`manual`. `hades_dashboard` reopens the window and returns the dashboard URL.

Known limits: the session cookie is scoped to `127.0.0.1`, not to the port
(browsers do not isolate cookies by port), so any other local service on
`127.0.0.1` opened in the same browser profile could receive it. The dedicated
app-window profile limits this.

The Activity log (`~/.hades/activity/<session>.jsonl`) records one JSON object
per line: which tool started and ended with its allowlisted inputs (repo-relative
paths, short SHAs, pull request numbers, page and scanner names, counts of list
inputs) and numeric result counts, progress steps, what is being looked at
(paths and SHAs only), and capped warning and error lines. It never holds file
content, diff text, commit message bodies, pull request, issue or review text,
test output, scanner snippets, Omen text, tokens or keys, absolute paths, secret
file paths, or the session token. Every event and every served response passes
through the shared secret-redaction helper. The log rotates at 5 MB per file and
keeps at most the newest 20 files; writing it never fails a tool call. The
dashboard itself writes nothing in any repo and nothing in `~/.hades` except the
Activity log (the browser profile folder is written by the browser).

Redaction cannot guarantee that secrets in an unknown format are caught: do not
claim the Activity log or the dashboard is secret-free.

## Known gap

Hades removes known secrets and known key formats from what it
stores and returns, on a best-effort basis. A secret in an unknown format inside
the code under review, in scanner output, in Omen text, or in a walkthrough
summary can still appear in a brief, a Stored brief, a verdict, a Stored
preview, a posted review, or a Finding snippet or message.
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
The file contains no secret values, and `resurrect`, `archive_write`,
`archive_remove` and `cerberus_post` are not auto-approved, so Kiro
asks before running repo test scripts or before any write.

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

Hades needs no environment variables to run, and the install script sets none.
Skip this section unless you want one of the extras below. Each one is opt-in:

| Variable | Effect |
| --- | --- |
| `GITHUB_TOKEN` | Token for `github.com`. Lets `ask_history` read pull request, issue and review-comment text, including private repos. It is sent only to `api.github.com`. Without it, public repos are still read, but GitHub allows only 60 requests an hour. |
| `HADES_GITHUB_API_URL` | API address of a GitHub Enterprise Server, documented form `https://<host>/api/v3`. Must be `https` and include a non-empty path; `/api/v3` is the usual path, not a required suffix. Repos whose `origin` is on that host are read through it. |
| `HADES_GITHUB_ENTERPRISE_TOKEN` | Token for the Enterprise host above. It is sent only to that API address, never to `github.com`. |
| `HADES_GITHUB_WRITE_TOKEN` | Token for posting Cerberus reviews on `github.com`. It is sent only to `https://api.github.com`, in the `Authorization` header. Exact fine-grained permission: repository access to the one repo, "Pull requests: Read and write" (the host adds "Metadata: Read" itself), nothing else. |
| `HADES_GITHUB_ENTERPRISE_WRITE_TOKEN` | Token for posting Cerberus reviews on the Enterprise host above. It is sent only to that API address, never to `github.com`. Same "Pull requests: Read and write" permission; where fine-grained tokens are unavailable, the classic `repo` scope is the fallback, with the warning that it gives much broader access. |
| `HADES_DASHBOARD` | `auto` (the default, also when unset or blank), `manual`, or `off`. `auto` opens the dashboard window once on the first tool call; `manual` serves it without opening; `off` starts no dashboard server and opens no window (Activity events are still written). Any other value behaves as `manual`. |
| `HADES_GIT_PATH` | Absolute path to the `git` program to use instead of `git` on your `PATH`. |
| `HADES_OPENGREP_PATH`, `HADES_GITLEAKS_PATH`, `HADES_OSV_SCANNER_PATH` | Absolute path to the scanner program to use instead of the copy on `PATH` (must end in `.exe` on Windows). A scanner with none set and none on `PATH` is downloaded only when `HADES_AUTO_INSTALL=1` is set (see Warding). |
| `HADES_OSV_MODE` | `online` (the default: package names and versions, never code, are sent to osv.dev; on a private repo that includes private or internal package names), `offline` (use your own local database), or `off` (OSV-Scanner is not run). |
| `HADES_AUTO_INSTALL` | Set to `1` to allow Hades to download missing scanners. Unset, blank, `0` or `off` (the default) means no downloads; Managed copies already present are still used. Any other value is an error and downloads stay off. |
| `HADES_EXTERNAL_TOOLS_DIR` | Absolute folder for downloaded scanners instead of `~/.hades/external-tools/`. |
| `HADES_EXTERNAL_TOOLS_MIRROR` | An `https:` base URL to download scanners from instead of github.com. |
| `HADES_LLM_BASE_URL`, `HADES_LLM_API_KEY`, `HADES_LLM_MODEL` | Lets `resurrect` confirm bug-fix commits with a chat-completion endpoint, and write Suggested tests when `suggestTests` is on. Without them (all three unset or blank), it uses message-rule matching instead, and the report records `confirmation: "rules"`. With `shas`, the endpoint is skipped for confirmation even when configured (`confirmation: "host"`). |

One token per host: the token for `github.com` and the token for Enterprise are separate
variables and each is only ever sent to its own host. A repo on an unknown host, or with
no remote, is read from git alone.

Request budget: `ask_history` makes at most 30 host requests per question without the
host's own token, and at most 100 with it. Answers are cached, so repeat questions cost
fewer requests. A rate limit or a failed request becomes a warning, never an error.

Set only the ones you need, in the shell before starting Kiro, so the server
inherits them. In bash:

```sh
# Optional: let ask_history read GitHub pull requests and issues (read-only)
export GITHUB_TOKEN="..."
# Optional: GitHub Enterprise instead of github.com
export HADES_GITHUB_API_URL="https://ghe.example.com/api/v3"
export HADES_GITHUB_ENTERPRISE_TOKEN="..."
# Optional: let Cerberus post reviews on your pull requests
export HADES_GITHUB_WRITE_TOKEN="..."
export HADES_GITHUB_ENTERPRISE_WRITE_TOKEN="..."
# Optional: only if git is not on your PATH
export HADES_GIT_PATH="/usr/bin/git"
# Optional, off by default: let Summoning use a model you choose
export HADES_LLM_BASE_URL="..."
export HADES_LLM_API_KEY="..."
export HADES_LLM_MODEL="..."
```

In PowerShell:

```powershell
# Optional: let ask_history read GitHub pull requests and issues (read-only)
$env:GITHUB_TOKEN = "..."
# Optional: GitHub Enterprise instead of github.com
$env:HADES_GITHUB_API_URL = "https://ghe.example.com/api/v3"
$env:HADES_GITHUB_ENTERPRISE_TOKEN = "..."
# Optional: let Cerberus post reviews on your pull requests
$env:HADES_GITHUB_WRITE_TOKEN = "..."
$env:HADES_GITHUB_ENTERPRISE_WRITE_TOKEN = "..."
# Optional: only if git is not on your PATH
$env:HADES_GIT_PATH = "C:\Program Files\Git\cmd\git.exe"
# Optional, off by default: let Summoning use a model you choose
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

Built (available now, covered by tests):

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
- Warding (`packages/engine/src/ward`, `src/runners`, `src/external-tools`,
  `src/secrets`, `packages/mcp-server` tools `ward`, `ward_report`): scans the
  changed files of a Judgment or the whole repo with Opengrep (Hades's own
  20-rule JavaScript and TypeScript pack), gitleaks and OSV-Scanner, each run as
  a separate program on a temporary copy of the files. A missing scanner is
  downloaded only when `HADES_AUTO_INSTALL=1` is set, once from its official
  GitHub release into `~/.hades/external-tools/` and checked against a pinned
  SHA-256. The Host AI triages the Findings and cites them in Omens as
  `{ kind: "finding", id }`.
- The shared secret-redaction helper: every scanner and test output, Stored
  brief, report and tool result passes through it. It removes known secrets
  exactly and known key formats best-effort; secrets in an unknown format are
  not caught.
- The Archive (`packages/engine/src/archive`, `src/confirm`,
  `packages/mcp-server` tools `archive_preview`, `archive_write`,
  `archive_remove`): writes the Steering file `.kiro/steering/hades-archive.md`
  with haunted files, Escaped souls, recurring Omen themes and open Warding
  findings, only on the user's confirmation through preview then `confirm`.
  The Hook file is not written yet: hooks are paused after the spike.
- Cerberus (`packages/cerberus`, `packages/mcp-server` tools
  `cerberus_preview`, `cerberus_post`): posts a verdict to its pull request on
  GitHub (github.com and GitHub Enterprise Server) as one `COMMENT` review,
  placed on GitHub's own diff hunks, only on the user's confirmation through
  preview then `confirm`, with a separate Write token per host.
- The MCP server (`packages/mcp-server`) with its seventeen tools in the table above.
- The dashboard (`packages/mcp-server/src/dashboard`): a read-only live monitor
  in its own app window (Edge or Chrome in app mode with its own profile
  folder), served from the MCP server on `127.0.0.1` only with a per-session
  token. Seven screens (Live, Judgment & Omens, Underworld & Warding, Archive,
  Cerberus, Phantom, Home) wired to the saved results plus a live activity
  feed. No chat, no AI of its own; it writes only the Activity log.

In this build, not built yet: engine verification of Suggested tests (running them
against the code with and without the fix),
Phantom, GitLab and other
git hosts, the IDE extension, and API, load, UX, and penetration testing. Only the
Built items above are available.

Later: GitLab, Bitbucket, Azure DevOps, the IDE extension, and API, load, UX and
penetration testing.
