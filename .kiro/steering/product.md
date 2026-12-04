# Product: Hades

Hades is an underworld-themed code review and testing suite. It runs in Kiro CLI and Kiro IDE
through MCP, with a live dashboard window that shows what it is doing, reviews pull requests on GitHub (github.com and Enterprise
Server), and works on local repos with no git host. It reviews, scans and tests code and
suggests fixes ("omens"). It NEVER modifies the user's code, except for the Archive files
on the user's confirmation, and it posts nothing except a Cerberus review on the user's
confirmation.

Status: built today are Judgment, Summoning, Warding, the history tools (`summon`, `resurrect`,
`resurrection_report`, `ask_history`, `rank_haunted`, `hades_guide`, `hades_dashboard`, `judge`,
`submit_omens`, `judgment_report`, `ward`, `ward_report`), the Archive tools
(`archive_preview`, `archive_write`, `archive_remove`), the Cerberus tools
(`cerberus_preview`, `cerberus_post`) and the dashboard (a read-only live monitor
window with its Activity log) through the MCP server.
In this build, not built yet: Phantom. Later: GitLab, Bitbucket, Azure DevOps, the IDE extension, and API,
load, UX and penetration testing. User-facing text never describes an unbuilt feature as
available.

Features:
- Judgment (review, built): uncommitted, staged, commit, range, branch, unpushed, pushed
  commits, pull requests. Suggested fixes are shown as diffs, never applied.
- Summoning (built): undo past bug fixes in a temporary git worktree and run the repo's tests, to
  prove which old bugs the current tests would miss. Results: "escaped soul" (tests miss
  it), "buried" (tests catch it), "lost" (could not decide).
- Warding (built): quality and security scan with open-source scanners (Opengrep with
  Hades's own rules, gitleaks, OSV-Scanner) on a temporary copy of the files. Each
  scanner is installed by the user, or downloaded by Hades unchanged from the official
  release at a pinned version and SHA-256 into `~/.hades/external-tools/`, only when
  `HADES_AUTO_INSTALL=1` is set. The Host AI triages the Findings into omens.
- Phantom (in this build, not built yet): write and run a Playwright test for a flow of a running app (localhost or an
  allowlisted host), report what broke.
- The Archive (built): bug-history Steering file `.kiro/steering/hades-archive.md`, written
  only on the user's confirmation through preview then `confirm`. The Hook file is not
  written yet: hooks are paused after the spike, so nothing warns on edit yet.
- Cerberus (built, GitHub only): posts a verdict to its pull request as one `COMMENT`
  review, only on the user's confirmation through preview then `confirm`, with a separate
  Write token per host (`HADES_GITHUB_WRITE_TOKEN` for github.com,
  `HADES_GITHUB_ENTERPRISE_WRITE_TOKEN` for Enterprise Server).

Dashboard (built): a live monitor in its own app window, opened by the MCP
server on the first tool call: what Hades is doing, which files it reads, and its saved results.
Read-only, with no AI of its own; Kiro does the reasoning.

Later: a standalone AI mode and repo chat in the dashboard, a packaged desktop app, API testing, load testing, UI/UX and workflow checks, penetration testing, an IDE
extension (dropped for now: Hades already runs in Kiro IDE and Kiro CLI through MCP), GitLab,
Bitbucket and Azure DevOps.

Every omen is backed by evidence: git history ("echoes": commit, PR/MR, issue), a scanner
finding, or a test run. Echo confidence:
- "said": quoted from a real commit message, PR, MR or issue
- "inferred": guessed from the diff, must say "probably"
- "none": no record explains this; never invent a reason

Works on any repo, including tiny or history-poor ones: fall back to diff and code review.

Theme: one underworld theme everywhere (names, colors, icons). Explanations stay in
plain English. Severity stays plain: critical, warning, nitpick.
