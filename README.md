# Hades

Hades is an underworld-themed code review and testing suite: Judgment reviews
code with cited history, Summoning proves which old bugs the current tests would
miss, and Warding, Phantom, Cerberus, and The Archive will cover scans, UI tests,
pull-request review, and steering memory. What is built today is the Summoning side:
Hades reads a repo's git history, finds past bug fixes, and replays each fix in a
temporary copy running the repo's own test command. It never modifies your code: it
reads the repo, reports what it found, and suggests a test that would catch each
missed bug. You decide what to apply.

Through Kiro CLI and Kiro IDE, Hades runs as an MCP server over stdio. The model in
Kiro does the reasoning; Hades hands it verified evidence (commits that exist, quoted
history, Summoning labels). Every finding is backed by evidence: the repo's git
history or a test run. Hades never invents a reason.

Names you will see: a **Summoning** is one bug-resurrection run; an **Escaped soul**
is an old bug the tests still miss; **Buried** means the tests catch it; **Lost**
means the run could not decide; **The Underworld** is the saved Summoning report;
an **Echo** is a quoted piece of history evidence.

## Safety promises

- Your working tree is never changed. A Summoning runs only in a temporary git
  worktree, which is removed when the run finishes or is cancelled.
- Test files are never reverted as part of a Summoning.
- Only commit SHAs returned by a Hades tool are cited. A SHA that no longer exists is
  dropped from saved reports with a warning.
- Reports and caches live under `~/.hades/`, never inside your repo.
- Secrets (`GITHUB_TOKEN`, `HADES_LLM_API_KEY`) only come from the environment. They
  never appear in tool input, results, logs, reports, or cached files.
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
| `summon` | `repo` | Preview a Summoning: lists past commits that look like bug fixes, with the files each would revert. Reads git history only; runs no tests and writes nothing. |
| `resurrect` | `repo`, `limit?`, `shas?` | Run a Summoning: undoes past bug fixes one at a time in a temporary git worktree and runs the repo's own test command to label each `escaped`, `buried`, or `lost`. Runs repo scripts and may take minutes; never changes your working tree. Saves the report under `~/.hades/reports`. Default `limit` is 5; pass `shas` (from the `summon` list) to summon exactly those commits. |
| `resurrection_report` | `repo` | Show the latest saved Summoning report for a repo. Runs nothing. |
| `ask_history` | `repo`, `file`, `lines?`, `symbol?` | Explain the history of a file, line range, or symbol, with quoted echoes that can be cited. Reads git and, for GitHub repos, the GitHub read API; caches under `~/.hades`. |
| `rank_haunted` | `repo` | Rank files by past fixes, reverts, and Escaped souls. Reads git history and saved reports only. |
| `hades_guide` | `name` | Return the Hades guide for a task (`review-changes`, `explain-line`, `history-question`, `summon-and-guard`). Call before starting a task. |

`repo` is always an absolute local path to a git repo. `file` is always repo-relative;
absolute paths, `..` segments, and secret files are rejected before anything runs.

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

Hades needs no environment variables to run. Two groups change what it can do:

| Variable | Effect |
| --- | --- |
| `GITHUB_TOKEN` | Lets `ask_history` read pull request and issue text for GitHub repos, including private repos. Without it, public GitHub repos are still read, but GitHub allows only 60 requests an hour; the token raises that limit and allows private repos. |
| `HADES_LLM_BASE_URL`, `HADES_LLM_API_KEY`, `HADES_LLM_MODEL` | Lets `resurrect` confirm bug-fix commits with a chat-completion endpoint. Without them (all three unset or blank), it uses message-rule matching instead, and the report records `confirmation: "rules"`. With `shas`, the endpoint is skipped even when configured (`confirmation: "host"`). |

Set them in the shell before starting Kiro, so the server inherits them. In bash:

```sh
export GITHUB_TOKEN="..."
export HADES_LLM_BASE_URL="..."
export HADES_LLM_API_KEY="..."
export HADES_LLM_MODEL="..."
```

In PowerShell:

```powershell
$env:GITHUB_TOKEN = "..."
$env:HADES_LLM_BASE_URL = "..."
$env:HADES_LLM_API_KEY = "..."
$env:HADES_LLM_MODEL = "..."
```

Do not put values in `mcp.json`. A partially set `HADES_LLM_*` group is treated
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

- The Summoning engine (`packages/engine`): finds bug-fix commits, confirms them
  (host-chosen, rules, or endpoint), runs each in a temporary worktree with the
  repo's test command, labels each fix, and saves the report.
- The history reader with `said`/`inferred`/`none` echoes.
- Haunted-file ranking by past fixes, reverts, and Escaped souls.
- The MCP server (`packages/mcp-server`) with its six tools in the table above.

Planned (not available yet; not documented here beyond this list): Judgment,
Warding, Phantom, Cerberus, The Archive, GitLab and other git hosts, the desktop
app, the IDE extension, and API, load, UX, and penetration testing. Only the
Built items above are available.
