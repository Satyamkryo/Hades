# Dashboard real-repo check

Date: 2026-12-04. Host: Kiro IDE on Windows, model Claude Haiku 5.5. Hades built from `feat/dashboard`.
Scanners: gitleaks 8.30.1, Opengrep 2.1.0, OSV-Scanner 2.7.1 (managed copies). git 2.45.1.windows.1.

## Setup

- `~/.hades` backed up to `~/.hades-backup-dash`.
- `E:\demo\dayjs\.kiro\settings\mcp.json` holds the only `hades` entry for the workspace, with
  `HADES_GITHUB_ENTERPRISE_WRITE_TOKEN` set to a fake value joined from parts in PowerShell.
- "Before" HEAD and `git status --porcelain` of `E:\demo\dayjs` recorded.

## Calls (one prompt each, dashboard window open)

| Call | Result in Kiro | Dashboard |
| --- | --- | --- |
| `hades_dashboard` | Window opened, URL returned | Live: "Dashboard finished" |
| `judge` on dayjs, commit HEAD | Kiro read the full brief (diff, history, Echoes) and called `submit_omens`: 1 nitpick accepted, verdict saved | Live showed each step (Read the diff, Sorted 1 files, haunted scores, Digging up history 1 of 1 README.md, brief, hand to Kiro) and the README.md peek; Judgment & Omens showed the new Omen, its Echo and Kiro's summary |
| `ward` on dayjs | 3 scanners ran, 355 findings over 3 pages; Kiro read pages 2 and 3 using the wardId from the "Next:" line | Live showed "Warding in progress" with the scanner steps; Underworld & Warding showed 355 findings, counts by severity and scanner run times |
| `resurrect` on dayjs, limit 2 | Baseline failed: dayjs's `npm test` runs the Windows `date` command, which waits for input | Live showed the Summoning steps up to the baseline |
| `resurrect` on colord, limit 2 | Baseline 204/204; 2 fixes summoned, both Buried; repo unchanged | Live ring advanced per Summoning with SHA and label; Underworld (colord) showed 2 summoned, 2 Buried |
| `archive_preview` then `archive_write` (after the user's yes) on dayjs | Preview shown, nothing written until yes; then `.kiro/steering/hades-archive.md` written | The Archive showed path, size, built time, HEAD, "matches record" and the exact file text |

Home and the sidebar listed dayjs, colord and hades-test with their live state; the selected repo
followed the page and the running call.

## Repo and token checks

- `Compare-Object` of the "before" and "after" HEAD and `git status` of `E:\demo\dayjs` (taken
  before the Archive write) printed nothing: the repo was unchanged by `judge`, `ward` and
  `resurrect`.
- `Select-String -SimpleMatch` for the fake token over `~/.hades/activity/*.jsonl` printed nothing.

## Issues found during the check and fixed

- Kiro shows the model only the text content of a tool result. Every tool now also returns the full
  structured result as a second text block, and any "Next:" line comes first.
- `judge` failed MCP output validation for commit targets (`commits`, `commitsMore`, `pr`,
  `diffSource`, `headLocal` were not in the output schema). Added.
- Dashboard: hidden elements were shown because of inline styles; the live stream listened for the
  wrong event name; mockup sample values and placeholder flashes; Hiro show and hide; Archive entry
  counts included placeholder lines. All fixed.

## Known

- Ward pages near the 60 KB budget are longer than Kiro passes to the model in one piece, so Kiro
  read the rest from its saved tool output.
- Opengrep reports 16 findings in its scanner status while 15 are stored.
- `E:\demo\dayjs\.kiro\settings\mcp.json` is deleted after the recorded run.
