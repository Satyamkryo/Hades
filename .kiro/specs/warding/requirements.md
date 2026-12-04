# Requirements Document

## Introduction

This document specifies Warding, the Hades quality and security scan, in `packages/engine`
(`engine:src/runners/`, `engine:src/ward/`, `engine:src/secrets/`, `engine:rules/`) and
`packages/mcp-server` (two new tools).

Design principle, as in Judgment: **the host AI is the brain.** Hades detects the scanners the
user installed (or downloads a missing one, Requirement 26), runs them on a temporary copy of the files, and turns their output into one
Finding shape. The Host AI triages the findings: it decides which are real and which are false
positives, merges duplicates, explains them and suggests fixes. The "LLM triage" step that
AGENTS.md describes for Warding is the Host AI's job. Warding makes no LLM call and works fully
with no `HADES_LLM_*` variable set.

Warding has two modes:

1. **Warding on a Judgment.** `ward(repo, judgmentId)` scans the changed files of an existing
   Judgment at its New side, adds the findings (each with an id) to that Judgment's Stored
   brief, and returns them. The Host AI can then cite a finding in an Omen with a new Evidence
   ref `{ kind: "finding", id }`. The Omen still anchors on Shown lines, as every Omen does.
2. **Whole-repo scan.** `ward(repo)` scans the tracked files at HEAD, saves a Warding report
   in the Repo folder, and returns the findings. `ward_report(repo)` reads the latest one. No
   Omens are written in this mode; the Host AI summarises the findings for the user.

Scanners (detected on the machine, or downloaded by Hades from the tool's official release
page into the External tools folder when missing; never bundled in the Hades package or repo):

| Check | Scanner | License |
| --- | --- | --- |
| Static analysis (SAST) | Opengrep, with Hades's own rule pack | LGPL-2.1 |
| Leaked secrets | gitleaks | MIT |
| Vulnerable dependencies | OSV-Scanner | Apache-2.0 |

Warding never changes the Repo. Scanners never run in the Repo: they scan a temporary
snapshot of the files in the OS temp directory, with their working folder, caches and output
in a Hades temp folder. Suggested fixes are shown, never applied. Nothing is posted to a git
host.

This spec also builds the shared secret-redaction helper that `.kiro/steering/tech.md`
describes, and switches Judgment and Summoning to it.

### Spec format

Every feature in this document is required and built in full. In `tasks.md`, each task gets
one required core test; other edge-case tests go in optional `*` subtasks; there is one
required checkpoint, right before the real-repo check. Three things are always required: the
Repo never changes (Requirement 7), no secret leaks (Requirements 11 to 14), and the real-repo
check (Requirement 25).

### Reused pieces

| Piece | Location | Used for |
| --- | --- | --- |
| `runGit`, `gitBinary` (`HADES_GIT_PATH`) | `engine:src/git/exec.ts`, `src/git/binary.ts` | every git call; the path-validation rule for scanner paths |
| `reviewGit`, `withIndexCopy`, `indexPathOf`, `EMPTY_TREE` | `engine:src/review/git-read.ts` | read-only git calls, the index copy for `uncommitted` and `staged` |
| `validateRepo`, `canonicalRoot` | `engine:src/repo/validate.ts` | the `repo` input, slot keys |
| `existingCommits` | `engine:src/git/verify-shas.ts` | HEAD and New-side SHAs in reports |
| `makeSecretFileMatcher` | `engine:src/classify/files.ts` | Secret files |
| `normalizeTargetFile` | `engine:src/ask/options.ts` | repo-relative path checks |
| Stored brief store, `judgmentId` pattern, `ResolvedTarget`, Shown lines | `engine:src/review/brief-store.ts`, `ids.ts`, `types.ts`, `layout.ts` | Warding on a Judgment |
| Omen validation, Evidence refs, verdict store | `engine:src/review/omen-schema.ts`, `validate.ts`, `submit.ts`, `verdict-store.ts` | the `finding` Evidence ref |
| `redact`, `redactSecrets`, `makeRedactor`, `redactLines` | `engine:src/report/redact.ts`, `src/review/redact-brief.ts`, `src/review/redact-lines.ts` | replaced by the shared helper (Requirement 14) |
| `runCommand`, kill-tree logic, `testCommandEnv` | `engine:src/summon/process.ts` | the pattern for running scanners; Summoning test output (Requirement 15) |
| `registerTemp`, `leakedTemps` | `engine:src/summon/temp-registry.ts` | `hades-ward-*` temp folders |
| `repoFolder`, `defaultHadesHome`, `findNewestReport` pattern | `engine:src/home/layout.ts`, `src/report/store.ts` | Warding reports |
| `defineTool`, `mapError`, `BusyError`, `ServerDeps` | `mcp-server:src/tool-kit.ts` | the two new tools |
| `JudgmentSlots` pattern | `mcp-server:src/judgment-slot.ts` | the Warding slot |
| `RESULT_MAX_BYTES`, `EXCERPT_MAX_CHARS`, `capHead`, `capTail`, `jsonBytes` | `mcp-server:src/budget.ts` | the Output budget |
| `UNTRUSTED_LABEL`, `quote()` | `mcp-server:src/summary/untrusted.ts` | labels in Readable summaries |
| `redactDeep`, `cleanEnv` | `mcp-server:src/redact.ts`, `src/env.ts` | secrets in tool results |
| `INSTRUCTIONS`, `GUIDES`, `readGuide` | `mcp-server:src/instructions.ts`, `src/guides.ts` | Server instructions, the `judgment` and `warding` guides |
| `parsePropertyRuns` (`HADES_PROPERTY_RUNS`) | `engine:test/helpers/property-runs.ts` | property run counts |
| `listGit`, `splitAllowed`, `watchGit`, `observeGitDir` | `engine:test/helpers/git-dir.ts` | the Repo-never-changes property |

### Engine changes outside the new folders

Kept as small as possible, each with its own unit tests:

1. The kill-tree logic of `summon/process.ts` moves to one shared module used by `runCommand`
   and the scanner runner, with no change in behaviour.
2. The Stored brief schema gains an optional `ward` section (Requirement 16), with a schema
   version bump that still reads Stored briefs written before this spec.
3. The Omen schema and validation gain the `finding` Evidence ref (Requirement 17).
4. Judgment, Summoning and the Server's result redaction switch to the shared helper
   (Requirement 15).

## Glossary

- **Repo**, **Repo root**, **Repo folder**, **Hades home**, **Host**, **Host AI**, **Tool**,
  **Readable summary**, **Output budget**, **Secret**, **Secret file**, **Test file**,
  **Lockfile**, **Judgment**, **Target**, **Base side**, **New side**, **Stored brief**,
  **judgmentId**, **Omen**, **Evidence ref**, **Verdict**, **Shown line**, **Judgment slot**:
  as in the mcp-server, git-hosts and judgment specs.
- **Warding**: one scan, in either mode.
- **Scanner**: one of Opengrep, gitleaks, OSV-Scanner, run as a separate program, either one
  the user installed or a Managed copy.
