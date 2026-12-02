# Product: Hades

Hades is an underworld-themed code review and testing suite. It runs in Kiro CLI and Kiro IDE
through MCP and as a desktop app, reviews pull requests on GitHub (github.com and Enterprise
Server), and works on local repos with no git host. It reviews, scans and tests code and
suggests fixes ("omens"). It NEVER modifies the user's code.

Status: built today are Judgment, Summoning and the history tools (`summon`, `resurrect`,
`resurrection_report`, `ask_history`, `rank_haunted`, `hades_guide`, `judge`,
`submit_omens`, `judgment_report`) through the MCP server.
In this build, not built yet: Warding, the desktop app, Phantom, Cerberus (GitHub
only) and The Archive. Later: GitLab, Bitbucket, Azure DevOps, the IDE extension, and API,
load, UX and penetration testing. User-facing text never describes an unbuilt feature as
available.

Features:
- Judgment (review, built): uncommitted, staged, commit, range, branch, unpushed, pushed
  commits, pull requests. Suggested fixes are shown as diffs, never applied.
- Summoning (built): undo past bug fixes in a temporary git worktree and run the repo's tests, to
  prove which old bugs the current tests would miss. Results: "escaped soul" (tests miss
  it), "buried" (tests catch it), "lost" (could not decide).
- Warding (in this build, not built yet): quality and security scan through installed open-source scanners (Opengrep with
  Hades's own rules, gitleaks, OSV-Scanner), triaged by the LLM into omens.
- Phantom (in this build, not built yet): write and run a Playwright test for a flow of a running app (localhost or an
  allowlisted host), report what broke.
- The Archive (in this build, not built yet): bug-history steering files and a warning hook, only on request.

Desktop app (in this build, not built yet): dashboard, chat about the repo, scans.

Later: API testing, load testing, UI/UX and workflow checks, penetration testing, an IDE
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
