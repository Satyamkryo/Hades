# Recorded Scanner output for runner tests (task 1.2)

This folder holds the real JSON output recorded by the warding spike
(`packages/engine/test/spike/warding-spike.test.ts`, run with
`HADES_WARDING_SPIKE=1`). Runner tests (`test/runners-*.test.ts`) replay these
files so they pass with no Scanner installed.

Recorded 2026-12-02 with Opengrep 2.1.0, gitleaks 8.30.1, OSV-Scanner 2.7.1
(see `.kiro/specs/warding/spike.md`). Re-recorded 2026-12-03 with the Managed copies in
`~/.hades/external-tools/`: `opengrep-findings.json`, `opengrep-local-rules.json`,
`gitleaks-findings.json`, `gitleaks-redact-report.json`, `osv-findings.json` and
`osv-offline-no-db.json`. `osv-offline.json` is still the 2026-12-02 recording made
with the staged offline DB.

Placeholder convention: any secret-looking value the spike planted at run time
is replaced before saving. Runner tests fill the placeholders back in at run
time from parts (never one literal), per Requirement 24.1.

| Placeholder | Meaning |
| --- | --- |
| `__HADES_PLANTED_SECRET__` | any of the five planted fake keys (aws, github, generic, stripe, google) |
| `__HADES_SPIKE_ROOT__` | the spike's `hades-ward-spike-*` folder (absolute path; holds the user name, so never kept) |
| `__HADES_SPIKE_ROOT_DOTTED__` | the same folder in Opengrep's dotted `check_id` prefix form (drive dropped, separators as dots) |

gitleaks runs with `--redact=100`, so its `Secret` and `Match` fields already read
`REDACTED` and the planted values never appear: the gitleaks files hold no
`__HADES_PLANTED_SECRET__`. Runner tests that need a raw value write a planted
value into `Secret` and `Match` at run time. Tests replace `__HADES_SPIKE_ROOT__`
with their own snapshot folder before parsing.

Recorded again on the second spike pass (`HADES_WARDING_SPIKE=download`), with
the copies the spike downloaded from the official releases.

| File | Content |
| --- | --- |
| `opengrep-findings.json` | findings run: 1 result, `extra.severity` ERROR |
| `opengrep-local-rules.json` | local-rules run behind the dead proxy (byte-identical) |
| `gitleaks-findings.json` | snapshot report: 5 records, all five rule ids |
| `gitleaks-redact-report.json` | redaction-check snapshot report (same 5, redacted) |
| `osv-findings.json` | online stdout: 1 result, 4 advisory groups |
| `osv-offline.json` | offline stdout with staged DB: identical groups |
| `osv-offline-no-db.json` | offline stdout without DB (`results: []`) |