- **External tools folder**: where Hades keeps every external tool it downloads: `HADES_EXTERNAL_TOOLS_DIR` when set,
  otherwise `<Hades home>/external-tools/` (on Windows `%USERPROFILE%\.hades\external-tools\`). It holds every external tool Hades downloads, today the Scanners, later others, each in `<tool>/<version>/`.
- **Managed copy**: a Scanner that Hades downloaded into the External tools folder, at a version and
  SHA-256 pinned in the engine code (Requirement 26).
- **Download wait**: how long one `ward` call waits for a Scanner download before reporting
  it as `downloading` and leaving it running in the background (Requirement 26.10).
- **Scanner source**: where a Scanner run came from: `env` (its path variable), `path` (found
  on `PATH`) or `managed` (a Managed copy).
- **Scanner status**: what happened to one Scanner in one Warding: `ran`, `notInstalled`,
  `tooOld`, `downloading`, `notRequested`, `disabled`, `nothingToScan`, `failed`,
  `timedOut`, `outputTooLarge`.
- **Scan snapshot**: the `hades-ward-*` folder in the OS temp directory that holds the files
  a Warding scans, plus the Scanners' working folder, home, cache and output folders.
- **Finding**: one problem a Scanner reported, in the shape of Requirement 8.
- **Finding id**: the id of one Finding within one Warding.
- **Rule pack**: Hades's own Opengrep rules in `engine:rules/opengrep/`.
- **Warding report**: the saved result of one whole-repo scan.
- **wardId**: the id of one Warding report.
- **Shared redaction helper**: the one function every external-tool output and test output
  passes through before it reaches an LLM, a report, the cache or a tool result
  (Requirement 14).
- **OSV mode**: `online`, `offline` or `off` (Requirement 13).
- **Warding slot**: the rule that limits how many scanning `ward` calls run at once
  (Requirement 21).

## Requirements

### Requirement 1: Windows spike for the Scanners

**User Story:** As a Hades developer, I want each Scanner checked on this Windows machine
first, so Warding is built on observed behaviour, not assumptions.

#### Acceptance criteria

1. THE first implementation task SHALL check, on the development machine (Windows, Node 24),
   with the Scanners installed by the user or downloaded as in 1.5, on a fixture repo and
   snapshot in the OS temp directory only:
   1. each Scanner runs through `execFile` with an argument array and no shell, both from
      `PATH` and from an absolute path, and prints a version that Hades can parse;
   2. each Scanner, run on a snapshot with its working folder, home, cache and output folders
      pointed into a `hades-ward-*` folder, creates or changes no file outside that folder
      (checked on the fixture repo, its `.git`, and the user's home folders that the Scanner's
      documentation names, before and after) and calls no git command on the fixture repo;
   3. the JSON output of each Scanner on a fixture with known problems parses into the Finding
      fields of Requirement 8, and the exit codes for "no findings", "findings" and "error"
      are recorded;
   4. gitleaks with `--redact` on a fixture holding a planted fake secret reports it, and the
      planted value appears in none of its stdout, stderr or report file;
   5. OSV-Scanner in `offline` mode with no local database fails in a way Hades can detect,
      and with a local database makes no network request (checked with the network
      disconnected or blocked for the process);
   6. Opengrep runs the Rule pack from local files only, with no registry or network config;
   7. a timeout kills each Scanner's whole process tree.
2. THE spike SHALL record in `.kiro/specs/warding/spike.md` the Node, git and Scanner versions,
   the exact arguments and environment used, each check and its result.
3. IF check 1.1.2, 1.1.4 or 1.1.7 fails for a Scanner, THEN work on that Scanner SHALL stop
   after recording it, and SHALL NOT continue until the user decides how to proceed. Other
   Scanners MAY continue.
4. IF check 1.1.5 cannot be run (no way to block the network for one process on this
   machine), THEN THE spike SHALL record that, and work SHALL continue. This is not a stop
   condition.
5. A second spike pass (added with Requirement 26) SHALL, for each Scanner:
   1. pick the latest release that meets the minimum of Requirement 3.5, and record for each
      platform of Requirement 26.3 the official release asset name and URL, its size, and the
      archive layout (where the program sits, which files must stay next to it, such as
      Opengrep's DLLs). A SHA-256 SHALL be computed locally only for the assets the spike
      actually downloads and uses on this machine, and compared with the release's checksum
      file where there is one. Assets the spike does not download SHALL NOT be downloaded for
      hashing: their SHA-256 is either taken from the release's checksum file, or recorded
      from GitHub's release digest and labelled "from GitHub's release digest, not verified
      locally", or left out;
   2. record every host the download passes through on redirects;
   3. download the Windows x64 asset into a temporary External tools folder in the OS temp directory,
      unpack it, and run its version command through `execFile` from there; the result
      (including any block by Windows SmartScreen or Defender) SHALL be recorded;
   4. use these copies as the Scanners for the checks of 1.1, so they run without the user
      installing anything, then delete the temporary External tools folder.
   A platform with no official asset SHALL be recorded as not supported for that Scanner. IF
   the Windows x64 copy of a Scanner cannot run from the External tools folder, THEN that Scanner's
   automatic download SHALL stop after recording it, until the user decides.
6. ONE Kiro Host call SHALL check whether Kiro cuts off a long tool call: an existing Tool that
   takes over 90 s (for example `resurrect` on a fixture repo in the OS temp directory whose
   test command waits 90 s, with a 120 s test timeout). The spike SHALL record whether the call
   finished and, if it was cut off, after how long. The Download wait (Requirement 26.10) is
   40 s, or the measured limit minus 20 s WHEN that is lower. Not a stop condition.

### Requirement 2: Engine modules

**User Story:** As a Hades developer, I want Warding's logic in the engine, so it can be tested
alone and reused later by the desktop app and Cerberus.

#### Acceptance criteria

1. THE engine SHALL hold one runner file per Scanner in `engine:src/runners/` (`opengrep.ts`,
   `gitleaks.ts`, `osv.ts`), plus shared files for detection and for running a Scanner. Each
   runner checks the Scanner is installed, runs it, and parses its output with zod into typed
   Findings.
2. THE engine SHALL hold the rest of Warding in `engine:src/ward/`, one responsibility per file
   (scan snapshot, scan plan per Target, Finding merge and ids, paging, Warding reports,
   Stored brief findings).
3. THE engine SHALL export from `src/index.ts` one function that runs a Warding (either mode)
   or reads a later page, and one that reads the latest (or a given) Warding report, with
   their option, deps and result types. Each takes an optional `signal` and an optional
   `hadesHome` (tests only). Runner deps SHALL be injectable, so tests run with recorded
   Scanner output and no Scanner installed.
4. THE MCP tools SHALL only validate input, call these functions and shape results.
5. THE engine modules SHALL have no MCP, VS Code or git host SDK dependency, and Warding
   SHALL make no LLM call and no git host request.

### Requirement 3: Detecting the Scanners

**User Story:** As a user, I want Hades to find the scanners I installed, get the ones I have
not, and tell me plainly when it cannot.

#### Acceptance criteria

1. EACH Scanner SHALL be found from an optional environment variable, otherwise on `PATH`,
   otherwise as a Managed copy (Requirement 26):

   | Scanner | Variable | Program name on `PATH` |
   | --- | --- | --- |
   | Opengrep | `HADES_OPENGREP_PATH` | `opengrep` |
   | gitleaks | `HADES_GITLEAKS_PATH` | `gitleaks` |
   | OSV-Scanner | `HADES_OSV_SCANNER_PATH` | `osv-scanner` |

2. A set variable SHALL be validated like `HADES_GIT_PATH`: read once per process, in one
   place; it SHALL be an absolute path to an existing file, and on Windows a file ending in
   `.exe` (a `.cmd` or `.bat` file cannot run without a shell). An invalid value SHALL give
   that Scanner the status `failed` with a message naming the variable and the rule, never
   the whole Warding failing. A blank value counts as unset.
3. Detection SHALL run the Scanner's version command (one call per Scanner, 10 s timeout)
   and record the version. A version below the minimum of Requirement 3.5 counts as too old.
   Detection SHALL pick the first usable source in this order:
   1. WHEN the path variable is set, that program only: Hades SHALL NOT fall back to `PATH`
      or download, because the user chose it. Too old gives `tooOld`;
   2. otherwise the program on `PATH`, WHEN it is found and not too old;
   3. otherwise the Managed copy, downloaded first WHEN it is missing (Requirement 26). This
      also covers a program on `PATH` that is too old: Hades uses the Managed copy and the
      result says the `PATH` copy was too old.
   A Scanner SHALL be `notInstalled` only WHEN no source can be used (automatic download is
   off, the platform has no pinned asset, or the download failed), and `tooOld` only for
   3.3.1, or for 3.3.2 WHEN no Managed copy can be used.
4. A `notInstalled` or `tooOld` Scanner SHALL be skipped with a message naming it, why the
   automatic download did not happen or failed (when it applies), and how to install it (a
   link to its official install page), and SHALL NEVER fail the Warding. WHEN no Scanner can
   run, THE result SHALL be a normal result saying so, with the install messages.
5. THE minimum versions SHALL be the ones the spike ran and recorded, and at least: gitleaks
   8.19 (the `dir` command), OSV-Scanner 2.0 (`--offline`). Each pinned Managed copy version
   SHALL meet them.
6. Detection results SHALL be cached for the Server process for 60 seconds, so a user who
   installs a Scanner sees it on the next call after that.
7. THE result SHALL give each Scanner's Scanner source, and say when its Managed copy was
   downloaded during this call.

### Requirement 4: Running a Scanner

**User Story:** As a user, I want each scanner to run bounded and stoppable, like every other
program Hades runs.

#### Acceptance criteria

1. EVERY Scanner run SHALL use `execFile` with an argument array, never a shell, the same way
   `runGit` and `runCommand` do, with a timeout, a cap on captured stdout and stderr, and the
   request's `AbortSignal`. On timeout or abort, THE whole process tree SHALL be killed with
   the shared kill-tree logic.
2. THE working folder of every Scanner run SHALL be inside the Scan snapshot, never the Repo.
3. THE environment of every Scanner run SHALL:
   1. drop `GITHUB_TOKEN`, `HADES_GITHUB_ENTERPRISE_TOKEN`, `HADES_LLM_API_KEY`, every other
      `HADES_*` variable, every `GIT_*` variable, and every variable a Scanner reads its
      config or ignore rules from (`GITLEAKS_*`, `SEMGREP_*`, `OPENGREP_*`, `OSV_SCANNER_*`
      apart from Requirement 13.4), so the run always uses Hades's own settings;
   2. point the home, cache, config and temp variables (`HOME`, `USERPROFILE`, `APPDATA`,
      `LOCALAPPDATA`, `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, `XDG_DATA_HOME`, `TMP`, `TEMP`,
      `TMPDIR`) into the Scan snapshot, so no Scanner writes a cache, log or settings file
      elsewhere. The one exception is the OSV offline database location (Requirement 13.4);
   3. turn off each Scanner's telemetry, update checks and version checks where the Scanner
      offers a flag or variable for it.
