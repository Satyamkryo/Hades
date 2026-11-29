# Real-repo check (task 15)

## 15.1 Scripted check: `npm run mcp-check`

Run on 2026-11-28 (machine clock), Node v24.4.1, after one `npm run build`. The script spawns
`packages/mcp-server/dist/index.js` over stdio with every `HADES_LLM_*`, `GITHUB_TOKEN` and
`GITLAB_TOKEN` removed from the environment, so Summoning used the rules path (no LLM). Clones:
`E:\demo\dayjs` (d3e43be, branch dev) and `E:\demo\colord` (6f98b80, branch master).

| Call | Repo | Duration | Result |
| --- | --- | --- | --- |
| `summon` | dayjs | 0.6 s | 280 fixes, mode `message`; 12 listed, 268 more in the structured result |
| `rank_haunted` | dayjs | 0.5 s | 10 files from 500 commits; top: `types/index.d.ts` (score 65.2, 21 fixes) |
| `ask_history` (`types/index.d.ts`) | dayjs | 15.8 s | 50 commits, 50 echoes, all `said`; 29 commits without GitHub context (request budget reached) |
| `hades_guide` (`summon-and-guard`) | none | 0.0 s | "Guide summon-and-guard is not available yet." Known guides: review-changes, explain-line, history-question, summon-and-guard |
| `resurrect` | dayjs | 3.7 s | **baseline failed**; 0 fixes processed; report saved |
| `resurrection_report` | dayjs | 0.4 s | 0 fixes, chosen by rules; escaped 0, buried 0, lost 0 |
| `resurrect` limit 2 | colord | 56.0 s | 2 fixes, chosen by rules (no LLM configured); escaped 0, buried 2, lost 0 |
| `resurrect`, cancelled by the client after 20 s | colord | 20.0 s | client got `MCP error -32001: AbortError`; server logged `resurrect cancelled`; no new report |
| `resurrection_report` | colord | 0.4 s | still the report of the limit-2 run (2 fixes, buried 2) |

### dayjs `resurrect`: baseline failed

The MCP tool has no test-command input, so the repo's default `npm test` ran. It failed in
3.7 s and Summoning stopped with the honest baseline-failed result, as expected. The recorded
excerpt shows a different cause than the DST test on Node 24: dayjs's `test-tz` script runs the
Windows `date` command, which prompts "Enter the new date: (dd-mm-yy)" and fails without a
terminal. The first `test-tz` step therefore never reaches jest. Either way no commit was
reverted, and the baseline-failed path works.

### Working tree and worktrees

Before and after the whole run (3 s settle after the client closed):

| Repo | `git worktree list` | `git status --porcelain` |
| --- | --- | --- |
| dayjs | unchanged (only `E:/demo/dayjs d3e43be [dev]`) | unchanged (clean) |
| colord | unchanged (only `E:/demo/colord 6f98b80 [master]`) | unchanged (clean) |

No `hades-summon-*` folders were left in the OS temp directory.

### Notes for review

- `hades_guide summon-and-guard` is listed as known but its text is not shipped yet. This is
  the existing server behaviour; the check only records it.
- The cancelled run was cancelled from the client (abort signal), which sends an MCP
  cancellation. The server cleaned up: worktree list unchanged, no temp leftovers.
- Report files are written under `~/.hades/reports/` (outside both repos).

## 15.2 Kiro CLI calls through the project `mcp.json`

Host: Kiro CLI 3.6.0, model Claude Haiku 5.5. Total cost for both prompts: 0.05 credits. One
prompt each, on `E:\demo\dayjs`.

| Tool | Duration | Result |
| --- | --- | --- |
| `summon` | 0.6 s | 280 candidates in message mode; preview only, nothing reverted |
| `ask_history` on `src/index.js` | 15.8 s | 50 commits, 50 `said` echoes; warning "GitHub request budget reached; 29 commits have no GitHub context" |

### Findings

- (a) Kiro called `hades_guide` first and got "not available". Fixed: a known guide without a
  file now returns "This guide has not been written yet; continue without it." in both the
  text and the summary, and the Server instructions now say "If a matching Hades guide is
  available, read it with hades_guide before the task."
- (b) Kiro read the tool list in `AGENTS.md`, which omitted the `repo` parameter. Fixed: the
  MCP tools line in `AGENTS.md` now shows the real inputs of the six built tools and lists the
  planned tools after them, marked planned.
- (c) `summon` lists release and docs commits (for example "chore(release)") that have nothing
  to revert. Not fixed here; open for a later change.