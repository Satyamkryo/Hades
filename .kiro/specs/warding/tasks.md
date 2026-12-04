# Implementation Plan: Warding

## Overview

This plan builds Warding, the quality and security scan in which Hades runs the Scanners (the
user's own install, or a copy Hades downloads into `~/.hades/external-tools/`) on a temporary copy
of the files and the Host AI triages the Findings. It starts
with a Windows spike on the real Scanners, then the Shared redaction helper and the switch of
Judgment, Summoning and the Server to it, then the runners, the Rule pack, the scan snapshot,
Findings, stores and `ward()`, the `finding` Evidence ref, the property tests, the automatic
Scanner downloads, the two MCP tools
and the guides, the check script, the docs, one checkpoint, and the real-repo check on dayjs.

## Tasks

Each task ends with `npm run build` at the root passing, plus only the test files it adds or
changes (`npx vitest run <files>` in the package). Full suites run only at the checkpoint, and
the user runs them. Every functional task builds its feature in full, exactly as the spec says,
and keeps ONE required core test (the main success path); its other edge-case tests sit in the
optional subtask right after it, marked `*` (optional: extra coverage, can be done later).
Existing tests that a change would break are updated in the required task. Paths are relative to
`packages/engine/` unless they start at the repo root or `packages/`. Every test uses a temporary
Hades home, never the real `~/.hades`. Key-shaped test values are built at run time from parts,
never stored as one literal (Requirement 24.1). Every Warding and external-tools test spies on
`globalThis.fetch` and fails if it is called (Requirement 24.2). The only required checkpoint is
task 19.

- [x] 1. Spike: the Scanners on Windows
  - [x] 1.1 `test/spike/warding-spike.test.ts`, run only with `HADES_WARDING_SPIKE=1`, skipping a
    Scanner that is not installed, everything inside a `hades-ward-spike-*` folder in the OS temp
    directory (fixture repo with a CRLF file and a split-index variant, plus a Scan snapshot
    built from it). The nine checks of the design's "Spike" section, with the exact arguments and
    environment of "Scanner arguments" and `runners/env.ts`: (1) version from `PATH` and from an
    absolute path, no shell; (2) no change outside the snapshot (fixture repo, its `.git`, the
    named home folders; recursive `fs.watch`; no git child in the fixture repo via
    `GIT_TRACE2_EVENT`); (3) JSON shape and exit codes for no findings, findings, bad argument;
    (4) gitleaks `--redact` hides a planted fake npm token from stdout, stderr and the report,
    and whether a `.gitleaks.toml` beside a single-file target is used; (5) OSV `--offline`
    without and with a local database, behind the dead proxy; (6) Opengrep with local rules only,
    same results behind the dead proxy; (7) a 1-second timeout kills each Scanner's process tree;
    (8) every flag is accepted by the installed version; (9) `git hash-object --path` on a CRLF
    checkout equals the `ls-tree` blob id, `.git` unchanged
    - _Requirements: 1.1_
  - [x] 1.2 Write `.kiro/specs/warding/spike.md`: Node, git and Scanner versions, exact arguments,
    environment variable names, each check and its result. Save each Scanner's recorded JSON
    output (any secret-looking value replaced by a placeholder the tests fill at run time) under
    `test/fixtures/ward/recorded/`. IF check 2, the redaction part of check 4, or check 7 fails
    for a Scanner, record it and STOP work on that Scanner until the user decides; other Scanners
    continue. IF check 5 cannot be run (no local database), record it and continue. Where check 8
    shows a rejected flag, update the argument list in `design.md` in this task and say so in
    `spike.md`. Record the Opengrep version used as its minimum
    - _Requirements: 1.2, 1.3, 1.4, 3.5_
  - [x] 1.3 Second spike pass in the same test file (design checks 10 to 12): for each Scanner, the
    latest release that meets the minimum of Requirement 3.5, from one unauthenticated GitHub API
    GET; per platform of Requirement 26.3 the asset name and URL, size, SHA-256 (hashed locally
    only for the Windows x64 asset downloaded and used here, matching the checksum file where
    there is one; other assets are not downloaded, and their hash comes from the checksum file,
    or, with none, from GitHub's release digest labelled "from GitHub's release digest, not
    verified locally"), archive kind, program path, kept files and licence files,
    or "not supported" when the platform has no official asset; every redirect host
    (`redirect: "manual"`); the Windows x64 copies unpacked into a temporary `tools` folder inside
    the `hades-ward-spike-*` folder and their version commands run through `execFile` (record
    SmartScreen, Defender and `Zone.Identifier`); then checks 1 to 8, which the first pass skipped
    because no Scanner was installed, run with these copies (absolute path, and the `tools`
    folder on the child's `PATH` for the bare-name part of check 1); the `tools` folder is
    deleted at the end. IF a Windows x64 copy cannot run, record it and STOP automatic download
    for that Scanner until the user decides
    - _Requirements: 1.1, 1.5, 13.5_
  - [x] 1.4 Host check (design check 13): `HADES_WARDING_SPIKE=host-prepare` creates the
    `ward-spike-host-*` fixture repo (one bug-fix commit, a test script that waits 90 s) and prints
    its path; the user makes one Kiro call, "Use Hades resurrect on <path> with limit 1.", and
    reports whether it finished and after how long; `HADES_WARDING_SPIKE=host-cleanup` deletes the
    folder. Not a stop condition
    - _Requirements: 1.6_
  - [x] 1.5 Update `spike.md` with the second pass and the Host check: the per-Scanner manifest
    values (version, assets, sizes, SHA-256, layout), the redirect hosts (they become
    `ALLOWED_DOWNLOAD_HOSTS`), the run results from the tools folder, the results of checks 1 to 8
    with those copies (versions, exit codes for no findings, findings and a bad argument, whether
    gitleaks uses a `.gitleaks.toml` beside a single-file target, whether each Scanner honours the
    dead proxy, Opengrep's partial-result exit code and its metrics and version-check flags), the
    Opengrep version run as its minimum (still open after the first pass), the Kiro long-call
    result and the Download wait chosen from it (40 s, or the measured limit minus 20 s when that
    is lower); save the recorded Scanner JSON under `test/fixtures/ward/recorded/` (the first pass
    recorded none; secret-looking values replaced by `__HADES_PLANTED_SECRET__`, the placeholder the first pass used); apply any flag
    change from check 8 to the design's argument lists and say so. IF check 2, the redaction part
    of check 4, or check 7 fails for a Scanner, record it and STOP work on that Scanner until the
    user decides; other Scanners continue. IF check 5 still cannot be run (no local database),
    record it and continue
    - _Requirements: 1.2, 1.3, 1.4, 1.5, 1.6, 3.5, 4.3.3, 9.7, 13.5_

- [x] 2. The Shared redaction helper
  - [x] 2.1 `src/secrets/formats.ts` (the seven key-format families of the design table and the
    private-key block markers) and `src/secrets/redact.ts` (`MASK`, `SECRET_ENV_NAMES`,
    `makeSecretRedactor(env, extra)` with `text()` and `lines()`: exact values longest first with
    the 10-round limit, multi-line exact values masked per line part, key-block state machine
    including blocks that start or end outside the text, known formats; doc comment stating the
    known gap). Export from `src/index.ts`. Core test `test/secrets-redact.test.ts`: a text holding
    an exact `GITHUB_TOKEN` value, one key of each format and a private-key block comes back with
    none of them and the same line count
    - _Requirements: 14.1, 14.2, 14.3, 14.4, 14.5, 14.7_
  - [ ]* 2.2 Optional: extra coverage, can be done later. In `test/secrets-redact.test.ts`: each
    format alone, values inside longer words, blank and whitespace-only env values, a value that
    reappears after one replacement, a multi-line exact value, a block with no END, an END with no
    BEGIN (key material above masked), `\r\n` line ends kept, a 5 MB text within a time bound
    - _Requirements: 14.2, 14.3, 14.4, 14.6_

- [x] 3. Switch Judgment, Summoning and the Server to the helper (required)
  - [x] 3.1 Judgment: `review/judge.ts` and `review/submit.ts` use `makeSecretRedactor(env)`;
    `review/redact-lines.ts` maps `r.lines()` onto diff lines (kinds and numbers unchanged) and
    drops its own key-block logic; `review/redact-brief.ts` loses `makeRedactor`. Update the
    existing tests that used `makeRedactor` or the old line logic (`test/judgment-redact-lines.test.ts`
    and any others the build or those tests show). Core test, new file `test/redact-switch.test.ts`:
    a Judgment of a fixture whose diff, commit subject and submitted Omen text hold a Slack-format
    key (a format only the helper knows) has it masked in the brief page, the Stored brief file and
    the verdict file
    - _Requirements: 15.1.1, 15.2_
  - [x] 3.2 Summoning: `src/report/redact-report.ts` (`redactUnderworldReport`), applied in
    `resurrect.ts` before `saveReport` and before the report is returned, and in
    `report/store.ts` `readLatestReport` on read; `summon/test-context.ts` uses the helper;
    remove `KEY_FORMATS`, `SECRET_VARIABLES` and `redactSecrets` from `report/redact.ts` (keep
    `redact`, `maskLeadingEnv`, `redactOptions`). Update existing tests that imported
    `redactSecrets`. Core test in `test/redact-switch.test.ts`: a report whose
    `testOutputExcerpt` and `baseline.excerpt` hold a Stripe-format key is saved masked, and an
    older report file written with the key unmasked is returned masked by `readLatestReport`
    - _Requirements: 15.1.2, 15.2_
  - [x] 3.3 Server: `mcp-server:src/redact.ts` `redactDeep(value, redactor)`;
    `tool-kit.ts` redacts results, errors and progress with `makeSecretRedactor(deps.env ??
    process.env)`; `log.ts` uses the helper; the `shape*` functions in `budget.ts` take a
    `SecretRedactor`. Update the existing Server tests that pass a secret list. Core test, new file
    `packages/mcp-server/test/redact-server.test.ts`: an engine error message holding a Google API
    key format reaches the tool error text and the stderr log masked
    - _Requirements: 15.1.4, 15.2_
  - [ ]* 3.4 Optional: extra coverage, can be done later. Judgment `summary` and echo text, hunk
    function contexts, pull-request title and body; Summoning suggested-test text, Test context
    messages and warnings; Server progress messages and every `shape*` function; exact values
    still masked everywhere they were before
    - _Requirements: 15.1_

- [x] 4. Runner foundation
  - [x] 4.1 `src/util/kill-tree.ts`: `killTree()` moved from `summon/process.ts`, unchanged
    behaviour; `process.ts` imports it. `src/runners/types.ts` (`ScannerName`, `ScannerStatus`,
    `ScannerRun`, `ScannerExec`, `ScannerRunResult`). Core test: rerun the existing
    `runCommand` test file(s) unchanged
    - _Requirements: 4.1_
  - [x] 4.2 `src/runners/binary.ts` (`HADES_OPENGREP_PATH`, `HADES_GITLEAKS_PATH`,
    `HADES_OSV_SCANNER_PATH`, read once, absolute existing file, `.exe` on Windows, reset for tests)
    and `src/runners/detect.ts` (version commands, version regex, minimums from the spike,
    `notInstalled` / `tooOld` / `failed`, install hints, 60 s cache with an injectable clock). The
    Opengrep minimum is the version recorded in `spike.md` by task 1.5 (at least 1.0.0). Core test
    `test/runners-detect.test.ts`, with an injected exec, the four detection cases of Requirement
    24.2: `gitleaks version 8.28.0` gives gitleaks found with version 8.28.0; ENOENT gives
    `notInstalled` with the install hint; `8.18.0` gives `tooOld`; a relative
    `HADES_GITLEAKS_PATH` gives `failed` with a message naming the variable and not its value
    - _Requirements: 3.1, 3.2, 3.3, 3.4, 3.5, 3.6, 24.2_
  - [x] 4.3 `src/runners/env.ts` `scannerEnv()`: the allowlist, the redirected home, cache,
    config and temp variables, the dead proxy for gitleaks, Opengrep and OSV offline, the user's
    proxy for OSV online, the OSV database location from the real environment. Core test
    `test/runners-env.test.ts`: from a source environment holding tokens, `HADES_*`, `GIT_*`,
    `GITLEAKS_CONFIG`, `SEMGREP_RULES` and `PATH`, the result keeps `PATH`, drops all the others,
    and points `HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `TMP` and `TEMP` into the snapshot
    - _Requirements: 4.3, 11.2, 13.4_
  - [x] 4.4 `src/runners/exec.ts` `runScanner()`: `execFile`, argument array, no shell,
    `windowsHide`, `detached` on POSIX, own timer with `killTree` (bounded 5 s wait for exit),
    32 MiB stdout cap (`tooLarge`), 2,048-character stderr tail, abort through `signal` (rejects
    with `HadesAbortError` after the tree is gone). Required core tests in
    `test/runners-exec.test.ts`: (a) a Node child (`process.execPath` with a small script) printing
    JSON returns code 0 and that stdout; (b) a timeout kills a child that spawned a grandchild, and
    both are gone (checked by their process ids)
    - _Requirements: 4.1, 4.5_
  - [ ]* 4.5 Optional: extra coverage, can be done later. Binary: unset, blank, relative, missing
    file, a `.cmd` path on Windows, memoisation. Detect: unparsable version, too old, ENOENT, cache
    expiry. Env: case-insensitive names on Windows, OSV database location per platform. Exec:
    stdout over the cap, stderr tail, abort before and during the run
    - _Requirements: 3.2, 3.3, 3.6, 4.1, 4.3, 4.5_

- [x] 5. The Rule pack
  - [x] 5.1 `rules/opengrep/README.md` (sources, licence note, how a rule is written and tested)
    and the 20 rules of the design table, one `rules/opengrep/javascript/<name>.yaml` each, written
    from the CWE entries and OWASP pages named, never from Semgrep-maintained rules; each with id
    `hades.js.<name>`, `languages: [javascript, typescript]`, severity, plain-English message,
    `cwe`, `owasp` where one applies, `references`, `author: hades`, `rule-version: 1`.
    `src/runners/rule-pack.ts` `rulePackDir()`; add `rules` to the engine's package `files`. Core
    test `test/rules-static.test.ts` (always runs): every rule file parses, ids match the pattern and
    are unique, `cwe` and a `cwe.mitre.org` or `owasp.org` link are present, and no file mentions
    `semgrep.dev`, `semgrep-rules` or a registry config
    - _Requirements: 9.1, 9.2, 9.3, 9.4, 9.6_
  - [x] 5.2 One test fixture per rule (`<name>.js`, plus `<name>.ts` where the pattern is
    type-specific) with at least one `ruleid:` line and one `ok:` line. Core test
    `test/rules-opengrep.test.ts`: `opengrep scan --test <rulePackDir>` passes for every rule when
    Opengrep is installed; skipped with a message otherwise
    - _Requirements: 9.5_

- [x] 6. Scanner runners and parsers
  - [x] 6.1 `src/runners/gitleaks.ts`: argument builder (snapshot and single in-place file, the
    flags of the design including `--redact=100`, `--exit-code 0`, `--ignore-gitleaks-allow`,
    `--gitleaks-ignore-path`, `--max-target-megabytes 2`, `--timeout` from the shared deadline,
    the `dir` command only, for the snapshot and for every in-place Secret file, never `detect`
    (spike check 4: `detect --source <file>` treats the file as a git repo and starts git on it),
    never git history, never `--config`; absolute path arguments after `--`), `--exit-code 0`
    so any non-zero exit is `failed` (spike: bad argument exits 126), report-file reading with the
    size cap, zod parse of ONLY `RuleID`, `Description`, `File`, `StartLine`, `EndLine`;
    `severity: null`. gitleaks 8.30.1 has no `Line` field (spike check 3) and Requirement 10.2
    drops `Match` and `Secret`, so no gitleaks Finding carries a `snippet`; in-place Findings also
    get `secretFile: true`. Core test `test/runners-gitleaks.test.ts`: the recorded report
    `test/fixtures/ward/recorded/gitleaks-findings.json` (`__HADES_SPIKE_ROOT__` replaced with the
    test's snapshot folder), with a planted value built at run time written into every record's
    `Secret` and `Match` (the recording holds `REDACTED` there, since `--redact=100` already masks
    them), parses into five Findings whose serialised form does not contain the planted value and
    has no `snippet`
    - _Requirements: 4.6, 4.7, 8.1, 8.2, 10.1, 10.2, 10.3, 10.4, 10.5, 12.6_
  - [x] 6.2 `src/runners/opengrep.ts`: argument builder with the exact list in `spike.md`
    (`scan --config <rulePackDir> --json --output <out>/opengrep.json --disable-nosem
    --no-git-ignore --x-ignore-semgrepignore-files --timeout 10 --max-memory 2000
    --max-target-bytes 2000000 --jobs <min(4, cpus)> --no-progress-bar`, the metrics and
    version-check flags the spike recorded, `-- <src>`; never `--config auto`, a registry id or a
    URL). `--config <rulePackDir>` is always passed: without it Opengrep never finishes behind the
    dead proxy (spike check 2), so the runner checks that `rulePackDir()` exists and holds at least
    one rule file before starting Opengrep and gives `failed` ("the Hades rule pack is missing")
    otherwise, without spawning it. Exit codes from the spike: 0 success (with or without
    results), anything else `failed`. Zod parse of `results[]` (`check_id`, `path`, `start.line`,
    `end.line`, `extra.severity`, `extra.message`, `extra.lines`, `extra.metadata.cwe`) and
    `errors[]` as warnings (one per error type, message redacted and cut to 200). `ruleId` comes
    from `check_id` with Opengrep's config-path prefix removed: Opengrep 2.1.0 reports the rule id
    prefixed with the rule file's path turned into dots (spike check 3, for example
    `<path parts>.hades.js.eval-call`), so the parser maps `check_id` to the Rule pack id that is
    equal to it or that it ends with after a `.`, choosing the longest such id; a `check_id`
    matching no Rule pack id is dropped and counted, never shown with its path prefix. Core test
    `test/runners-opengrep.test.ts`: the recorded output
    `test/fixtures/ward/recorded/opengrep-findings.json` (`__HADES_SPIKE_ROOT__` and
    `__HADES_SPIKE_ROOT_DOTTED__` replaced with the test's snapshot folder and its dotted form, and
    the spike's `hades-spike.eval-call` rule id replaced with a Rule pack id), gives the expected
    Finding with the bare `hades.js.<name>` id
    - _Requirements: 4.3.3, 4.6, 4.7, 6.10.2, 8.1, 8.2, 9.1, 9.7_
  - [x] 6.3 `src/runners/osv.ts`: `HADES_OSV_MODE` (`online` default, `offline`, `off`, invalid →
    `failed`), argument builder (`scan source --recursive --no-ignore --format json`, `--offline`),
    exit codes 0 and 1 success, 128 `nothingToScan`, the supported manifest and Lockfile names,
    zod parse into one Finding per source path, package and group (advisories, severity, message,
    fixed versions, `lines: null`, at most 20 advisories and 20 fixed versions), offline
    missing-database message (Hades never downloads the database). Core test
    `test/runners-osv.test.ts`: the recorded output gives one Finding per group with package,
    advisories and fixed versions
    - _Requirements: 4.6, 4.7, 8.1, 8.2, 13.2, 13.3_
  - [ ]* 6.4 Optional: extra coverage, can be done later. gitleaks: empty report, unparsable
    record dropped and counted, report over the cap. Opengrep: `cwe` as a string and as a list,
    `errors[]` grouping, partial-result exit code. OSV: no `database_specific`, CVSS only, no
    severity, duplicate aliases, more than 20 advisories or fixed versions, invalid
    `HADES_OSV_MODE`, exit 128, offline without a database
    - _Requirements: 8.2, 13.2, 13.3_

- [x] 7. Warding foundation
  - [x] 7.1 `git/exec.ts` `runGitBuffer()` (same code path as `runGit`, stdout as a Buffer) and
    `review/git-read.ts` `reviewGitBuffer()`. Core test, new file `test/ward-git.test.ts`: a source
    scan of every `src/ward/*.ts` call of `reviewGit` / `reviewGitBuffer` allows only `ls-tree`,
    `ls-files`, `cat-file`, `rev-parse`, `hash-object`, and no `hash-object` call with `-w` or
    `--stdin` (the scan passes on an empty folder now and guards every later task)
    - _Requirements: 7.1_
  - [x] 7.2 `src/ward/types.ts` (`WardInput`, `WardDeps`, `WardPage`, `SkipReason`, `ScanCounts`,
    `WardProgressEvent`), `src/ward/ids.ts` (`wardId` create and pattern check, Finding ids),
    `home/layout.ts` `wardingsDir()`, `src/ward/config-files.ts` (the Repo-scanner-config matcher).
    Core test `test/ward-plan.test.ts` (first case): the matcher flags `.gitleaks.toml`,
    `sub/osv-scanner.toml` and `.semgrep/rules.yml` and not `src/app.js`
    - _Requirements: 6.10.1, 16.1, 18.1_
  - [ ]* 7.3 Optional: extra coverage, can be done later. `runGitBuffer` with binary bytes and
    abort; `wardId` pattern rejects path separators, `..` and long strings; matcher case-insensitive
    at any depth, every listed name
    - _Requirements: 6.10.1, 18.1_

- [x] 8. Scan plan, snapshot, Secret files, changed-since-judge
  - [x] 8.1 `src/ward/snapshot.ts`: the `hades-ward-*` folder (`src`, `work`, `out`, `home`,
    `tmp`, `empty`), registered with the temp registry, path checks (`unwritablePath`,
    `outsidePath`), `mkdir` plus `wx` writes, removal in `finally`. Core test
    `test/ward-snapshot.test.ts`: files written at their repo-relative paths, folder removed
    afterwards, leak check clean
    - _Requirements: 6.6, 7.3_
  - [x] 8.2 `src/ward/read-content.ts` and `src/ward/plan.ts`: the fixed git reads of the design
    table (`ls-tree -r -z -l --full-tree`, `ls-files -s -z` plus `cat-file --batch-check` in
    `withIndexCopy`, `cat-file --batch` in 48 MiB chunks parsed by byte counts, working-tree reads
    with the `untracked.ts` rules), skip reasons, binary rule with the Lockfile exception, whole-repo
    limits, `configFilesIgnored`, `pr` head not local. Core tests in `test/ward-plan.test.ts`, one
    per content source: whole repo at HEAD, a `commit` Target (New-side tree), `staged` (index), and
    `uncommitted` (working tree, including an untracked file); each checks the planned paths, one
    expected file's bytes and the git call count (`gitCallCount()`)
    - _Requirements: 6.1, 6.2, 6.3, 6.5, 6.6, 6.7, 6.8, 6.9, 6.10_
  - [x] 8.3 `src/ward/secret-files.ts`: `lstat` rules, `git hash-object --path=<path> --
    <absolute path>` in `withIndexCopy` (not for `uncommitted`), blob compare, at most 20, the
    `.gitleaks.toml` skip if the spike showed it is needed. Core test `test/ward-secret-files.test.ts`:
    a tracked `.env` unchanged since HEAD is eligible for a whole-repo scan, and its content is never
    read by Hades (the test spies `fs` reads)
    - _Requirements: 12.1, 12.2, 12.3, 12.4, 12.5_
  - [x] 8.4 `src/ward/changed.ts`: changed-since-judge for `uncommitted` and `staged`. Core test
    `test/ward-changed.test.ts`: a file edited after `judge` is skipped with `changedSinceJudge`
    - _Requirements: 6.4_
  - [ ]* 8.5 Optional: extra coverage, can be done later. Snapshot: reserved names, trailing dot,
    `:` and control characters, case collision on Windows, cleanup on error and abort. Plan:
    symlink, submodule, unmerged, over 2 MB, binary non-Lockfile, binary Lockfile kept, 20,000-file
    and 200 MB limits with `incomplete`, `files` filter, `diffOmitted` files still scanned, empty
    repo, `pr` with head not local, cat-file chunking over 48 MiB. Secret files: symlink, outside
    root, too large, CRLF checkout matches with `--path`, changed working tree gives
    `secretFileNotInPlace`, the 20 cap. Changed: Shown line past the end of the file, files without
    shown hunks scanned as read, CRLF content
    - _Requirements: 6.2, 6.4, 6.6, 6.7, 6.8, 12.3, 12.4, 12.5_

- [x] 9. Findings and pages
  - [x] 9.1 `src/ward/finding.ts`: the `Finding` type and zod schema, path map-back, helper
    redaction then caps, dedupe key, order with the severity ranks, the 5,000 cap, ids `f1…`. Core
    test `test/ward-finding.test.ts`: mixed raw Findings from the three Scanners come out mapped,
    redacted, deduplicated, ordered and numbered as the design says
    - _Requirements: 8.1, 8.3, 8.4, 8.5, 8.6, 8.7, 11.1, 15.1.3_
  - [x] 9.2 `src/ward/in-diff.ts`. Core test (in `test/ward-finding.test.ts`): a Finding on an added
    line is `inDiff: true`, one on an unchanged line outside the hunks is `false`
    - _Requirements: 16.3_
  - [x] 9.3 `src/ward/layout.ts`: page layout computed once (`inDiff` first on a Judgment), header
    caps, `renderPage`, `nextPage` for `ward` and `ward_report`, `untrustedNotice`. Core test
    `test/ward-layout.test.ts`: 300 Findings split into pages that are each at most 61,440 bytes and
    together hold every Finding once
    - _Requirements: 5.9, 16.4, 20.2_
  - [ ]* 9.4 Optional: extra coverage, can be done later. Path outside the snapshot dropped, path not
    in the plan dropped, a mask never split by a cap, OSV Findings from two Lockfiles kept apart, the
    5,000 cap warning, `lines: null` ordering and `inDiff`, files with hidden hunks, header caps with
    many warnings and config files, layout determinism, zero Findings gives one page
    - _Requirements: 8.3, 8.5, 8.7, 16.3, 16.4_

- [x] 10. Scanner sequence and stores
  - [x] 10.1 `src/ward/run.ts` `runScanners()`: gitleaks (snapshot, then in-place files, one
    deadline), Opengrep, OSV in order, each with `cwd` `<snap>/work` and the per-Scanner timeout
    (300 s, or `timeoutSeconds`); `notRequested`, detection, `nothingToScan`, `disabled`, the OSV
    mode in each run; timeout and failure per Scanner never stop the next; `signal` checked
    between Scanners; progress events; stderr through the helper. Core test `test/ward-ward.test.ts`
    (first case): with three fake Scanners through the injectable exec, all three run in order and
    give statuses, versions and Finding counts
    - _Requirements: 3.4, 4.2, 4.4, 4.6, 5.2, 6.9, 11.1, 13.2, 13.3, 21.4_
  - [x] 10.2 `review/brief-store.ts`: `schemaVersion: 1 | 2`, the optional `ward` section (v2 only),
    `rewriteBrief()`; `judge` writes v2. `review/verdict-store.ts`: `withJudgmentLock()` extracted
    from `updateVerdict` unchanged, `writeAtomic()` exported. `src/ward/brief-ward.ts`
    `storeWard()` (re-read inside the lock, already-warded case, abort checked before the write).
    Update existing brief and verdict tests the change breaks. Core test `test/ward-brief.test.ts`:
    a v1 Stored brief gets a `ward` section and reads back as v2 with its pages unchanged
    - _Requirements: 16.1, 16.2, 16.5_
  - [x] 10.3 `src/ward/report-store.ts`: save with `writeAtomic` and `assertOutsideRepo`, the 50 cap
    (only pattern-matching names), `findNewestWarding`, `readWarding`. Core test
    `test/ward-report-store.test.ts`: a saved report is found as the newest and read back by its
    `wardId`
    - _Requirements: 18.1, 18.2, 18.3, 18.4_
  - [ ]* 10.4 Optional: extra coverage, can be done later. Sequence: a Scanner timing out, failing,
    output too large, not requested, `HADES_OSV_MODE=off`, no JS/TS files for Opengrep, abort between
    Scanners. Brief: concurrent `storeWard` across two processes, expired brief, lock timeout,
    rewrite failure leaves the old file. Reports: cap removal touches only pattern names, invalid
    files skipped with a warning, other Repo, refusal inside the Repo
    - _Requirements: 4.4, 4.6, 13.2, 16.1, 16.5, 18.3, 18.4_

- [x] 11. `ward()` and `readWardReport()`
  - [x] 11.1 `src/ward/ward.ts`: input checks (Requirement 5.7 and 5.8), stored-page reads without
    git or Scanner, the scanning flow (plan, snapshot, changed check, in-place Secret files,
    `runScanners`, Finding pipeline, `inDiff`, layout, store), `wardNeedsScan()`, snapshot removed in
    `finally`. Export from `src/index.ts`. Core tests in `test/ward-ward.test.ts` with fake Scanners:
    one Warding on a Judgment per content source (a `commit` Target, `staged`, `uncommitted`) and one
    whole-repo scan; each stores its Findings (Stored brief section or report; a Warding on a
    Judgment saves no Warding report) and returns page 1
    - _Requirements: 2.3, 2.5, 5.4, 5.5, 5.6, 5.7, 5.8, 5.9, 6.1, 16.1, 16.6, 18.1, 24.2_
  - [x] 11.2 `src/ward/report.ts` `readWardReport()`: newest or by `wardId`, page n, `ageMs`,
    `headMatches` from one HEAD read, `found: false`. Export from `src/index.ts`. Core test
    `test/ward-report.test.ts`: after a whole-repo `ward`, `readWardReport` returns page 1 with
    `headMatches: true`
    - _Requirements: 19.1, 19.2, 19.3, 19.4_
  - [ ]* 11.3 Optional: extra coverage, can be done later. Later pages read without any git call
    (`gitCallCount()`) or Scanner call; `judgmentId` with `wardId`; `page` > 1 without either;
    `page` > `pageCount`; unknown, expired and other-Repo ids; `scanners` given on a stored read
    gives a warning; report save failure gives `wardId: null`; `pr` head not local; empty repo; no
    Scanner installed; `headMatches: false` after a new commit
    - _Requirements: 5.5, 5.7, 5.8, 6.2, 18.5, 19.2, 19.3_

- [x] 12. The `finding` Evidence ref
  - [x] 12.1 `review/omen-schema.ts` (input `{ kind: "finding", id }`, stored `{ kind: "finding", id,
    scanner, ruleId }`), `review/validate.ts` (the check in the `unknown-evidence` step: id in the
    `ward` section, same file unless the Finding is OSV), `review/submit.ts` (re-read the Stored brief
    inside the lock and validate against it), verdict schema accepts the stored ref. Core test
    `test/judgment-finding-ref.test.ts`: an Omen on the Finding's own file and Shown lines, citing
    its id, is accepted and the verdict stores the ref with scanner and rule id
    - _Requirements: 17.1, 17.2, 17.3, 17.4, 17.5, 17.6_
  - [ ]* 12.2 Optional: extra coverage, can be done later. No `ward` section; unknown id; other file
    for an Opengrep or gitleaks Finding; an OSV Finding cited from `package.json`; a finding ref on
    lines outside the diff still rejected `lines-not-in-diff`; `ward` stored between the brief lookup
    and the lock is seen; `judgment_report` shows the ref after the brief expired
    - _Requirements: 17.2, 17.3, 17.4, 17.5_

- [x] 13. Engine property tests
  - [x] 13.1 Property 1, required (`test/ward-properties.test.ts`): the Repo never changes after
    `ward` for each Target kind, whole repo, later pages and `readWardReport`, on generated repos with
    staged, unstaged, untracked, stat-dirty and ignored files, Secret files and Repo scanner config
    files, including split-index repos (a few and every tracked file stat-dirty), with the one
    sharedindex mtime allowance from `test/helpers/git-dir.ts`; fake Scanners record `cwd`,
    arguments and home variables: every `cwd` and home variable inside a `hades-ward-*` folder, no
    argument is the Repo root or inside it except gitleaks single-file targets that are Secret files
    of the plan; no `hades-ward-*` folder left. Runs from `parsePropertyRuns`. Add the file to the
    engine part of the root `test:props:full` script
    - _Requirements: 7.1, 7.2, 7.4, 7.5, 24.3.1_
  - [x] 13.2 Property 2, required (same file): Secret-file markers, planted known-format keys and
    planted exact Secrets are absent from every Scan snapshot file (test hook listing before
    removal), the Stored brief, the Warding report, the verdict, every page, every progress event
    and every warning, with fake Scanners that echo file content and put planted values in
    gitleaks's `Secret`, `Match` and `Line`; pure part: the helper keeps the line count and removes
    every planted value (100 runs)
    - _Requirements: 10.2, 10.3, 11.1, 12.1, 12.7, 14.6, 24.3.2_
  - [ ]* 13.3 Optional: extra coverage, can be done later. Properties 3 to 8 of the design: unique
    and stable Finding ids, repo-relative mapped paths in the plan, idempotent dedupe, pages join back
    and stay within 61,440 bytes, `inDiff` exactly on Shown-line overlap, id-like inputs never read
    or write outside `wardings/` and `judgments/`
    - _Requirements: 24.4_

- [x] 14. External tools: downloading missing Scanners
  - [x] 14.1 `src/external-tools/platform.ts` (`platformKey()`), `manifest.ts` (`ToolManifest`,
    `MANIFESTS` with the versions, assets, sizes, SHA-256, archive kinds, program paths, kept
    files and licence files recorded in `spike.md` (`licenceFiles: ["LICENSE"]` for gitleaks,
    `[]` for Opengrep and OSV-Scanner, Requirement 23.1.1; an asset whose SHA-256 `spike.md`
    labels "from GitHub's release digest, not verified locally" carries that label as a comment
    beside its hash; the pinned hash is still checked on every download, Requirement 26.4);
    `ALLOWED_DOWNLOAD_HOSTS` (`github.com`, `release-assets.githubusercontent.com`);
    `DOWNLOAD_WAIT_MS = 40_000` from spike check 13; release URL `https://github.com/<repo>/releases/download/<tag>/<file>` or
    `<mirror>/<tool>/<version>/<file>`), `folder.ts` (`externalToolsDir()`:
    `HADES_EXTERNAL_TOOLS_DIR` (absolute, else downloads off with `invalidSetting`) or
    `<Hades home>/external-tools`, read once, reset for tests, inside-Repo check), `settings.ts`
    (`HADES_AUTO_INSTALL`: `1` on, unset/blank/`0`/`off` off, anything else off with
    `invalidSetting`; `HADES_EXTERNAL_TOOLS_MIRROR`: an `https:` URL with no credentials, query or
    fragment, else downloads off with `invalidSetting`; both read once); `home/layout.ts` default.
    Core test, new file `test/external-tools-manifest.test.ts`: every manifest has a `win32-x64`
    asset with a 64-hex SHA-256, a size above 0 and a version meeting the minimum, and with no
    variables set the folder is `<temp Hades home>/external-tools` and downloads are off
    - _Requirements: 3.5, 26.2, 26.3, 26.9_
  - [x] 14.2 `src/external-tools/fetch-asset.ts` `downloadAsset()`: HTTPS GET only, with only the
    `user-agent: hades` and `accept: application/octet-stream` headers (no token, cookie or
    `HADES_*` value), `redirect: "manual"` with the
    host allowlist (mirror: its origin only, at most 5 hops), status 200, `content-length` check,
    streamed SHA-256 into the `.part` file, 60 s stall timer, 30-minute ceiling, size + 1 MiB cap,
    throttled `onBytes`, `.part` deleted on any failure. Required core tests in new file
    `test/external-tools-fetch.test.ts`, all with an injected `fetch` and a spy proving
    `globalThis.fetch` is never called: (a) one redirect to an allowed host gives a file with the
    pinned hash; (b) a SHA-256 mismatch gives `checksum` and leaves no `.part` file; (c) a
    redirect to a host not in the allowlist is refused without requesting it
    - _Requirements: 24.2, 26.4.1, 26.4.2, 26.4.3, 26.4.4, 26.4.5_
  - [x] 14.3 `src/external-tools/archive.ts` `unpack()`: raw, zip (stored and deflate, CRC-32,
    no zip64 or encryption) and tar.gz (files, folders, pax and GNU long names; any other type
    refuses the archive), the entry-name checks, only `program`, `keep` and licence entries
    written with `wx`, the size limits, `0o755` on POSIX. `test/helpers/archives.ts` builds zip
    and tar.gz bytes in memory. Core test, new file `test/external-tools-archive.test.ts`: a zip
    and a tar.gz holding the program, a kept file and an unlisted file unpack to exactly the
    program and the kept file with their bytes unchanged, and a zip with a `../` entry is refused
    with nothing written outside the staging folder
    - _Requirements: 24.2, 26.5_
  - [x] 14.4 `src/external-tools/lock.ts` (the `wx` lock with a 10 s heartbeat and 60 s stale
    rule), `install.ts` `installTool()` (lock, re-check, leftover cleanup, download, unpack into
    `.staging-*`, program hash, marker last, one rename with the `writeAtomic` retry rules,
    `notHadesFolder`, removal of older marked versions only) and `verify.ts`
    `checkInstalled()` (marker and program SHA-256, once per process, one reinstall). Core
    test, new file `test/external-tools-install.test.ts`: an install through a fake `fetch`
    gives `<tool>/<version>/` with the program and a valid marker and nothing else in `<tool>/`;
    after a byte of the program is changed, the next check in a fresh process state removes and
    reinstalls it
    - _Requirements: 26.5, 26.6, 26.7, 26.8, 26.12_
  - [x] 14.5 `src/external-tools/manager.ts` `ensureTool()` and `abortExternalToolDownloads()`:
    one job per folder, tool and version, joining a running job, waiting at most `waitMs`, the
    caller's signal only stopping the wait, a failed job kept 60 s, the `off`, `invalidSetting`,
    `noAsset` and `insideRepo` results, waiting on another process's lock as `downloading` with
    `byOtherProcess`, the job running under the manager's own `AbortController` (it continues in
    the background after the `ward` call ends or is cancelled), `abortExternalToolDownloads()`
    aborting every job and waiting until its `.part` and staging entries are deleted and its lock
    released (tests call it in `afterEach`), `downloadFailed` and `checksum` messages through the
    Shared redaction helper. Export from `src/index.ts`. Core test, new file
    `test/external-tools-manager.test.ts`: with a slow fake `fetch` and `waitMs` 50, the first
    call gives `downloading`, a second call during the download joins it, and a call after it
    ends gives `ready`; the fake `fetch` was called once; with `HADES_AUTO_INSTALL` unset (or
    `off`) the result is `unavailable` with reason `off` and `fetch` is not called
    - _Requirements: 24.2, 26.1, 26.4.4, 26.6, 26.9, 26.10, 26.11_
  - [x] 14.6 Wire downloads into Warding: `runners/detect.ts` `resolveScanner()` with the source
    order (path variable only, then `PATH`, then `ensureTool`), `pathTooOld`, the version check of
    a Managed copy, the `unavailable` messages before the install hint, the cache rules;
    `ScannerRun` gains `source`, `downloaded`, `pathTooOld` and `download`; `ScannerStatus` gains
    `downloading`; `ward/run.ts` starts detection for all requested Scanners in parallel and skips
    a `downloading` one; the Stored brief `ward` section and the Warding report gain `pending` and
    `layoutVersion`; `ward/brief-ward.ts` `appendWard()` and the adding flow in `ward/ward.ts`
    (rebuilt plan and snapshot, only pending Scanners, dedupe against stored Findings, ids after
    the highest stored id, layout recomputed); `wardNeedsScan()` true for pending sections;
    `WardPage` gains `pending`, `findingsAdded`, `layoutVersion` and `retry`
    (`{ tool: "ward", input, afterSeconds: 60 }`); `WardDeps` gains `fetch` and `downloadWaitMs`;
    the `download` progress event (at most once a second per Scanner). Only requested Scanners
    that would run are resolved to a Managed copy (never OSV-Scanner with `HADES_OSV_MODE=off`);
    download time never counts toward a Scanner's run timeout; download errors, paths and URLs in
    results pass through the Shared redaction helper and never fail the Warding. Update existing
    Warding tests to leave `HADES_AUTO_INSTALL` unset (downloads are off by default) where they
    rely on `notInstalled`. Core test, new
    file `test/ward-pending.test.ts`: a Warding on a Judgment
    with fake gitleaks and Opengrep and OSV-Scanner still downloading stores `pending: ["osv"]`;
    after the fake download finishes, the next `ward` with that `judgmentId` adds the OSV
    Findings with new ids, every earlier Finding keeps its id, and `pending` is empty
    - _Requirements: 3.3, 3.4, 3.6, 3.7, 26.1, 26.3, 26.10, 26.11_
  - [x] 14.7 Property 9, required, new file `test/external-tools-properties.test.ts`: generated
    zip and tar.gz archives with hostile entries mixed with valid ones, installed through a fake
    `fetch`, are refused or install only the listed files; nothing outside
    `<external-tools>/<tool>/` is created or changed, no `.staging-*` or `.part` is left, and a
    refused archive leaves no version folder (100 runs). Add the file to the engine part of the
    root `test:props:full` script
    - _Requirements: 24.3.3, 26.5, 26.12_
  - [ ]* 14.8 Optional: extra coverage, can be done later. Fetch: stall and 30-minute ceiling with
    fake timers, more than size + 1 MiB, `content-length` mismatch, non-200, six redirects, an
    `http:` redirect, mirror URL and its same-origin rule. Archive: each refused entry kind alone,
    deflate CRC mismatch, zip64, encrypted entry, entries over the limits. Install: stale lock
    taken over, two processes installing at once (one fixed scenario with a child process),
    leftovers removed, an unmarked version folder left alone, older marked versions removed.
    Manager: invalid `HADES_AUTO_INSTALL` (anything but `1`, `0`, `off` or blank) and `HADES_EXTERNAL_TOOLS_DIR`, a folder inside the Repo,
    no asset for the platform, failure kept 60 s then retried, abort removes partial files. Detect:
    path variable set never downloads, a too-old `PATH` copy uses the Managed copy, a Managed copy
    reporting another version. Pending: a Scanner still downloading on the second call, two
    processes adding the same pending Scanner, `page > 1` with `pending`. Property 10 of the design
    - _Requirements: 3.3, 26.2, 26.4, 26.5, 26.6, 26.7, 26.8, 26.9, 26.10_
  - [ ]* 14.9 Optional: engine checkpoint, blocks nothing. The user runs
    `npm run build; npm test -w packages/engine` in PowerShell with Kiro closed
    - _Requirements: 24.2, 24.5_

- [x] 15. MCP tools
  - [x] 15.1 `mcp-server:src/repo-slots.ts` `RepoSlots(busyMessage)` (the `JudgmentSlots` code with
    the message as a parameter); `judgment-slot.ts` re-exports `JudgmentSlots`; `WardingSlots`
    ("A Warding is already running for <repo>."), keyed by `canonicalRoot`.
    Rerun the existing `test/judgment-slot.test.ts` unchanged. Core test, new file
    `test/ward.test.ts` (first case): a second `WardingSlots.acquire` for the same Repo throws
    `BusyError` with the Warding message
    - _Requirements: 21.1, 21.2_
  - [x] 15.2 `mcp-server:src/tools/ward.ts`: strict input schema, loose output schema, annotations,
    the description (including the osv.dev note with private package names and
    `HADES_OSV_MODE=off`, and the opt-in download sentence with `HADES_AUTO_INSTALL=1`), `wardNeedsScan`
    (true for pending sections too) then the slot only for a scanning call, signal linked to
    the slot, `shapeWardPage` in `budget.ts`, the Readable summary with `quote()` under the shared
    untrusted label (`downloading` status line, "downloaded by Hades", the call-again next step),
    `cancelledMessage: "Warding was cancelled"`, one stderr line on cancel. Core
    test in `test/ward.test.ts`: through the in-memory client with fake Scanners, a whole-repo `ward`
    returns page 1 with Scanner statuses and Findings, `structuredContent` matching the output
    schema and at most 60 KB
    - _Requirements: 2.4, 5.1, 5.2, 5.3, 5.9, 5.10, 5.11, 5.12, 13.1, 20.1, 20.2, 20.3, 20.4, 21.3, 24.2, 26.9, 26.10_
  - [x] 15.3 `mcp-server:src/tools/ward-report.ts` (strict input `{ repo, wardId?, page? }`,
    annotations `readOnlyHint: true`, `openWorldHint: false`, no slot). Core test, new file
    `test/ward-report.test.ts`: after a whole-repo `ward`, `ward_report` returns the same page 1
    plus `path`, `ageMs` and `headMatches`
    - _Requirements: 19.1, 19.2, 19.3, 19.4, 20.1, 24.2_
  - [x] 15.4 `progress.ts` `createWardProgressSink`; `instructions.ts` Warding sentence (total under
    1,500 characters); `guides.ts` adds `warding`; `tools/submit-omens.ts` loose item shape and
    description list the `finding` ref; `server.ts` registers both tools; `index.ts` shutdown aborts
    `WardingSlots` too and calls `abortExternalToolDownloads()`, so a running download stops and
    its partial files are removed when the Server exits; the progress sink renders
    `download` events (Scanner, version, bytes so far and total) with no URL or path. Update the
    existing tests that list tools, guide names or the instructions length. Core test in
    `test/ward.test.ts`: the tool list contains `ward` and `ward_report`, and `hades_guide` knows
    `warding`
    - _Requirements: 17.6, 21.3, 21.4, 22.1, 22.2, 26.4.4, 26.10_
  - [x] 15.5 Property 2 through the Server, required: `mcp-server:test/ward-properties.test.ts`, the
    Secret-file marker, planted keys and planted exact Secrets absent from every `ward`,
    `ward_report` and `submit_omens` result, progress notification and captured stderr line. Add the
    file to the Server part of the root `test:props:full` script
    - _Requirements: 11.1, 12.7, 24.3.2_
  - [ ]* 15.6 Optional: extra coverage, can be done later. Input validation (unknown field,
    duplicate `scanners`, `timeoutSeconds` out of range); cancellation of a scanning call (nothing
    stored, slot released, next call works); after any Warding tool error the next call to any
    Tool works; stored-page reads do not take the slot; slots for different Repos at once;
    progress messages carry no path or snippet; No LLM (all `HADES_LLM_*` removed);
    `shapeWardPage` fallback note; stdin close aborts a running Warding and a running download
    (no `.part` file left); a `downloading` result through the client carries `retry`
    - _Requirements: 2.5, 5.1, 20.4, 21.1, 21.2, 21.3, 21.4, 26.4.4_

- [x] 16. Guides
  - [x] 16.1 `skills/warding/SKILL.md`, in plain English, covering every point of Requirement 22.4,
    including the osv.dev note with private or internal package names and `HADES_OSV_MODE=off`
    right there, the known secret gap, and the opt-in downloads (user's install first,
    otherwise a pinned copy in `~/.hades/external-tools/` downloaded from github.com or the mirror
    only when `HADES_AUTO_INSTALL=1` is set, calling `ward` again when a Scanner shows
    `downloading`). Underworld names only as names. Core test: the guide test from 15.4 now
    returns `available: true` for `warding`
    - _Requirements: 11.3, 13.1, 22.4, 22.5, 26.9_
  - [x] 16.2 `skills/judgment/SKILL.md`: a "Scanner findings" section (call `ward` after `judge`,
    cite `{ kind: "finding", id }`, the same-file rule and the OSV exception, anchor on Shown lines,
    a Finding is evidence to check, `inDiff: false` Findings go in the walkthrough `summary`). No new
    test
    - _Requirements: 22.3, 22.5_

- [x] 17. Check script
  - [x] 17.1 `scripts/ward-check.ts` and the root `npm run ward-check` script
    (`-- [--range <from>..<to>]`, default `HEAD~5..HEAD`, `HADES_LLM_*` removed), as the design's
    "Real-repo check" section says: dayjs snapshot (HEAD, status on an index copy, `.git/index`
    hash and mtime, `.git` listing, `git worktree list`) with the shared sharedindex allowance, the
    range Judgment plus `ward` plus scripted `submit_omens` (one Omen citing an `inDiff` Finding
    when there is one, one with an unknown Finding id) plus `judgment_report`, the download pass (a
    second Server with an empty `hades-ward-check-tools-*` folder as `HADES_EXTERNAL_TOOLS_DIR`,
    `HADES_*_PATH` removed, no Scanner on `PATH`, `ward` every 60 s while any Scanner is
    `downloading`, at most 30 calls, each download's size, duration, calls and outcome recorded,
    folder deleted), the whole-repo `ward` plus `ward_report` (repeating while `downloading`;
    status, version, Scanner source, duration, Finding counts and OSV mode recorded), the
    throwaway clone (`git clone --no-hardlinks`) with the two planted fake npm tokens built at run
    time (`judge` `uncommitted` plus `ward`, then a commit of the source file in the clone and a
    whole-repo `ward`), the search for both values in every output and stored file, clone and
    Repo-folder removal in `finally`, "incomplete: gitleaks not installed" when gitleaks cannot
    run, and a printed summary for `real-repo-check.md`. Build only; the script is run in task 20
    - _Requirements: 25.1, 25.2, 25.3, 25.4, 25.5, 25.6_

- [x] 18. Docs
  - [x] 18.1 Root `README.md`: Tools table (`ward`, `ward_report`), how to run a Warding in both
    modes, the opt-in Scanner downloads (`HADES_AUTO_INSTALL=1`; what is downloaded from where, the
    `~/.hades/external-tools/` folder, disk use, `HADES_EXTERNAL_TOOLS_DIR`, `HADES_EXTERNAL_TOOLS_MIRROR`, Node's proxy note), installing the
    Scanners by hand, the scanner path variables, `HADES_OSV_MODE` with the osv.dev
    note (package names and versions, never code; on a private repo this includes private or
    internal package names; `HADES_OSV_MODE=off` right there), the known secret gap (unknown
    formats can still slip through), and the Built / In this build, not built yet / Later status
    - _Requirements: 11.3, 13.1, 23.2.1, 23.3, 26.9_
  - [x] 18.2 `AGENTS.md` (Warding built; the Warding flow with triage by the Host AI; the tools line
    with `ward(repo, judgmentId?, scanners?, page?, wardId?, timeoutSeconds?)` and
    `ward_report(repo, wardId?, page?)`), `.kiro/steering/product.md` and `tech.md` (Warding status,
    the helper described as built), the "installed by the user" wording in `AGENTS.md` (Warding
    section and Licensing rules) and the runner rules in `tech.md` changed to "installed by the user,
    or downloaded by Hades unchanged from the official release at a pinned version and SHA-256 into
    `~/.hades/external-tools/`; never bundled, vendored or copied into this repo",
    `THIRD_PARTY_LICENSES` (Opengrep, gitleaks, OSV-Scanner entries with the download wording, and
    the Rule pack note; the header's "You install them yourself" sentence changed to the same
    installed-or-downloaded wording; a closing "Licence texts" section with the full Opengrep
    LGPL-2.1 and OSV-Scanner Apache-2.0 texts copied unchanged from
    `https://raw.githubusercontent.com/opengrep/opengrep/v2.1.0/LICENSE` and
    `https://raw.githubusercontent.com/google/osv-scanner/v2.7.1/LICENSE`, each under a line naming
    its tag and URL; gitleaks's text is not copied there because its own `LICENSE` is kept beside
    each Managed copy)
    - _Requirements: 23.1, 23.1.1, 23.2.2, 23.2.3, 23.2.4, 23.3_
  - [x] 18.3 The known secret gap after the switch: replace "Known gap (secrets in test output)" in
    `.kiro/specs/mcp-server/design.md`, and the "helper is not built yet" wording in the judgment
    spec, the README and `skills/judgment/SKILL.md`, with the remaining gap (unknown formats can
    still slip through). No doc claims output is secret-free
    - _Requirements: 11.3, 15.3_

- [x] 19. Checkpoint before the real-repo check (required). The user runs these in PowerShell
  with Kiro closed: `npm run build; npm test -w packages/engine; npm test -w packages/mcp-server;
  npm run test:props:full`. All pass before task 20

- [ ] 20. Real-repo check on dayjs
  - [x] 20.1 The user copies the real `~/.hades` to a backup outside the repo, then runs
    `npm run ward-check` (Scanners the user installed, otherwise downloaded by Hades; gitleaks is
    needed for the planted-secret part)
    - _Requirements: 25.1_
  - [x] 20.2 Record the printed results in `.kiro/specs/warding/real-repo-check.md`: dayjs HEAD,
    Scanner versions, statuses and sources, each download's size, duration, calls and outcome, OSV
    mode, per Warding the files scanned and skipped by reason,
    Findings by Scanner and severity, pages, durations, accepted and rejected Omens, the
    planted-secret results, the before-and-after comparisons, and that the clone was deleted
    - _Requirements: 25.3, 25.7_
  - [ ] 20.3 One Kiro Host call, made by the user, with this prompt: "Use Hades to review my last 3
    commits in E:\demo\dayjs: run judge, then ward with the judgmentId, read every page, and submit
    Omens that cite any real finding." Record in `real-repo-check.md` whether Kiro called `ward`,
    whether it cited a finding with `{ kind: "finding", id }`, and whether that Omen was accepted
    - _Requirements: 17.2, 22.1, 22.3, 25.8_
  - [ ]* 20.4 Optional final checkpoint, blocks nothing: only if task 20 led to code changes, the
    user reruns the task 19 commands
    - _Requirements: 24.2, 24.3_

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.3", "1.4"] },
    { "id": 1, "tasks": ["1.5"] },
    { "id": 2, "tasks": ["2.1", "5.1"] },
    { "id": 3, "tasks": ["2.2", "3.1", "3.2", "3.3", "4.1", "5.2", "7.1", "7.2"] },
    { "id": 4, "tasks": ["3.4", "4.2", "4.3", "4.4", "7.3", "8.1"] },
    { "id": 5, "tasks": ["4.5", "6.1", "6.2", "6.3", "8.2"] },
    { "id": 6, "tasks": ["6.4", "8.3", "8.4"] },
    { "id": 7, "tasks": ["8.5", "9.1", "9.2"] },
    { "id": 8, "tasks": ["9.3"] },
    { "id": 9, "tasks": ["9.4", "10.1", "10.2", "10.3"] },
    { "id": 10, "tasks": ["10.4", "11.1"] },
    { "id": 11, "tasks": ["11.2"] },
    { "id": 12, "tasks": ["11.3", "12.1"] },
    { "id": 13, "tasks": ["12.2", "13.1", "13.2"] },
    { "id": 14, "tasks": ["13.3", "14.1"] },
    { "id": 15, "tasks": ["14.2"] },
    { "id": 16, "tasks": ["14.3"] },
    { "id": 17, "tasks": ["14.4"] },
    { "id": 18, "tasks": ["14.5"] },
    { "id": 19, "tasks": ["14.6"] },
    { "id": 20, "tasks": ["14.7"] },
    { "id": 21, "tasks": ["14.8"] },
    { "id": 22, "tasks": ["14.9"] },
    { "id": 23, "tasks": ["15.1"] },
    { "id": 24, "tasks": ["15.2", "15.3"] },
    { "id": 25, "tasks": ["15.4"] },
    { "id": 26, "tasks": ["15.5"] },
    { "id": 27, "tasks": ["15.6", "16.1", "16.2", "17.1"] },
    { "id": 28, "tasks": ["18.1", "18.2", "18.3"] },
    { "id": 29, "tasks": ["19"] },
    { "id": 30, "tasks": ["20.1"] },
    { "id": 31, "tasks": ["20.2", "20.3"] },
    { "id": 32, "tasks": ["20.4"] }
  ]
}
```

The waves list leaf subtasks; a checkpoint has a wave of its own. In the flowchart below an arrow
means "must finish before". Checkpoint 19 is the only required checkpoint; the optional
checkpoints 14.9 and 20.4 block nothing.

```mermaid
flowchart TD
  T1[1 Spike] --> T2[2 Shared redaction helper]
  T2 --> T3[3 Redaction switch]
  T2 --> T4[4 Runner foundation]
  T1 --> T5[5 Rule pack]
  T2 --> T7[7 Warding foundation]
  T4 --> T6[6 Runners and parsers]
  T5 --> T6
  T4 --> T8[8 Plan, snapshot, Secret files]
  T7 --> T8
  T6 --> T9[9 Findings and pages]
  T8 --> T9
  T9 --> T10[10 Sequence and stores]
  T3 --> T10
  T10 --> T11[11 ward and readWardReport]
  T11 --> T12[12 finding Evidence ref]
  T12 --> T13[13 Engine property tests]
  T13 --> T14[14 External tools: downloads]
  T1 --> T14
  T14 --> T15[15 MCP tools]
  T15 --> T16[16 Guides]
  T15 --> T17[17 Check script]
  T16 --> T18[18 Docs]
  T17 --> T18
  T18 --> C19[19 Checkpoint before the real-repo check]
  C19 --> T20[20 Real-repo check on dayjs]
```

| Task | Blocked by | Notes |
| --- | --- | --- |
| 1 Spike | none | 1.1 and 1.2 done (first pass, no Scanner installed: checks 1 to 8 skipped, check 9 passed, no recorded Scanner output, Opengrep minimum still open). 1.3 to 1.5 add the download pass, rerun checks 1 to 8 with the downloaded copies, and the Host check; a Scanner whose Windows x64 copy cannot run stops its automatic download. Stops work on a Scanner if check 2, the redaction part of check 4, or check 7 fails |
| 2 Shared redaction helper | 1 | |
| 3 Redaction switch | 2 | Required; 3.1, 3.2 and 3.3 are independent of each other |
| 4 Runner foundation | 2 | 4.4 uses `killTree` from 4.1; 4.2 takes the Opengrep minimum from 1.5 |
| 5 Rule pack | 1 | 5.2 needs 5.1; the spike records the Opengrep version |
| 6 Runners and parsers | 4, 5 | Uses the recorded fixtures from 1.5 (the first pass recorded none); 6.2 uses `rulePackDir` from 5.1 |
| 7 Warding foundation | 2 | 7.1's source scan guards tasks 8 to 11 |
| 8 Plan, snapshot, Secret files | 4, 7 | 8.2 needs 8.1; 8.4 uses the helper from 2 |
| 9 Findings and pages | 6, 8 | 9.3 needs 9.1 and 9.2 |
| 10 Sequence and stores | 3, 9 | 10.2 builds on the brief and verdict code that 3.1 changed |
| 11 `ward` and `readWardReport` | 10 | 11.2 needs 10.3 |
| 12 `finding` Evidence ref | 11 | Uses `withJudgmentLock` from 10.2 |
| 13 Engine property tests | 12 | Required: 13.1 and 13.2 |
| 14 External tools: downloads | 13, 1 | Manifest values from 1.5; 14.2 to 14.5 in order; 14.6 needs 14.5 and changes code from 4.2, 10.1, 10.2 and 11.1; 14.7 required; 14.9 is the optional engine checkpoint |
| 15 MCP tools | 14 | 15.2 to 15.4 need 15.1; 15.5 needs 15.2 to 15.4 |
| 16 Guides | 15 | 16.1's check uses the guide test from 15.4 |
| 17 Check script | 15 | Run only in task 20 |
| 18 Docs | 16, 17 | 18.1 to 18.3 are independent |
| 19 Checkpoint before the real-repo check | 18 | Required; the user runs the full suites |
| 20 Real-repo check | 19 | 20.1 and 20.3 are done by the user (20.1 after backing up `~/.hades`); 20.2 and 20.3 record the results; 20.4 is the optional final checkpoint, only if task 20 changed code |

## Notes

- Subtasks marked `*` are optional extra coverage (or optional checkpoints) and can be done
  later; they block nothing.
- Always required: property 1 (13.1), property 2 (13.2, 15.5), property 9 (14.7), the redaction
  switch (task 3), and the real-repo check (task 20, including the Host call in 20.3).
- Full suites run only at checkpoints, and the user runs them in PowerShell with Kiro closed.
- Runner tests use recorded Scanner output and injected runners, so they pass with no Scanner
  installed; `rules-opengrep.test.ts` and the spike skip when their Scanner is missing.
- No test makes a real network request: download tests inject `fetch` and fail if
  `globalThis.fetch` is called; Warding tests that do not test downloads leave
  `HADES_AUTO_INSTALL` unset (downloads are off by default). Only the spike (1.3) and the
  real-repo check (20) download for real; the check script sets `HADES_AUTO_INSTALL=1` for its
  download pass.
- The Host calls (1.4 and 20.3) are required, made by the user, and kept to the one listed prompt
  each to save credits.
- Commits are authored by the repo owner only; no AI co-author or "generated by" lines.