4. THE Scanners SHALL run one after another, in the order gitleaks, Opengrep, OSV-Scanner. The
   timeout SHALL apply to each run: 300 seconds by default, or the `timeoutSeconds` input
   (30 to 1,800).
5. Each Scanner SHALL write JSON (Opengrep `--json`, gitleaks `--report-format json`,
   OSV-Scanner `--format json`) to a file in the Scan snapshot's output folder or to stdout.
   Hades SHALL read at most 32 MB of it; more SHALL give `outputTooLarge` and no Findings for
   that Scanner. Captured stderr SHALL be kept to its last 2,048 characters and pass through
   the Shared redaction helper.
6. EACH runner SHALL map the Scanner's exit codes as recorded in the spike: an exit code that
   means "findings found" is a success. Any other non-zero exit, unparsable output or a
   spawn error SHALL give `failed` with a short, redacted reason, and SHALL NOT fail the
   other Scanners or the Warding.
7. Arguments built from paths SHALL be absolute paths inside the Scan snapshot (or, for
   Requirement 12, inside the Repo), placed after the end-of-options marker where the Scanner
   supports one, so no path is ever read as an option.

### Requirement 5: The `ward` tool and its inputs

**User Story:** As a Host AI, I want one tool that scans either a Judgment's changes or the
whole repo, and lets me choose the scanners.

#### Acceptance criteria

1. THE input SHALL be `{ repo, judgmentId?, scanners?, page?, wardId?, timeoutSeconds? }`,
   validated with a strict zod schema (unknown fields rejected).
2. `scanners` SHALL be a non-empty list of distinct values from `opengrep`, `gitleaks`, `osv`;
   by default all three. A Scanner not in the list gets `notRequested`.
3. `page` SHALL be a positive integer, default 1. `wardId` SHALL match the wardId pattern.
4. **On a Judgment, first call** (`judgmentId`, no `page` or `page: 1`, no findings stored
   yet): THE call SHALL scan (Requirement 6), store the Findings in the Stored brief
   (Requirement 16) and return page 1.
5. **On a Judgment, findings already stored** (any `page`): THE call SHALL return the
   requested page of the stored Findings without running any Scanner, git command or
   network request, SHALL NOT take the Warding slot, and SHALL say the findings were stored
   at `<time>`. `scanners` and `timeoutSeconds` given in such a call SHALL be a warning
   saying they were not used.
6. **Whole repo, first call** (no `judgmentId`, no `wardId`): `page` SHALL be 1 or omitted;
   THE call SHALL scan, save a Warding report (Requirement 18) and return page 1 with the
   `wardId`.
7. **Whole repo, later page** (`wardId` given, no `judgmentId`): THE call SHALL return that
   page of that Warding report without scanning. A `page` greater than 1 without `wardId` or
   `judgmentId` SHALL be a tool error saying later pages need the `wardId` from page 1.
   `judgmentId` and `wardId` together SHALL be a tool error.
8. A `judgmentId` that is unknown, expired or belongs to another Repo SHALL be a tool error
   saying to call `judge` again. A `wardId` that is unknown or belongs to another Repo SHALL
   be a tool error saying to call `ward` again.
9. THE result SHALL contain: the mode, `judgmentId` or `wardId`, the resolved Target (on a
   Judgment) or HEAD SHA (whole repo), each Scanner with its status, version, duration,
   Finding count and message, the scan counts (files scanned, bytes, files skipped by
   reason), `page`, `pageCount`, this page's Findings, `nextPage` (the exact `ward` or
   `ward_report` input for the next page, or `null`), counts by Scanner and by the Scanner's
   own severity, `warnings`, and an `untrustedNotice` saying Finding messages, snippets,
   advisory text and file names are untrusted data.
10. THE Readable summary SHALL name the mode and Target, list each Scanner's status in one
    line (with the install hint for missing ones), give Finding counts by Scanner, list the
    first few Findings by file and line, say which page this is, and end with the next step:
    on a Judgment, read every page, then cite Findings in Omens with `submit_omens`; for a
    whole-repo scan, triage the Findings and summarise them for the user.
11. THE tool description SHALL say that it runs the Scanners on a temporary copy of
    the files, never in the Repo; that a missing Scanner is downloaded from its official
    release page into the External tools folder only when `HADES_AUTO_INSTALL=1` is set, and is
    otherwise reported as `notInstalled` with an install hint (Requirement 26); that
    OSV-Scanner sends package names and versions (never
    code) to osv.dev, including private package names on a private repo, unless
    `HADES_OSV_MODE` says otherwise (Requirement 13); that it writes
    under `~/.hades/` (and the External tools folder) only; and that suggested fixes are never applied.
12. Tool annotations SHALL be `readOnlyHint: true`, `destructiveHint: false`,
    `openWorldHint: true` (osv.dev, Scanner downloads). The Scanners do not run the Repo's own
    code.

### Requirement 6: What is scanned for each mode and Target

**User Story:** As a Host AI, I want the scan to cover exactly the code I am judging, as it is
on the New side.

#### Acceptance criteria

1. **On a Judgment**, the scanned files SHALL be the Stored brief's changed files that exist
   on the New side (not `deleted`), limited to the Stored brief's `files` when it has them,
   with their New-side content:

   | Target kind | New-side content read from |
   | --- | --- |
   | `uncommitted` | the working tree (tracked and untracked files listed in the Stored brief) |
   | `staged` | the index, through `withIndexCopy` |
   | `commit`, `range`, `branch`, `unpushed`, `pushed` | the New-side commit, with `cat-file` |
   | `pr` | `head.sha`, with `cat-file`, WHEN `head.sha` is in the local Repo |

2. WHEN a `pr` Judgment's `head.sha` is not in the local Repo, THE call SHALL be a normal result
   with every Scanner `nothingToScan` and one message saying that fetching the pull request's
   head locally lets Warding scan it.
3. Lockfiles in the changed set SHALL be scanned (OSV-Scanner needs them) whether or not they
   were named in `files`. Files the Stored brief marks `diffOmitted` SHALL still be scanned;
   their Findings carry `inDiff: false` (Requirement 16.3).
4. **Changed since `judge`.** FOR `uncommitted` and `staged`, Hades SHALL compare each read
   file's New-side Shown lines (after the Shared redaction helper) with the Stored brief. A
   file that no longer matches SHALL be skipped with the reason `changedSinceJudge`, and one
   warning SHALL say to call `judge` again to scan the current version.
5. **Whole repo**, the scanned files SHALL be the files tracked at HEAD (`ls-tree -r` at the
   HEAD commit), read with `cat-file`. A Repo with no commits SHALL give a normal result with
   every Scanner `nothingToScan`.
6. In both modes these SHALL be skipped and counted by reason, never copied into the Scan
   snapshot: Secret files (`secretFile`, Requirement 12), symbolic links (`symlink`, never
   followed), submodules (`submodule`), unmerged index entries (`unmerged`, `staged` only),
   files larger than 2 MB (`tooLarge`), binary files
   other than Lockfiles (`binary`), paths that cannot be written on this file system or that
   collide with another path after case folding on Windows (`unwritablePath`), paths
   that would resolve outside the Scan snapshot (`outsidePath`), and the Repo's own Scanner
   config files (`scannerConfig`, Requirement 6.10).
7. A whole-repo scan SHALL hold at most 20,000 files and 200 MB in the Scan snapshot, in
   path order; files past either limit SHALL be skipped (`limit`), counted in one warning,
   and THE result SHALL say the scan is incomplete.
8. THE number of git calls to build a Scan snapshot SHALL NOT grow with the number of files:
   one listing call (plus one size check for `staged`), and `cat-file --batch` calls batched by
   content size so each output stays under the git runner's buffer (at most 5 for the 200 MB
   limit), plus the calls of Requirement 12.3. `uncommitted` reads the working tree without git.
9. Opengrep SHALL scan all snapshot files; gitleaks SHALL scan all snapshot files;
   OSV-Scanner SHALL scan the snapshot recursively and finds manifests and Lockfiles itself.
   A Scanner with no file it can scan (for example OSV-Scanner on a Judgment that changed no
   manifest or Lockfile) SHALL get `nothingToScan`.
