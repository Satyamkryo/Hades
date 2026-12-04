# Warding real-repo check (dayjs)

Run: `tsx scripts/ward-check.ts` (default range `HEAD~5..HEAD`) on 2026-12-04 against
`E:\demo\dayjs`. Hades home was backed up before the run. Log: `ward-check-2.txt`.

## dayjs HEAD

- HEAD at start and end: `d3e43be0489ff1d010aca42b3115b6059215ed60` (range `73017be..d3e43be`).
- Before-and-after comparison: `E:\demo\dayjs start/end: UNCHANGED`.
- Script failures: 0.

## Scanners (all managed copies, downloaded by Hades)

| Scanner | Version | Source | Status |
| --- | --- | --- | --- |
| gitleaks | 8.30.1 | managed (downloaded by Hades) | ran |
| opengrep | 2.1.0 | managed (downloaded by Hades) | ran |
| OSV-Scanner | 2.7.1 | managed (downloaded by Hades) | ran |

OSV mode: `online`.

## Download pass

- One `ward` call with `HADES_EXTERNAL_TOOLS_DIR` pointed at an empty
  `hades-ward-check-tools-*` folder and no Scanner on `PATH`: ready after
  1 call, 30.0 s wall time, `gitleaks=ran, opengrep=ran, osv=ran`.
- The tools folder was deleted afterwards: yes.

## Warding on the range Judgment (`j-01a2405e8a3e-2f7525dcec5d518d`)

- 1 page, 0 findings (`gitleaks=ran`, `opengrep=nothingToScan`, `osv=nothingToScan`).
- Files scanned: 1. Skipped: none.
- Duration: 1.5 s.
- `submit_omens`: 0 accepted, 1 rejected (`file-not-in-diff`: "package.json is not in this Judgment's diff"). No `inDiff` Finding existed, so no finding-citing Omen could be built; the unknown-evidence rejection path was not exercised on this Judgment.
- `judgment_report` read back the latest Judgment for dayjs (from an earlier run) with no errors.

## Whole-repo Warding (dayjs)

- 3 pages, 355 findings (`gitleaks=ran 8.30.1`, `opengrep=ran 2.1.0`, `osv=ran 2.7.1`).
- Page durations: page 1 15.5 s, page 2 0.2 s, page 3 0.2 s.
- Files scanned: 379. Skipped: 1 `binary`.
- Findings by scanner: gitleaks 0, opengrep 15, osv 340 (the per-Scanner run headers reported 16 opengrep findings before mapping).
- Findings by scanner and severity: opengrep/WARNING 15, osv/CRITICAL 28, osv/HIGH 159, osv/MODERATE 125, osv/LOW 28.
- Warnings: 6 (the opengrep `--x-` API note, the OSV-Scanner snapshot-dir lines, and the gitleaks `leaks found` lines on the planted-file runs).
- `ward_report`: page 1 of 3, 144 of 355 findings shown.

## Planted fake secrets (throwaway clone `hades-ward-check-4b03acad`)

- Two fake npm tokens built at run time (one source file, one `.env.ward-check` file).
- Uncommitted `ward`: gitleaks ran with 2 findings, one per planted file (rule `npm-access-token`, path and line range only, no snippet); opengrep ran with 0 findings; OSV-Scanner `nothingToScan`; 1 file scanned, 1 `secretFile` skipped.
- After committing the source file, whole-repo `ward`: 380 files scanned, 1 `binary` skipped; gitleaks ran with 1 finding (the planted source file, no snippet); opengrep 16 findings; osv 340 findings.
- Neither planted value appeared in any of the 11 tool results or in the clone's Repo folder under Hades home.
- Clone folder deleted: yes. Clone Repo folder under Hades home deleted: yes.

## Bugs found and fixed during the check

1. Opengrep version probe failed under the allowlisted Scanner environment ("could not run the downloaded opengrep"): osemgrep aborts with `Sys_error ... home: No such file or directory` when the redirected `$HOME` folder does not exist. Fixed by probing with a skeleton snapshot dir whose `home/` and `tmp/` folders are created; tokens, keys and `HADES_*` are still dropped.
2. The check script passed the whole `nextPage` object (`{"tool","input"}`) as the page-2 `ward` arguments. Fixed to pass only its `input`.

This passing run was recorded after both fixes.

## Kiro Host call (20.3)

PENDING — not run yet.

- Prompt: "Use Hades to review my last 3 commits in E:\demo\dayjs: run judge, then ward with the judgmentId, read every page, and submit Omens that cite any real finding."
- Whether the host called `ward`: pending.
- Whether it cited a finding with `{ kind: "finding", id }`: pending.
- Whether that Omen was accepted: pending.
