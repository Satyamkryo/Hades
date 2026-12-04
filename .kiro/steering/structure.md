# Structure

packages/engine        history reader, resurrector, reviewer, runners, git host adapters (read),
                       memory writer (pure logic, no UI)
packages/mcp-server    exposes engine functions as MCP tools; thin layer only
packages/cerberus      (in this build, not built yet) PR reviewer: posts reviews to GitHub (the only package that writes to a
                       git host)
packages/mcp-server/src/dashboard  (in this build, not built yet) live monitor: activity feed, local
                       read-only dashboard server, app window (no separate app package)
packages/vscode-ext    renders omens inline in Kiro IDE (later; dropped for now)
demo/                  scripts that clone demo repos at runtime (never commit their code)

Inside the engine:
- `src/hosts/`    one `GitHost` interface, one adapter per host (github.ts; gitlab.ts later),
                  remote URL parsing and host detection
- `src/runners/`  one file per external tool (opengrep.ts, gitleaks.ts, osv.ts,
                  playwright.ts), all returning typed results
- `src/review/`   reviewer, triage, omen rendering
- `src/phantom/`  Playwright exploring, test writing, running and verdicts

Keep the engine independent of MCP, VS Code and any git host SDK so it can be tested alone.
Small files, one responsibility each. Explain non-obvious git commands in comments.