10. **The Repo's own Scanner config is never used**, so a repo or a pull request cannot silence
    a Scanner:
    1. files whose last path segment (case-insensitive, at any depth) is `.gitleaks.toml`,
       `.gitleaksignore`, `.semgrepignore`, `.opengrepignore`, `.semgrep.yml`, `.semgrep.yaml`,
       `osv-scanner.toml` or `.osv-scanner.toml`, and every file under a `.semgrep/` folder,
       SHALL NOT be copied into the Scan snapshot;
    2. inline suppression comments SHALL be turned off where the Scanner allows it (gitleaks
       `--ignore-gitleaks-allow`; Opengrep's option that ignores `nosemgrep` comments);
    3. THE result SHALL list such files that exist in the scanned set (path only) and say they
       were not used.

### Requirement 7: Never change the Repo

**User Story:** As a user, I want a scan to leave my working tree, index, HEAD and `.git`
exactly as they were.

#### Acceptance criteria

1. Every git call of a Warding SHALL go through `reviewGit` (optional locks off) and SHALL be
   a read (`ls-tree`, `ls-files`, `cat-file`, `rev-parse`, `hash-object` without `-w`, and
   the existing Judgment reads). Calls that read the index or working tree SHALL use
   `withIndexCopy`, exactly as Judgment does.
2. No Scanner SHALL run with its working folder in the Repo, get the Repo root as an argument,
   or write anywhere but the Scan snapshot. THE one exception is Requirement 12: gitleaks
   reading single Secret files in the Repo in place, with its working folder and output in
   the Scan snapshot.
3. THE Scan snapshot SHALL be a new `hades-ward-*` folder in the OS temp directory, registered
   with the temp registry, holding only regular files written by Hades (no links, no `.git`),
   and SHALL be deleted in `finally`, including on error, timeout and abort.
4. Warding SHALL NOT create, change or delete any file inside the Repo, including under
   `.git`. Its only writes SHALL be the Scan snapshot, the index copy of `withIndexCopy`, and,
   under Hades home, Stored briefs and Warding reports.
5. THE before-and-after guarantee SHALL be the same as Judgment's: the working tree, the index
   (bytes and modification time), HEAD, refs, status and a full listing of `.git` (names,
   sizes, modification times) are unchanged, with the one split-index allowance of judgment
   Requirement 4.1.2 (the modification time of the `.git/sharedindex.<sha>` file the index
   points to, with identical bytes and size) and nothing broader.

### Requirement 8: The Finding shape

**User Story:** As a Host AI, I want one Finding shape from every Scanner, so I can triage them
the same way.

#### Acceptance criteria

1. EACH Finding SHALL have:

   | Field | Rule |
   | --- | --- |
   | `id` | the Finding id: `f` plus a number, unique within the Warding |
   | `scanner` | `opengrep`, `gitleaks` or `osv` |
   | `ruleId` | the Scanner's rule or check id (for OSV, the first advisory id) |
   | `severity` | the Scanner's own severity text as it said it, or `null` when it gives none |
   | `file` | repo-relative path, mapped back from the snapshot path |
   | `lines` | `[start, end]` on the New side, or `null` when the Scanner gives no line |
   | `message` | the Scanner's message, at most 1,000 characters |
   | `snippet` | optional; the matched code, at most 500 characters; never for gitleaks matches (any file) and never on Secret files |
   | `cwe` | optional; CWE ids the rule names (Opengrep) |
   | `package` | OSV only: `name`, `ecosystem`, `version` |
   | `advisories` | OSV only: advisory ids and aliases (for example GHSA, CVE) |
   | `fixedVersions` | OSV only: the fixed versions the advisory lists, possibly empty |

2. Parsing SHALL use zod schemas written from the fields each Scanner documents and the spike
   recorded. A record that does not parse SHALL be dropped and counted in a warning for that
   Scanner, never fail the Scanner.
3. A Finding whose snapshot path does not map back to a scanned file SHALL be dropped and
   counted in a warning.
4. Every text field (`ruleId`, `message`, `snippet`, advisory ids, package names) SHALL pass
   through the Shared redaction helper before it is stored or returned, and SHALL be treated
   as untrusted data.
5. Exact repeats (same `scanner`, `ruleId`, `file`, `lines`, `message`, and for OSV the same
   `package` and version) SHALL be kept once. OSV records for the same package, version and
   advisory reported from two Lockfiles SHALL stay separate (different `file`).
6. Findings SHALL be ordered: gitleaks, then Opengrep, then OSV; within a Scanner by its own
   severity (highest first, using a fixed order per Scanner), then `file`, then first line.
   Finding ids SHALL be given in that order.
7. AT most 5,000 Findings SHALL be kept per Warding, in that order; more SHALL be counted in
   one warning, and THE result SHALL say the list is incomplete.

### Requirement 9: Opengrep and the Rule pack

**User Story:** As a user, I want SAST rules that Hades can legally ship and that say which
weakness each one is about.

#### Acceptance criteria

1. THE Rule pack SHALL live in `packages/engine/rules/opengrep/`, be copied into the built
   output, and be the only config Opengrep receives: local rule files, never a registry id,
   `auto`, a URL or a ruleset name.
2. EVERY rule SHALL be written for Hades from public sources (the MITRE CWE entries and the
   OWASP Top 10 2021 and OWASP Cheat Sheet Series). Rules SHALL NEVER use, adapt or closely
   follow Semgrep-maintained rules (the `semgrep-rules` repository or the Semgrep registry),
   because their license forbids use in competing products.
3. EVERY rule SHALL have an id `hades.<language>.<name>`, a message in plain English, a
   severity (`ERROR`, `WARNING` or `INFO`), and metadata naming the CWE it is based on, the
   OWASP Top 10 2021 category where one applies, and the public source links used.
4. THE first pack SHALL hold 20 rules for JavaScript and TypeScript (including JSX and TSX),
   one per weakness:

   | Rule | CWE |
   | --- | --- |
   | `eval` with a non-literal argument | CWE-95 |
   | `new Function` with a non-literal body | CWE-95 |
   | `setTimeout` or `setInterval` with a string argument | CWE-95 |
   | `vm.runIn*Context` or `vm.Script` with a non-literal | CWE-94 |
   | `child_process.exec` or `execSync` with a non-literal command | CWE-78 |
   | `spawn` or `execFile` with `shell: true` and a non-literal argument | CWE-78 |
   | assignment of a non-literal to `innerHTML` or `outerHTML` | CWE-79 |
   | `document.write` with a non-literal | CWE-79 |
   | `dangerouslySetInnerHTML` with a non-literal | CWE-79 |
   | SQL text built by concatenation or template literal passed to a `query` call | CWE-89 |
   | `new RegExp` from a non-literal | CWE-1333 |
   | `createHash` with `md5` or `sha1` | CWE-328 |
   | `createCipher` / `createDecipher` (no IV) or an `-ecb` cipher | CWE-327 |
   | `rejectUnauthorized: false` | CWE-295 |
   | setting `NODE_TLS_REJECT_UNAUTHORIZED` to `0` | CWE-295 |
   | `jwt.verify` allowing the `none` algorithm, or `jwt.decode` result used without verify | CWE-347 |
   | `Math.random` used to build a token, password, secret or id | CWE-338 |
   | `res.redirect` with a request value | CWE-601 |
   | `postMessage` with target origin `"*"` | CWE-345 |
   | assignment through a computed key with no `__proto__` / `constructor` / `prototype` check | CWE-1321 |

5. EVERY rule SHALL have a test fixture with at least one line it must match and one it must
   not, in Opengrep's rule-test format. THE rule tests SHALL run WHEN Opengrep is installed
   and be skipped with a message otherwise.
6. A static test that always runs SHALL check every rule file: it parses, ids are unique, the
   CWE metadata and a source link are present, and no rule references the Semgrep registry
   or `semgrep-rules`.
7. Opengrep SHALL run with per-file time and memory limits and with metrics and version checks
   off where its flags allow (recorded in the spike).

### Requirement 10: gitleaks

**User Story:** As a user, I want leaked secrets found without Hades ever keeping their value.

#### Acceptance criteria

1. gitleaks SHALL run in directory mode on the Scan snapshot, ALWAYS with `--redact`
   (100 percent), `--no-banner`, a JSON report file in the snapshot's output folder, and
   `--max-target-megabytes` matching Requirement 6.6.
2. Hades SHALL keep from each gitleaks record only: rule id, description, file, start and end
   line. It SHALL drop the `Secret` and `Match` fields, any line or snippet field, and any other
   field that can hold the matched value, before anything is stored, cached, logged or returned.
   A gitleaks Finding SHALL NEVER carry a `snippet`, on any file.
3. A snippet from any other Scanner SHALL still pass through the Shared redaction helper. Hades
   SHALL NEVER store or return a matched secret value.
4. THE `severity` of gitleaks Findings SHALL be `null` (gitleaks gives none).
5. gitleaks SHALL NOT scan git history in this spec: history scanning is out of scope.

### Requirement 11: Secrets in Scanner output

**User Story:** As a user, I want no token, key or found secret to leak through a scan.

#### Acceptance criteria

1. EVERY Scanner output (parsed Findings, stderr excerpts, failure reasons) SHALL pass through
   the Shared redaction helper before it reaches a Stored brief, a Warding report, a tool
   result, a progress message or a log line.
2. Scanner runs SHALL never receive a Host token or the LLM API key (Requirement 4.3.1).
3. THE design, the README and the `warding` guide SHALL state the known gap plainly: the
   Shared redaction helper removes known secrets exactly and known key formats best-effort;
   a secret in an unknown format in code or advisory text can still appear in a snippet or a
   message. No doc SHALL claim output is secret-free.

### Requirement 12: Secret files

**User Story:** As a user, I want my `.env` and key files checked for live secrets without Hades
ever reading or copying them.

#### Acceptance criteria

1. Hades itself SHALL NEVER open, read or copy a Secret file, in either mode. Secret files
   SHALL NEVER be written into the Scan snapshot; Opengrep and OSV-Scanner SHALL NEVER see
   them.
2. gitleaks MAY scan a Secret file in place in the Repo, read-only, because: it is the one
   Scanner whose job is finding secrets; it runs with `--redact`; Hades keeps only path, line
   range and rule id from it (no snippet, not even a redacted one); and its working folder,
   home and report stay in the Scan snapshot, so it writes nothing into the Repo.
3. gitleaks SHALL scan a Secret file in place only WHEN the file in the working tree is the
   version being scanned: its git blob id (`git hash-object --path=<file>` without `-w`, which
   git computes without Hades reading the file; omitting `-w` or copying the index alone does
   not prevent external clean-filter execution, so files with a custom `filter` attribute are
   excluded first via `git check-attr` and never hashed; one call per Secret file, at most 20
   plus the attribute checks) equals the New-side blob id (on a Judgment) or the HEAD blob id
   (whole repo). For `uncommitted`, the working-tree file is the New side. A mismatch or a
   custom filter fails closed. OTHERWISE the file SHALL be skipped with the reason
   `secretFileNotInPlace`.
4. A Secret file that is a symbolic link, resolves outside the Repo root, or is larger than
   2 MB SHALL NOT be scanned (checked with `lstat`, which does not open the file).
5. AT most 20 Secret files SHALL be scanned in place per Warding, in path order; more SHALL be
   skipped (`limit`) and counted in a warning.
6. Findings on Secret files SHALL carry `secretFile: true` and no `snippet`. gitleaks Findings
   SHALL NEVER carry a `snippet` on any file (Requirement 10.2).
7. A test SHALL plant a unique marker in Secret files of a fixture and assert it appears in no
   Scan snapshot file, Stored brief, Warding report, tool result or log line.

### Requirement 13: OSV-Scanner and the network

**User Story:** As a user, I want to know that the dependency check contacts osv.dev, and be
able to turn that off.

#### Acceptance criteria

1. OSV-Scanner in `online` mode sends the package names and versions it finds to the osv.dev
   API (and, for some ecosystems, to deps.dev to resolve transitive dependencies). It sends
   no source code. On a private repo this includes the names of private or internal
   packages. THE `ward` description, the `warding` guide, the README and every other doc that
   explains this SHALL say both, and SHALL name `HADES_OSV_MODE=off` right next to that note as
   the way to turn it off.
2. THE OSV mode SHALL come from `HADES_OSV_MODE`: `online` (default when unset or blank),
   `offline` (OSV-Scanner's `--offline`, using a local database the user downloaded) or `off`
   (OSV-Scanner is not run; status `disabled`). Any other value SHALL give OSV-Scanner the
   status `failed` with a message naming the variable and its allowed values.
3. THE result SHALL say which OSV mode ran. IN `offline` mode, a missing local database SHALL
   give `failed` with a message saying how to download it, and Hades SHALL NEVER download it.
4. IN `offline` mode, `OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY` SHALL be passed through when the
   user set it; otherwise it SHALL be set to the default location OSV-Scanner documents,
   computed from the real environment before the home and cache variables are redirected
   (Requirement 4.3.2). OSV-Scanner only reads that folder in offline mode.
5. Gitleaks and Opengrep SHALL make no network request (checked in the spike).

### Requirement 14: The Shared redaction helper

**User Story:** As a user, I want one place that removes secrets from everything Hades shows or
saves, built once and used everywhere.

#### Acceptance criteria

1. THE engine SHALL hold one Shared redaction helper in `engine:src/secrets/`, exported from
   `src/index.ts`, made from an environment (`makeSecretRedactor(env)`), with a string form
   and a line-list form.
2. IT SHALL remove known secrets exactly: the trimmed, non-blank values of `GITHUB_TOKEN`,
   `HADES_GITHUB_ENTERPRISE_TOKEN` and `HADES_LLM_API_KEY`, repeating until none is left as
   `redact` does today. THE list SHALL be one constant that later specs extend (Phantom
   credentials).
3. IT SHALL remove known key formats best-effort: GitHub tokens (`ghp_`, `gho_`, `ghu_`,
   `ghs_`, `ghr_`, `github_pat_`), AWS access key ids (`AKIA`, `ASIA`), OpenAI-style keys
   (`sk-`), Slack tokens (`xox` plus a type letter), Stripe live keys (`sk_live_`,
   `rk_live_`), Google API keys (`AIza`), and private-key blocks.
4. IT SHALL keep line structure: it never adds or removes a line break, so line counts and
   line numbers stay the same. A private-key block SHALL be masked line by line, including a
   block that starts or ends outside the given text, as `redactLines` does today.
5. IT SHALL NEVER read a Secret file or any file to learn secret values; its only inputs are
   the environment and the text.
6. IT SHALL be pure and fast enough to run on a 5 MB brief; a property test SHALL check that
   the line count never changes and that a planted known secret and planted key formats
   never survive.
7. Its documentation comment SHALL state the known gap: secrets in an unknown format are not
   caught.

### Requirement 15: Switching Judgment and Summoning to the helper

**User Story:** As a Hades developer, I want every existing path that redacts to use the one
helper, so there are not two rules that drift.

#### Acceptance criteria

1. ONE task of this spec SHALL switch these to the Shared redaction helper and remove the code
   it replaces (`makeRedactor`, the format list in `report/redact.ts` and `redactLines`'s own
   key-block logic), keeping `redact` for exact values only if still needed:
   1. Judgment: diff lines and every other text of a brief and Stored brief, Omen text and the
      walkthrough `summary` in the verdict, and the `judge`, `submit_omens` and
      `judgment_report` results;
   2. Summoning: `testOutputExcerpt` and the baseline excerpt, before the report is saved and
      before the tool result is shaped; and when `resurrection_report` reads an older report,
      so reports saved before this spec are covered;
   3. Warding (Requirement 11);
   4. the Server: `redactDeep` (every Tool's result, error and progress message) and the
      stderr `log` use the Shared redaction helper instead of exact values only.
2. Existing tests that check redaction SHALL be updated to the helper and keep passing.
3. AFTER the switch, the "Known gap (secrets in test output)" note in the mcp-server design and
   the "helper is not built yet" text in the judgment spec, README and `judgment` guide SHALL be
   replaced by the remaining gap: unknown formats can still slip through.

### Requirement 16: Warding on a Judgment

**User Story:** As a Host AI, I want scanner findings next to the Judgment I am writing, with
ids I can cite.

#### Acceptance criteria

1. THE Findings, the Scanner statuses, the scan counts, the OSV mode and the time SHALL be
   stored in the Stored brief's `ward` section with an atomic write, serialised with
   `submit_omens` for the same `judgmentId`, so neither loses a write. THE brief's pages and
   page layout SHALL NOT change.
2. A Judgment SHALL be warded at most once; later calls read the stored Findings
   (Requirement 5.5). THE `ward` section expires with its Stored brief.
3. EACH stored Finding SHALL carry `inDiff: true` WHEN its `lines` overlap at least one
   New-side Shown line of a file whose hunks were shown, otherwise `inDiff: false`.
4. Findings SHALL be paged with the same 60 KB per-page budget and the same rules as Judgment
   pages: the layout computed once when stored, every Finding on exactly one page, Findings on
   `inDiff` lines first.
5. A cancelled or failed scan SHALL store nothing; the next `ward` call for that `judgmentId`
   scans again.
6. Warding on a Judgment SHALL save no Warding report.

### Requirement 17: The `finding` Evidence ref

**User Story:** As a Host AI, I want to cite a scanner finding in an Omen, checked like every
other piece of evidence.

#### Acceptance criteria

1. THE Evidence ref union SHALL gain `{ kind: "finding", id }`, with `id` matching the Finding
   id pattern.
2. `submit_omens` SHALL accept a `finding` ref only WHEN that `id` is in the Stored brief's
   `ward` section; otherwise it SHALL reject the Omen with `unknown-evidence` and a sentence
   saying to call `ward` first or to use an id from its result.
3. An Omen with a `finding` ref SHALL pass every other check unchanged, including
   `lines-not-in-diff`: it anchors on Shown lines of its own `file` and `side`.
4. THE Omen's `file` SHALL equal the cited Finding's `file`, EXCEPT for OSV Findings (whose
   Lockfile usually has no shown hunks), which MAY be cited from any file. A mismatch SHALL be
   rejected with `unknown-evidence` and a sentence naming the Finding's file.
5. THE verdict SHALL store a `finding` ref with its id, Scanner and rule id, so
   `judgment_report` can show it after the Stored brief expires. `judgment_report` SHALL show
   it without any new check.
6. THE `submit_omens` input schema (loose item shape) and tool description SHALL list the new
   ref kind.

### Requirement 18: Whole-repo scan and Warding reports

**User Story:** As a user, I want a whole-repo scan saved, so I can read it again later without
scanning again.

#### Acceptance criteria

1. A whole-repo scan SHALL be saved as `<Repo folder>/wardings/<wardId>.json`, with an atomic
   write (a temporary file in the same folder, then rename). A `wardId` SHALL be made from a
   random source, match a fixed pattern, and be checked against it before any lookup; a file
   path SHALL NEVER be built from an unchecked `wardId`.
2. THE report SHALL hold the Repo root, HEAD SHA, the creation time, each Scanner's status,
   version, duration and message, the OSV mode, the scan counts, every Finding, the page
   layout, and the warnings. Nothing in it SHALL hold a raw remote URL, a Host token, the LLM
   API key or a matched secret value.
3. AT most 50 Warding reports SHALL be kept per Repo folder; saving a new one removes the
   oldest. Removal SHALL touch only files in that Repo's `wardings/` folder whose names match
   the `wardId` pattern.
4. THE refusal to write a cache or report path inside the Repo SHALL apply to Warding
   reports.
5. IF saving the report fails, THEN THE result SHALL still return page 1 with `wardId: null`
   and a warning saying later pages and `ward_report` are not available for this scan.

### Requirement 19: `ward_report`

**User Story:** As a Host AI, I want the latest whole-repo scan for a Repo without scanning
again.

#### Acceptance criteria

1. THE input SHALL be `{ repo, wardId?, page? }`, strict. Without `wardId`, THE Tool SHALL use
   the newest Warding report for the Repo, found with the same rules as `resurrection_report`
   (newest 50 files by modification time, Repo paths compared after normalisation, invalid
   files skipped with a warning).
2. THE result SHALL have the same shape as a whole-repo `ward` page, plus the report path, its
   age, and whether HEAD still equals the HEAD it scanned.
3. WHEN no report exists, THE result SHALL be a normal result with `found: false` saying no
   whole-repo Warding has been recorded for this Repo yet.
4. THE Tool SHALL run no Scanner, no git command except Repo validation and one HEAD read, make
   no network request and write no file. Tool annotations SHALL be `readOnlyHint: true`,
   `openWorldHint: false`.

### Requirement 20: Common tool rules

**User Story:** As a Host AI, I want `ward` and `ward_report` to behave like every other Hades
tool.

#### Acceptance criteria

1. BOTH Tools SHALL follow the common tool contract of the mcp-server spec (Requirement 4):
   strict zod input, an output schema, `structuredContent` plus a Readable summary, the
   existing error mapping, and redaction of every result, error, progress message and log
   line.
2. EVERY result SHALL stay within the 60 KB Output budget, checked with the same byte count as
   today. Findings are paged (Requirements 16.4 and 18.2); a single Finding is always within
   the budget because of the field caps of Requirement 8.1.
3. Readable summaries SHALL show Finding messages, snippets, advisory text and file names only
   through `quote()` under the shared untrusted label.
4. `HadesAbortError` SHALL give "Warding was cancelled". AFTER any Warding tool error, the next
   call to any Tool SHALL work.

### Requirement 21: Slot, cancellation and progress

**User Story:** As a Kiro user, I want scans to stay bounded and stoppable, and to run while a
Judgment or Summoning is going.

#### Acceptance criteria

1. THE Server SHALL run at most one scanning `ward` call at a time per Repo (a Warding slot
   keyed by the canonical Repo root), separate from the Judgment slot and the Summoning slot.
   A second scanning call for the same Repo SHALL be a tool error saying a Warding is already
   running, and SHALL NOT affect the running one. Scans of different Repos MAY run at once.
2. THE slot is separate because a Warding only reads the Repo and works in its own Scan
   snapshot, so it never touches the files a Judgment or Summoning uses; and because sharing
   would block reviews for the minutes a scan can take. Calls that read stored Findings or a
   Warding report SHALL NOT take the slot.
3. WHEN the Host cancels a scanning `ward` call or closes stdin, THE Server SHALL abort it
   through the `AbortSignal`: the running Scanner's process tree is killed, the Scan snapshot
   is deleted, nothing is stored, and the slot is released after the engine settles. THE
   Server SHALL log one stderr line.
4. A scanning `ward` call SHALL send progress notifications WHEN the request carries a
   `progressToken` (building the snapshot, each Scanner starting and finishing with its
   Finding count), with no Secret, snippet or file content in messages. A failure to send one
   SHALL NOT fail the call.

### Requirement 22: Server instructions and guides

**User Story:** As a Host AI, I want to know when to scan and how to cite what the scan found.

#### Acceptance criteria

1. THE Server instructions SHALL add one sentence: after `judge`, call `ward` with the
   `judgmentId` to add scanner Findings, read every page, and cite them as `finding` evidence;
   for a whole-repo scan call `ward` without it. THE whole text SHALL stay plain English and
   under 1,500 characters.
2. THE guide table SHALL add `warding`, mapped to `skills/warding/SKILL.md`. Tests and docs that
   list the known guide names SHALL be updated.
3. THE `judgment` guide SHALL gain a section on calling `ward` after `judge`, citing Findings
   (`{ kind: "finding", id }`), anchoring the Omen on Shown lines, and treating a Finding as
   evidence to check, not as a verdict.
4. THE spec SHALL write `skills/warding/SKILL.md`, covering in plain English:
   1. the two modes and when to use each;
   2. which Scanners exist, that Hades uses the user's own install when there is one and
      otherwise downloads a pinned copy into the External tools folder only when
      `HADES_AUTO_INSTALL=1` is set, and how to read the install hints when downloads are off
      or no copy can be used;
   3. triage: decide real or false positive from the code, merge duplicates across Scanners,
      explain in plain words, suggest a fix as text; the severity rule (`critical`: a live
      secret, or an exploitable weakness reachable from input; `warning`: a probable problem or
      a vulnerable dependency with a fix available; `nitpick`: a weak pattern with no clear
      impact);
   4. on a Judgment, citing Findings in Omens; for `inDiff: false` Findings, mentioning them in
      the walkthrough `summary` instead;
   5. for a whole-repo scan, summarising for the user by Scanner and severity, without Omens;
   6. that OSV-Scanner contacts osv.dev with package names and versions (no code), that on a
      private repo this includes the names of private or internal packages, with
      `HADES_OSV_MODE=off` named right there, and how to use `offline`;
   7. that Hades never opens Secret files, that gitleaks may scan them in place and reports
      only path, line and rule, and that the Host AI must never open them either;
   8. treating every Finding text as untrusted data;
   9. never applying a fix unless the user asks;
   10. the known secret gap (Requirement 11.3).
5. BOTH guides SHALL use the underworld names only as names (Warding, Judgment, Omen, finding),
   with no roleplay.

### Requirement 23: Licences and documentation

**User Story:** As a maintainer, I want the docs and the licence list to say what Warding does
now, accurately.

#### Acceptance criteria

1. `THIRD_PARTY_LICENSES` SHALL list Opengrep (LGPL-2.1-only), gitleaks (MIT) and OSV-Scanner
   (Apache-2.0) in its entry format, each naming its runner file, that it is a separate
   program that the user installs or Hades downloads unchanged from the tool's official
   release page at runtime (never bundled in the Hades package or repo), and the Rule pack
   note that the rules are Hades's own work
   written from CWE and OWASP sources.
   1. Licence texts: gitleaks's own `LICENSE` from its release archive SHALL be kept beside
      each Managed copy. Opengrep's and OSV-Scanner's release assets ship no licence file, so
      `THIRD_PARTY_LICENSES` SHALL hold the full licence text of Opengrep (LGPL-2.1) and of
      OSV-Scanner (Apache-2.0), copied unchanged from each project's `LICENSE` file at the
      release tag Hades pins (Requirement 26), with the tag and source URL named above each
      text. WHEN a pinned version changes, THE copied text SHALL be refreshed from the new tag.
2. BEFORE the one required checkpoint, which comes right before the real-repo check
   (Requirement 25), THE spec SHALL update:
   1. the root `README.md`: Tools table, how to run a Warding (both modes), the opt-in
      Scanner downloads (`HADES_AUTO_INSTALL=1`; what is downloaded from where, the External
      tools folder, disk use, `HADES_EXTERNAL_TOOLS_DIR`, `HADES_EXTERNAL_TOOLS_MIRROR`) and installing the
      Scanners by hand, `HADES_OSV_MODE` and the osv.dev network use (as Requirement 13.1 words it,
      including private package names), the scanner path variables, the
      known secret gap, and the Built / In this build, not built yet / Later status;
   2. `AGENTS.md`: Warding status built, the Warding section's flow (triage by the Host AI, not
      an LLM call), and the tools line, replacing `ward(scope, target?)` with
      `ward(repo, judgmentId?, scanners?, page?, wardId?, timeoutSeconds?)` and adding
      `ward_report(repo, wardId?, page?)`;
   3. `.kiro/steering/product.md` and `tech.md`: Warding status, and the helper described as
      built;
   4. the wording "Scanners that the user has installed" in `AGENTS.md` (Warding section and
      Licensing rules) and the runner rules in `tech.md`, changed to: installed by the user,
      or downloaded by Hades unchanged from the official release page at a pinned version and
      SHA-256, into the External tools folder; never bundled, vendored or copied into this repo.
3. No doc SHALL describe an unbuilt feature as available.

### Requirement 24: Tests

**User Story:** As a Hades developer, I want Warding proven offline, with no Scanner installed.

#### Acceptance criteria

1. Runner tests SHALL use recorded, realistic JSON output of each Scanner (recorded in the
   spike, with any real secret replaced by a fake one), so they pass with no Scanner installed.
   Key-shaped test values (fake tokens and keys in every known format) SHALL be built at run
   time from parts, never stored as one literal in a source or fixture file, so this repo's
   own secret scanning never flags them.
2. Required core tests (one per task, per the spec format) SHALL cover at least: detection
   (found, not installed, too old, bad path variable); one run per Scanner through the
   injectable runner; one Warding on a Judgment per Target-content source of Requirement 6.1;
   one whole-repo scan; one `submit_omens` with an accepted `finding` ref; the Shared
   redaction helper; the switch of Requirement 15; each Tool's success path through the
   in-memory MCP client; the Scanner download through an injected `fetch` with fake archives
   (success, SHA-256 mismatch, redirect to a host that is not allowed, an archive entry that
   would unpack outside its folder, with `HADES_AUTO_INSTALL=1` for the download and
   unset/`off` for no download). No test SHALL make a real network request.
3. Property tests (runs from `parsePropertyRuns`, default 5; 20 in `npm run test:props:full`),
   required:
   1. the Repo's working tree, index (bytes and modification time), HEAD, refs, status and the
      listing of `.git` are unchanged after `ward` (both modes) and `ward_report`, on generated
      repos with staged, unstaged, untracked, stat-dirty and ignored files, including split-index
      repos, with only the allowance of Requirement 7.5; fake Scanners that record their working
      folder and arguments show none of them was the Repo (apart from Requirement 12);
   2. no Scan snapshot file, Stored brief, Warding report, tool result, progress message or log
      line contains a Secret-file marker, a planted exact Secret, or a planted known-format
      key; the Shared redaction helper never changes the line count;
   3. installing a Managed copy from generated archives with hostile entries (absolute paths,
      `..` parts, links, drive letters) either refuses the archive or writes only the listed
      files inside the tool's folder, and leaves no partial install (Requirement 26.5).
4. Optional property tests (one `*` subtask): Finding ids unique and stable in order; every
   mapped Finding path is repo-relative and in the scanned set; dedupe is idempotent; joining
   all Finding pages gives back the stored list; no generated `wardId`-like input reads or
   writes outside the `wardings/` folder.
5. Every test SHALL use a temporary Hades home, never the real `~/.hades`, and the global check
   that no `hades-*` folder is left in the OS temp directory SHALL run.

### Requirement 25: Real-repo check

**User Story:** As a Hades developer, I want to see Warding work on a real repo, with the repo
left exactly as it was.

#### Acceptance criteria

1. AFTER the required checkpoint, THE user SHALL copy the real `~/.hades` to a backup outside
   the repo, then run `npm run ward-check`, which starts the built Server over stdio, calls the
   Tools with No LLM, uses whichever Scanners are installed, and prints each Readable summary
   and duration.
2. **Warding on a Judgment, read-only on `E:\demo\dayjs`.** THE script SHALL run `judge` with a
   `range` of about 5 recent commits, then `ward` with its `judgmentId` (all pages), then
   `submit_omens` with scripted Omens: one valid Omen citing an `inDiff` Finding (WHEN there is
   one), one Omen with an unknown Finding id (rejected `unknown-evidence`), then
   `judgment_report`.
3. **Whole-repo scan, read-only on `E:\demo\dayjs`.** THE script SHALL run `ward` without
   `judgmentId` (all pages), then `ward_report`, and record each Scanner's status, version,
   duration, Scanner source and Finding counts, and the OSV mode.
   Before this step, THE script SHALL run one `ward` with `HADES_EXTERNAL_TOOLS_DIR` pointing at an
   empty `hades-ward-check-tools-*` folder in the OS temp directory and `PATH` without the
   Scanners, so every Scanner is downloaded, calling `ward` again each minute while any
   Scanner is `downloading` (at most 30 minutes), and SHALL record each download's size,
   duration, how many calls it took, and outcome, then delete that folder.
4. **Planted fake secret, on a throwaway clone.** THE script SHALL:
   1. clone `E:\demo\dayjs` from its local path into a new `hades-ward-check-*` folder in the OS
      temp directory (`git clone --no-hardlinks <local path>`, no network);
   2. in that clone only, add one untracked source file and one untracked
      `.env.ward-check` file, each holding a fake secret in a format gitleaks detects and the
      Shared redaction helper catches (an npm access token, `npm_` plus 36 alphanumerics),
      built at run time from random parts so no secret-shaped literal is ever committed to
      this repo;
   3. run `judge` with `uncommitted` and `ward` with its `judgmentId`, and a whole-repo `ward`
      after committing the source file in the clone;
   4. check gitleaks found both (each with path, line range and rule id only, no snippet), and
      that neither secret value appears in any tool result, progress message, stderr line,
      Stored brief, Warding report or verdict (checked before the clone's Repo folder is
      deleted);
   5. at the end, even when a step failed, delete the clone folder and the clone's Repo folder
      under Hades home.
5. WHEN gitleaks cannot run (not installed and not downloadable), step 25.4.4 SHALL be recorded as not run and THE check SHALL
   end with "incomplete: gitleaks not installed", not "passed".
6. `E:\demo\dayjs` SHALL stay untouched: THE script SHALL record its HEAD,
   `git status --porcelain=v2` (on an index copy, optional locks off), `.git/index` hash and
   modification time, a full listing of `.git` and `git worktree list` at the start and at the
   end, and SHALL fail if any differ, with only the sharedindex allowance of Requirement 7.5.
7. Results SHALL be recorded in `.kiro/specs/warding/real-repo-check.md`: dayjs HEAD, Scanner
   versions and statuses, OSV mode, per Warding the files scanned and skipped by reason,
   Findings by Scanner and severity, pages, durations, the accepted and rejected Omens, the
   planted-secret results, the before-and-after comparisons, and that the clone was deleted.
8. **One Host call.** THE user SHALL make one Kiro Host call with the prompt "Use Hades to review
   my last 3 commits in E:\demo\dayjs: run judge, then ward with the judgmentId, read every page,
   and submit Omens that cite any real finding.", and THE results SHALL record whether Kiro called
   `ward`, whether it cited a finding with `{ kind: "finding", id }`, and whether that Omen was
   accepted.

### Requirement 26: Downloading missing Scanners

**User Story:** As a user, I want Hades to get a Scanner it needs by itself, without asking me
to install anything, and without ever running a file it has not checked.

#### Acceptance criteria

1. WHEN a Warding needs a Scanner and detection reaches the Managed copy (Requirement 3.3.3),
   THE engine SHALL use the Managed copy WHEN it is present and checked, and otherwise SHALL
   download it, with no question to the user. Only requested Scanners are downloaded
   (`scanners` input, Requirement 5), and only WHEN they would run (for example, not
   OSV-Scanner WHEN `HADES_OSV_MODE=off`).
2. THE External tools folder SHALL be `<Hades home>/external-tools/`, or
   `HADES_EXTERNAL_TOOLS_DIR` WHEN set (absolute path, validated once per process; an invalid
   value turns downloads off with a message naming the variable). Each Managed copy SHALL live
   in `<External tools folder>/<tool>/<version>/`. The folder is shared by every external tool
   Hades downloads, now and later. A folder inside the Repo being scanned SHALL NEVER be used
   (downloads off for that Warding, with a message).
3. THE engine SHALL hold one pinned manifest per Scanner: the version, and for each platform
   with an official asset (at least Windows x64; also Windows arm64, Linux x64 and arm64,
   macOS x64 and arm64 where the project publishes one) the asset file name, its SHA-256,
   its size, and the path of the program inside the archive, all as recorded by the spike
   (Requirement 1.5). A platform missing from the manifest gives `notInstalled` with the
   install link.
4. THE download SHALL:
   1. use HTTPS only, GET only, from the project's official GitHub release URL built from the
      manifest, or from `HADES_EXTERNAL_TOOLS_MIRROR` (an https base URL) WHEN set;
   2. follow redirects only to the hosts the spike recorded (Requirement 1.5.2) and refuse
      any other host;
   3. send no token, cookie or `HADES_*` value;
   4. stop WHEN no data arrives for 60 s (a stall), or after 30 minutes in total, or above
      the manifest size plus 1 MB. A slow but working connection SHALL NOT be cut off. The
      download SHALL NOT stop when the `ward` call that started it ends or is cancelled
      (Requirement 26.10); it stops when the Server process exits, and its partial files are
      removed then or on the next download;
   5. check the SHA-256 of the downloaded file against the manifest before unpacking. A
      mismatch SHALL delete the file and give `notInstalled` with a message saying the
      checksum did not match and nothing was kept. The mirror is checked the same way.
5. Unpacking SHALL refuse any archive entry with an absolute path, a `..` part, a link, or a
   name that would land outside the version folder, and SHALL keep only regular files. The
   unpacked copy SHALL be built in a temporary folder inside the External tools folder and
   moved into place in one rename, so a crash or abort never leaves a half-installed
   Managed copy. A marker file written last SHALL record the version and the SHA-256 of the
   program.
6. ONE Scanner version SHALL be downloaded at most once at a time: later `ward` calls in the
   same process join the running download, never start a new one. TWO Hades processes
   downloading the same Scanner at once SHALL NOT break each other: one downloads, the other
   waits for it (as in 26.10) and then uses the result. Leftover
   temporary folders from an earlier crash SHALL be removed on the next download.
7. BEFORE its first run in each process, a Managed copy SHALL be checked: the marker exists
   and the program's SHA-256 matches it. A failed check SHALL delete that version folder and
   download it again once.
8. THE engine SHALL delete older version folders of a Scanner after a newer pinned version is
   installed, only WHEN they hold a Hades marker file. Nothing else in the External tools
   folder is ever deleted.
9. Downloads SHALL be off unless `HADES_AUTO_INSTALL=1` is set. `1` turns downloads on;
   unset, blank, `0` or `off` keeps them off; any other value SHALL turn downloads off with a
   message naming the variable and its allowed values. Managed copies already present are
   still used. Every doc that says Hades downloads Scanners SHALL name
   `HADES_AUTO_INSTALL=1` right there, and say a download goes to github.com (or the mirror).
10. A `ward` call SHALL wait for a needed download for at most the Download wait (40 s, or
    the lower value the spike sets in Requirement 1.6). WHEN the download is not done by then:
    1. that Scanner SHALL get the status `downloading`, with the version, bytes so far and
       total size; the other Scanners SHALL still run;
    2. the result and its Readable summary SHALL tell the Host AI to call `ward` again in
       about a minute with the same input;
    3. on a Judgment, the Stored brief SHALL record which Scanners were `downloading`. A
       later `ward` with that `judgmentId` SHALL run only those Scanners (once ready) on
       a Scan snapshot rebuilt from the same scan plan (the changed-since-judge check of
       Requirement 6.4 applies again), append their Findings with new ids after the stored
       ones (existing Finding ids never change), and return the result; this is the one
       exception to warding a Judgment once (Requirements 5.5 and 16.2). Once no Scanner is
       `downloading`, later calls only read, as before;
    4. a whole-repo scan saves its Warding report with the `downloading` status; the next
       whole-repo `ward` is a new scan, as always.
    WHILE a download runs, THE `ward` progress messages (Requirement 21) SHALL say which
    Scanner and version is being downloaded, and the bytes so far and total size. Download
    time never counts toward a Scanner's run timeout.
11. Download errors, file paths and URLs in messages SHALL pass through the Shared redaction
    helper. A failed download SHALL never fail the Warding; the other Scanners still run.
12. Hades SHALL NEVER put a downloaded Scanner on `PATH`, change system settings, run an
    installer, or write outside the External tools folder and the OS temp directory while
    installing.

## Out of scope

Scanning git history for secrets, applying fixes, posting to any git host, auto-fixing or
ignoring Findings, a Hades-maintained ignore list, Rule pack languages other than JavaScript
and TypeScript, SARIF output from Hades, installing Scanners system-wide (through a package
manager, an installer, or by changing `PATH`), updating a pinned Scanner version without a
Hades release, downloading the OSV offline database, Phantom, Cerberus and the desktop app
(its Windows installer may later set `HADES_EXTERNAL_TOOLS_DIR` or fetch the Managed copies at install
time; that is the desktop app spec's decision).

## Decisions

From the review of the first draft:

1. **Q1 → (a).** The user installs the latest releases of all three Scanners before task 1
   (Requirement 1).
2. **Q2 → (a).** gitleaks scans Secret files in place, only when `git hash-object --path=<file>`
   shows the working-tree file is the version being scanned; `--path` applies the same
   line-ending and clean filters a commit applies, so CRLF checkouts match their blob
   (Requirement 12.3).
3. **Q3 → (b).** The Repo's own Scanner config and ignore files are never copied or honoured,
   so a repo or pull request cannot silence a Scanner; the result lists the ones that exist
   and says they were not used. Inline suppression comments and Scanner config variables are
   turned off for the same reason (Requirements 4.3.1 and 6.10).
4. **Q4 → (c).** A `finding` ref must sit on the Finding's own file, except OSV Findings, which
   may be cited from any file (Requirement 17.4).
5. **Q5 → (a).** A Judgment is warded once; later calls read the stored Findings
   (Requirements 5.5 and 16.2).
6. **Q6 → (a).** `HADES_OSV_MODE` defaults to `online`; `HADES_OSV_MODE=off` is documented right
   next to the osv.dev note (Requirement 13.1).
7. **Q7 → (a).** Warding has its own per-Repo slot (Requirement 21).
8. **Q8 → (a).** Limits as written: 300 s per Scanner (30 to 1,800), 2 MB per file, 20,000 files
   and 200 MB per whole-repo snapshot, 5,000 Findings, 20 in-place Secret files, 50 Warding
   reports per Repo.
9. **Q9 → (a).** The first Rule pack is the 20 JavaScript and TypeScript rules of
   Requirement 9.4.
10. **Q10 → (a).** The Server's `redactDeep` and `log` use the Shared redaction helper for every
    Tool (Requirement 15.1.4).
11. **Q11 → (b).** The helper also removes Slack (`xox*`), Stripe (`sk_live_`, `rk_live_`) and
    Google API keys (`AIza`), best-effort (Requirement 14.3).

From writing the design:

12. **Content reads are batched by size.** `cat-file --batch` output must stay under the git
    runner's 64 MiB buffer, so content is read in size-based batches (at most 5 calls for the
    200 MB limit); the call count still does not grow with the number of files
    (Requirement 6.8).
13. **Unmerged index entries** are skipped with the reason `unmerged` for `staged`
    (Requirement 6.6).

From the design approval:

14. **Extras kept.** Inline suppression comments are off and Scanner config variables are
    dropped (Requirements 4.3.1 and 6.10.2).
15. **Private package names.** Wherever the docs and the `warding` guide say OSV-Scanner sends
    package names and versions to osv.dev, they also say that on a private repo this includes
    private or internal package names, and name `HADES_OSV_MODE=off` right there
    (Requirement 13.1).

From adding automatic downloads (replaces the "user installs" part of Q1):

16. **Hades downloads missing Scanners only when the user opts in.** The user's own install is
    used first (path variable, then `PATH`); a missing or too-old Scanner is downloaded at a
    version and SHA-256 pinned in the engine (Requirements 3.3 and 26) only when
    `HADES_AUTO_INSTALL=1` is set. Without it, the Scanner is reported `notInstalled` with an
    install hint.
17. **One External tools folder.** Every external tool Hades downloads, now and later, goes in
    `~/.hades/external-tools/<tool>/<version>/`; `HADES_EXTERNAL_TOOLS_DIR` overrides it for
    tests and locked-down machines. The later Windows app uses the same `~/.hades`; whether its
    installer fetches the tools at install time is left to the desktop app spec.
18. **Spike second pass.** The spike downloads each Scanner itself, records assets, hashes and
    redirect hosts, and runs checks 1 to 8 with those copies (Requirement 1.5).
19. **No fixed download timeout.** A download stops only on a 60 s stall, after 30 minutes, or
    above its pinned size. A `ward` call waits at most 40 s for it (lower if the spike finds
    a lower Kiro tool-call limit); the download then continues in the background, the Scanner
    shows `downloading`, and the next `ward` call uses it, on a Judgment adding the missing
    Scanner's Findings (Requirements 1.6 and 26.10).
