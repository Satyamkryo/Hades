# Warding spike results (task 1)

Run on 2026-12-02 on the development machine (Windows 11, `win32`).

- Test: `packages/engine/test/spike/warding-spike.test.ts`, gate `HADES_WARDING_SPIKE=1`.
  With the flag, 10 passed; without it, 10 skipped.
- Everything ran inside one `hades-ward-spike-*` folder in `%TEMP%` (fixture repos
  `fixture/` and `fixture-split/`, Scan snapshot `snap/` with `src/`, `work/`,
  `out/`, `home/`, `tmp/`, `empty/`). The folder is removed in `afterAll`; the
  temp-leak guard and the real-`~/.hades` guard both passed.
- Node: `v24.4.1`. Git: `git version 2.45.1.windows.1`.
- Fixture: `src/app.js` (`eval(userInput)`), `src/leak.js` (five planted keys, one
  per family the Shared helper knows, each built at run time from parts and on a
  keyword line so gitleaks flags it), `package-lock.json` (lockfileVersion 3 pinning
  `node_modules/lodash@4.17.20`), `.gitignore`, `crlf.txt` (LF blob, CRLF
  working-tree bytes), plus untracked `secret.env` (in-place target, never copied
  to the snapshot). The split-index variant has `core.splitIndex=true` plus
  `git update-index --split-index` (verified: one `sharedindex.<sha>` file that the
  index points to, check 9b).

## Scanners

Portable binaries downloaded for the spike (not machine-installed; kept outside
the repo under `%TEMP%\opencode\ward-spike-tools\`, prepended to `PATH` for the
run; absolute paths resolved via `where`):

| Scanner | Binary | Version (PATH and absolute path agree) |
| --- | --- | --- |
| Opengrep | `opengrep.exe` 2.1.0 (`opengrep --version` prints `2.1.0`) | 2.1.0 |
| gitleaks | `gitleaks.exe` 8.30.1 (`gitleaks version` prints `8.30.1`) | 8.30.1 |
| OSV-Scanner | `osv-scanner.exe` (`osv-scanner --version` prints `osv-scanner version: 2.7.1`, `osv-scalibr version: 0.5.3`) | 2.7.1 |

Minimum versions (Requirement 3.5): the observed versions are the minimums —
Opengrep 2.1.0, gitleaks 8.30.1, OSV-Scanner 2.7.1 (all above the design floors
of 1.0.0 / 8.19.0 / 2.0.0).

To rerun: download the three Windows x64 releases (or newer), extract them, and
run `npx vitest run test/spike/warding-spike.test.ts` from `packages/engine`
with the tools on `PATH`, `HADES_WARDING_SPIKE=1`, and (for the check-5 with-DB
part) `OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY` pointing at a folder holding
`osv-scalibr/npm/all.zip` (downloaded from
`https://osv-vulnerabilities.storage.googleapis.com/npm/all.zip`, 223 MB; the
spike staging copy lives at `%TEMP%\opencode\ward-spike-osvdb\`).

## Exact arguments used (all flags accepted — check 8, no rejections)

Opengrep (snapshot; `--config` is mandatory, see check 2 note):

```
opengrep scan --config <rulePackDir> --json --output <out>/opengrep.json
  --disable-nosem --no-git-ignore --x-ignore-semgrepignore-files
  --timeout 10 --max-memory 2000 --max-target-bytes 2000000 --jobs <min(4, cpus)>
  --no-progress-bar -- <src>
```

gitleaks (snapshot and each in-place Secret file):

```
gitleaks dir --no-banner --no-color --log-level warn --redact=100 --exit-code 0
  --report-format json --report-path <out>/gitleaks-<n>.json
  --max-target-megabytes 2 --ignore-gitleaks-allow --gitleaks-ignore-path <snap>/empty
  --timeout <remaining T> -- <src | absolute secret file path>
```

OSV-Scanner (`online` default, `offline` with the flag):

```
osv-scanner scan source --recursive --no-ignore --format json [--offline] -- <src>
```

Environment (`runners/env.ts` list, pinned by this spike): kept from the source
environment (case-insensitive on Windows) — `PATH`, `PATHEXT`, `SYSTEMROOT`,
`SYSTEMDRIVE`, `WINDIR`, `COMSPEC`, `NUMBER_OF_PROCESSORS`,
`PROCESSOR_ARCHITECTURE`, `OS`, `LANG`, `SSL_CERT_FILE`, `SSL_CERT_DIR`.
Everything else (`HADES_*`, `GIT_*`, tokens, `GITLEAKS_*`, `SEMGREP_*`,
`OPENGREP_*`, `OSV_SCANNER_*`) dropped by construction. Redirected into
`<snap>`: `HOME`/`USERPROFILE` = `<snap>/home`, `APPDATA`,
`LOCALAPPDATA`, `XDG_*` under `<snap>/home`, `TMP`/`TEMP`/`TMPDIR` =
`<snap>/tmp`. Dead proxy (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, upper- and
lower-case = `http://127.0.0.1:9`, `NO_PROXY` empty) for gitleaks, Opengrep and
OSV offline; OSV online passes the user's own proxy through. OSV offline
database: `OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY` passed through when set, else
the documented default computed from the real environment
(`%LOCALAPPDATA%\osv-scanner` on this machine). `GIT_TRACE2_EVENT` pointed into
the snapshot for check 2.

## Checks

1. **Version from `PATH` and absolute path, no shell.** All three print a
   parseable version from the bare name and from the absolute path
   (`execFile`, argument arrays, no shell); both agree. Regex used: first
   `(\d+)\.(\d+)\.(\d+)`, leading `v` allowed.
2. **Writes only inside the snapshot; no git in the fixture repo.** All three
   (snapshot runs) plus the gitleaks in-place single-file run: no change
   outside the snapshot (fixture repo, its `.git`, `%USERPROFILE%\.opengrep`,
   `%USERPROFILE%\.semgrep`, `%LOCALAPPDATA%\osv-scanner`,
   `%USERPROFILE%\.cache`, `%APPDATA%\gitleaks`, top level of `%USERPROFILE%`,
   `%APPDATA%`, `%LOCALAPPDATA%`), no `fs.watch` events on the fixture repo,
   and no trace event naming the fixture repo (`GIT_TRACE2_EVENT` file never
   even created — no Scanner spawned git). **Pass, no stop.**
   - Opengrep only behaves this way WITH `--config <local pack>`: without it,
     `opengrep scan --json -- <src>` never finishes behind the dead proxy
     (120 s timeout hit; presumably registry/ruleset network attempts with
     retries). Never run Opengrep without `--config` (the design already
     requires it).
   - OSV ran in `online` mode with the user's proxy here (the default mode).
3. **JSON shape and exit codes.** All outputs parse into the Finding fields:
   - Opengrep: `{ results: [{ check_id, path, start.line/col/offset, end, extra: { severity, message, lines, metadata, fingerprint, ... } }], errors: [], paths, ... }`.
     Empty dir → exit 0, `results: []`. Problems → exit 0, 1 result.
     Bad flag → exit 2, `unknown option` on stderr.
   - **For task 6:** `check_id` is NOT the bare rule id. Opengrep 2.1.0
     namespaces it by the config file path with dots, e.g.
     `mp.hades-ward-spike-XXXXXX.local-rules.hades-spike.eval-call` (absolute
     path minus drive letter, separators → dots, plus the rule id). Machine-
     specific prefix, stable within one Warding. The parser must handle this.
   - gitleaks: JSON array of records. Empty dir → exit 0, `[]`. Problems →
     exit 0 (`--exit-code 0` confirmed: leaks found still exit 0), 5 records.
     Bad flag → exit 126 with usage text. Record fields observed:
     `RuleID, Description, StartLine, EndLine, StartColumn, EndColumn, Match,
     Secret, File, SymlinkFile, Commit, Entropy, Author, Email, Date, Message,
     Tags, Fingerprint`.
   - **For task 6:** there is NO `Line` field in gitleaks 8.30.1 output. The
     redacted snippet source is `Match` (holds the matched line with the
     secret replaced by `REDACTED`, e.g. `api_key = "REDACTED"`); `Secret` is
     `"REDACTED"`. The design's `Line`-based snippet must read `Match`
     instead (or carry no snippet). `Secret`/`Match` must still never be kept.
     Decision (2026-12-03): carry no snippet at all, on any file; a gitleaks
     Finding keeps only rule id, description, file and line range.
   - OSV: `{ results: [{ source: { path, type }, packages: [{ package: { name,
     version, ecosystem, purl }, groups: [{ ids, aliases, max_severity }],
     ... }] }] }`. Empty dir → exit 128 (nothingToScan). Vulns → exit 1.
     Bad flag → exit 127 (`flag provided but not defined`).
4. **gitleaks `--redact`.** Snapshot run over the five planted keys: 5
   findings (`aws-access-token`, `github-pat`, `generic-api-key`,
   `stripe-access-token`, `gcp-api-key`), and every planted value absent from
   stdout, stderr and the report. **Pass — redaction stop condition clear.**
   - Planted values that gitleaks 8.30.1 flags must be regex-shaped AND pass
     per-rule entropy thresholds (3–4): repeating-character values do NOT
     fire. The AWS docs example key `AKIAIOSFODNN7EXAMPLE` does NOT fire
     either — the `aws-access-token` rule allowlists `.*EXAMPLE$`. The
     default rule set has no `aws-access-key` id (renamed to
     `aws-access-token`: `(AKIA|ASIA|ABIA|ACCA|...)[A-Z2-7]{16}`, base32
     alphabet); `github-pat` needs `ghp_` + 36 chars; `gcp-api-key` needs
     `AIza` + 35 chars.
   - Single-file form is `gitleaks dir -- <file>`. `gitleaks detect --source
     <file>` misreads a file target as a git repo and fork/execs git on it —
     never use `detect` for in-place scans (check-2 relevant).
   - Beside-target `.gitleaks.toml` (allowlist), parent-dir `.gitleaks.toml`,
     and beside-target `.gitleaksignore` are all IGNORED for single-file
     `dir` scans (1 finding in every variant, with and without
     `--ignore-gitleaks-allow`): gitleaks loads no repo config unless
     `--config` is passed, and `--gitleaks-ignore-path <snap>/empty`
     overrides ignore-file discovery. **No in-place skip for scanner config
     is needed** (design Requirement-12 note resolved: keep passing the two
     flags as defence in depth, never pass `--config`).
5. **OSV offline.** Without a database: exit 127 with the recognisable
   `could not load db for npm ecosystem: unable to fetch OSV database: no
   offline version of the OSV database is available` (plus `Error during
   extraction`). With the staged database
   (`{dbdir}/osv-scalibr/npm/all.zip`, 223 MB) behind the dead proxy: exit 1
   with `Loaded npm local db from .../all.zip` and results IDENTICAL to the
   online run (same 4 lodash groups: GHSA-29mw-wpgm-hmr9, GHSA-35jh-r3h4-6jhm,
   GHSA-r5fr-rjxr-66jc, GHSA-xxjr-mmjv-4gpg). **Fully observed; not a stop.**
6. **Local rules only.** With `--config <local pack>`: exit 0 with and without
   the dead proxy, byte-identical output (1 finding). **Pass.**
7. **1-second timeout kills the process tree.** Workloads sized so every
   Scanner exceeds 1 s (10k eval+key files; 38 distinct lockfiles for OSV):
   all three hit the 1 s timeout and `tasklist` shows no Scanner process
   left (kill via `taskkill /pid /T /F`). **Pass — kill stop condition
   clear.** (Gitleaks scans 3k small files in ~0.9 s, so the big snapshot is
   deliberately 10k files.)
8. **Every flag accepted.** No `unknown flag/option` text from any Scanner:
   gitleaks exit 0, Opengrep exit 0, OSV exit 1 (findings — success). No
   design argument change needed. One warning recorded: Opengrep 2.1.0 prints
   `You're using one or more options starting with '--x-'. These options are
   not part of the opengrep API. They will change or will be removed without
   notice` for `--x-ignore-semgrepignore-files` — accepted today, unstable
   API. Task 6 keeps it (harmless while accepted; Hades never copies a
   `.semgrepignore` anyway).
9. **`git hash-object --path` on a CRLF checkout.** `ls-tree` blob
   `e5c5c5…09d4c6` == `hash-object --path=crlf.txt -- <abs>` on both the plain
   and split-index variants; working tree confirmed CRLF; `.git` byte-
   identical (split-index allowance unused); no `.lock` events. (Without
   `--path` from another folder also matched here; recorded, not relied upon.)

No stop condition (check 2, redaction part of check 4, check 7) failed for any
Scanner. Work on all three Scanners continues.

## Second pass: official release assets (checks 10 to 12, task 1.3)

Run 2026-12-02 with `HADES_WARDING_SPIKE=download` (same test file). It made one
unauthenticated GET of `https://api.github.com/repos/<repo>/releases/latest` per
Scanner, downloaded the checksum files, every Windows x64 asset and all six
gitleaks archives (to read their layout), and unpacked the Windows x64 copies into
a `hades-ward-spike-tools-*` folder in `%TEMP%` (Windows `tar.exe` for the spike;
the engine uses its own reader, task 14.3). That folder went first on `PATH`, then
checks 1 to 9 ran again with those copies: **11 of 11 passed, no stop condition**,
same results as the first pass. The tools folder was deleted at the end; no
`hades-ward-*` folder was left. No token was sent on any request.

Latest releases (all non-prerelease, each equal to the minimum above):
Opengrep `v2.1.0`, gitleaks `v8.30.1`, OSV-Scanner `v2.7.1`.

### Assets (Requirement 26.3 platforms)

URL form for all: `https://github.com/<repo>/releases/download/<tag>/<file>`.

**Opengrep** (`opengrep/opengrep`, tag `v2.1.0`). The release publishes **no
checksum file** (only cosign `.sig`/`.cert` files per asset). Following
Requirement 1.5.1, only the Windows x64 asset, which was downloaded and used on this
machine, was hashed locally; it equals GitHub's release digest. The other platforms
were not downloaded (raw binaries of 160 to 176 MB): their SHA-256 is GitHub's
release digest from the API and is labelled as not verified locally. Hades still
checks the pinned hash on every download (Requirement 26.4), so a wrong value would
refuse the download, never run a bad file.

| Platform | File | Kind | Size | SHA-256 | Source of hash |
| --- | --- | --- | --- | --- | --- |
| win32-x64 | `opengrep_windows_x86.zip` | zip | 44150190 | `de250811f7209619e4fdafff55e5f13cb24a70c9cb0ea86435c2c92393ea04ab` | hashed locally (downloaded and used here); equals GitHub's release digest |
| win32-arm64 | none | | | | not supported |
| linux-x64 | `opengrep_linux_x86` | raw | 161695104 | `d6a68a84c01a3d8ee933f60847decf1b4d0fd7791a26833b32b95922baf28974` | from GitHub's release digest, not verified locally |
| linux-arm64 | `opengrep_linux_aarch64` | raw | 165911416 | `3abfc87d66f208efd143a1b408d489af934cea7d9968ab1f37dca001f9886092` | from GitHub's release digest, not verified locally |
| darwin-x64 | `opengrep_osx_x86` | raw | 167123072 | `4009b6fa5c45e027835b54837eedf7aa5ea7d778c77a9f98f27cfbc463b2a0da` | from GitHub's release digest, not verified locally |
| darwin-arm64 | `opengrep_osx_arm64` | raw | 175536424 | `0beb60121c3f1702c0aee34c0a7ca02599902f16676f54e4a95f317838f19bdd` | from GitHub's release digest, not verified locally |

Windows zip layout (flat, no folder): `opengrep.exe` plus six DLLs that must stay
beside it: `libgcc_s_seh-1.dll`, `libgmp-10.dll`, `libpcre2-8-0.dll`,
`libstdc++-6.dll`, `libwinpthread-1.dll`, `libzstd-1.dll`. **No licence file in
the archive** (Opengrep is LGPL-2.1): the full text goes into
`THIRD_PARTY_LICENSES`, copied from
`https://raw.githubusercontent.com/opengrep/opengrep/v2.1.0/LICENSE` (Requirement 23.1.1,
task 18.2). Raw assets: the program is the file itself.

**gitleaks** (`gitleaks/gitleaks`, tag `v8.30.1`, checksum file
`gitleaks_8.30.1_checksums.txt`). The pinned SHA-256 of every platform comes from
the checksum file. The Windows x64 archive is the one downloaded and used here; its
local hash equals the checksum file and GitHub's release digest. During this pass
the other five archives (about 8 MB each) were also downloaded once, only to read
their layout. They were never run, and their local hashes also matched the checksum
file. The spike no longer downloads them (Requirement 1.5.1, as changed after this
pass).

| Platform | File | Kind | Size | SHA-256 |
| --- | --- | --- | --- | --- |
| win32-x64 | `gitleaks_8.30.1_windows_x64.zip` | zip | 8438883 | `d29144deff3a68aa93ced33dddf84b7fdc26070add4aa0f4513094c8332afc4e` |
| win32-arm64 | `gitleaks_8.30.1_windows_arm64.zip` | zip | 7701820 | `b95f5e4f5c425cedca7ee203d9afd29597e692c4924a12ed42f970537c72cc0f` |
| linux-x64 | `gitleaks_8.30.1_linux_x64.tar.gz` | tar.gz | 8230402 | `551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb` |
| linux-arm64 | `gitleaks_8.30.1_linux_arm64.tar.gz` | tar.gz | 7601421 | `e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080` |
| darwin-x64 | `gitleaks_8.30.1_darwin_x64.tar.gz` | tar.gz | 8359235 | `dfe101a4db2255fc85120ac7f3d25e4342c3c20cf749f2c20a18081af1952709` |
| darwin-arm64 | `gitleaks_8.30.1_darwin_arm64.tar.gz` | tar.gz | 7897593 | `b40ab0ae55c505963e365f271a8d3846efbc170aa17f2607f13df610a9aeb6a5` |

Layout (flat, every platform): `gitleaks.exe` (Windows) or `gitleaks`, `LICENSE`,
`README.md`. Kept: the program and `LICENSE`; no other file is needed beside it.

**OSV-Scanner** (`google/osv-scanner`, tag `v2.7.1`, checksum file
`osv-scanner_SHA256SUMS`). Every asset is a raw binary. The Windows x64 asset was
downloaded; its hash equals the checksum file and the API digest. The other hashes
come from the checksum file, and each equals the API digest.

| Platform | File | Kind | Size | SHA-256 |
| --- | --- | --- | --- | --- |
| win32-x64 | `osv-scanner_windows_amd64.exe` | raw | 59462656 | `7121dcf420aefbbf89a7f0050c4d3094e079ff93afd334dfc96f16b02ec85800` |
| win32-arm64 | `osv-scanner_windows_arm64.exe` | raw | 54770176 | `5f3998b55c9268f8468502bbcb60645038fd5b145ee5e685e6ae2a32e923afc7` |
| linux-x64 | `osv-scanner_linux_amd64` | raw | 58187936 | `fb7dab19a8bd9bbe5c3189f09d4b7ee1820c9553a23bac202648a56efd2f6ee8` |
| linux-arm64 | `osv-scanner_linux_arm64` | raw | 54198432 | `983d22fbad9724514e3fcc6acc83b5fa64c5ffa6b0d9f510028f22c1b223ff81` |
| darwin-x64 | `osv-scanner_darwin_amd64` | raw | 59352784 | `b8420d5485ba792626315f1bf9a5a2046e971d38eea75bf9090c38852dbc3b1b` |
| darwin-arm64 | `osv-scanner_darwin_arm64` | raw | 55745714 | `b22c02877a811c8f78956e8643efa554932b7378f590d13f8e97d4e9448a29f3` |

No licence file ships with the raw binaries (Apache-2.0): the full text goes into
`THIRD_PARTY_LICENSES`, copied from
`https://raw.githubusercontent.com/google/osv-scanner/v2.7.1/LICENSE` (Requirement 23.1.1,
task 18.2). gitleaks keeps its own `LICENSE` beside each Managed copy.

### Check 11: redirect hosts

Every download (`redirect: "manual"`, https only) went
`github.com` → `release-assets.githubusercontent.com` (one hop, then 200). No
other host appeared. `ALLOWED_DOWNLOAD_HOSTS` = `github.com`,
`release-assets.githubusercontent.com`. (`objects.githubusercontent.com`, named
in the design as possible, was not seen; it is not added.)

### Check 12: running from the tools folder

| Scanner | Program in folder | Version | First run | SmartScreen / Defender | `Zone.Identifier` |
| --- | --- | --- | --- | --- | --- |
| Opengrep | `opengrep.exe` (+ 6 DLLs) | 2.1.0 | 5.4 s | no block | absent |
| gitleaks | `gitleaks.exe` | 8.30.1 | 0.5 s | no block | absent |
| OSV-Scanner | `osv-scanner.exe` | 2.7.1 | 2.1 s | no block | absent |

All three ran through `execFile` (no shell) with an allowlisted environment and
exit 0. Files written by Node carry no Mark of the Web, so SmartScreen does not
apply to `execFile` runs. The longer first Opengrep run is most likely Defender's
first scan of the new files. Automatic download can go ahead for all three
Scanners.

### Fixture sanitising (second pass)

The recorded files now also replace the spike folder path, which held the user
name, with `__HADES_SPIKE_ROOT__` (and Opengrep's dotted `check_id` prefix with
`__HADES_SPIKE_ROOT_DOTTED__`). `saveRecorded` refuses to write a file that still
holds the user name. gitleaks's `Secret` and `Match` already read `REDACTED`
(`--redact=100`), so the gitleaks files hold no `__HADES_PLANTED_SECRET__`.

To rerun the second pass: `HADES_WARDING_SPIKE=download` (network needed), with
`OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY` set as above for the check-5 database part.

## Host check (check 13, task 1.4)

Run 2026-12-02.

- **Fixture:** `HADES_WARDING_SPIKE=host-prepare` created
  `%TEMP%\ward-spike-host-a267c606` (the prefix has no `hades-`, so the temp-leak
  guard ignores it). Two commits: `84b9b86 initial calculator`, then
  `72fe757 fix: make add return the sum` (changes only `src/calc.js`; the test
  file was committed in the first commit). `package.json` has
  `scripts.test = "node test.js"`; `test.js` waits 90 s, then checks
  `add(2, 3) === 5`. `npm test` was verified once on the fixture before the Kiro
  call: exit 0 after 92.6 s.
- **Kiro call:** one call in a Kiro chat in the `e:\Hades` workspace, where
  `.kiro/settings/mcp.json` starts the `hades` MCP server; the prompt was
  `Use Hades resurrect on %TEMP%\ward-spike-host-a267c606 with limit 1.` (the
  full path was passed in the call).
- **Result:** the call finished normally and Kiro returned its final summary, so
  Kiro did not cut it off. No LLM is configured, so the rules chose one fix.
  Report: `escaped 0`, `buried 1`, `lost 0`; the reverted file was `src/calc.js`
  from `72fe757 fix: make add return the sum`; the Summoning test run took
  91,579 ms and failed as expected (`add is broken`), and the baseline passed
  after its own 90 s wait. The exact wall-clock time of the whole Kiro call was
  not measured; the two test runs account for about 184 s. The report was saved
  under `%USERPROFILE%\.hades\<repo-id>\reports\` in the normal way.
- **Download wait:** 40 s (`DOWNLOAD_WAIT_MS = 40_000` for task 14.1). Kiro did
  not cut off a call of about 3 minutes, so the requirement's lower
  "measured limit minus 20 s" does not apply.
- **Cleanup:** `HADES_WARDING_SPIKE=host-cleanup` removed
  `ward-spike-host-a267c606`; no `ward-spike-host-*` or `hades-summon-*` folder
  is left in `%TEMP%`.

## Recorded fixtures

`packages/engine/test/fixtures/ward/recorded/` (every secret-looking value
replaced by `__HADES_PLANTED_SECRET__`, the spike folder path by
`__HADES_SPIKE_ROOT__`, and Opengrep's dotted path prefix by
`__HADES_SPIKE_ROOT_DOTTED__`; runner tests fill them in at run time;
verified: no planted value and no user name appears in any file; re-recorded on
the second pass with the downloaded copies):

| File | Content |
| --- | --- |
| `opengrep-findings.json` | check-3 findings run: 1 result, `extra.severity` ERROR |
| `opengrep-local-rules.json` | check-6 dead-proxy run (byte-identical to plain) |
| `gitleaks-findings.json` | check-3 snapshot report: 5 records, all five rule ids |
| `gitleaks-redact-report.json` | check-4 snapshot report (same 5, redacted) |
| `osv-findings.json` | check-3 online stdout: 1 result, 4 groups |
| `osv-offline.json` | check-5 offline stdout with staged DB: identical groups |
| `osv-offline-no-db.json` | check-5 stdout without DB (`results: []`) |

## Third run: Managed copies in `~/.hades/external-tools` (2026-12-03)

After `ward-check` downloaded the scanners into `%USERPROFILE%\.hades\external-tools\`,
checks 1 to 9 ran again with those copies (Opengrep 2.1.0, gitleaks 8.30.1,
OSV-Scanner 2.7.1), to find out why the Warding runs in `ward-check` failed.

- **Invocation:** `HADES_WARDING_SPIKE=1`, a temporary `HOME`/`USERPROFILE`/`APPDATA`/
  `LOCALAPPDATA`, and a temp bin folder first on `PATH` holding hard links named
  `opengrep.exe`, `gitleaks.exe` and `osv-scanner.exe` (the OSV-Scanner asset is
  `osv-scanner_windows_amd64.exe`; the spike finds scanners by bare name through `where`,
  so `HADES_OPENGREP_PATH`, `HADES_GITLEAKS_PATH` and `HADES_OSV_SCANNER_PATH` alone do
  not reach it). The temporary home keeps check 2's full listing of
  `%USERPROFILE%\.cache` small (the real one holds 32,825 files); the scanners still get
  the snapshot home from `scannerEnv`.
- **Result:** 10 passed, 3 skipped (the Host and download gates), no stop condition.
  Check 2 (writes only inside the snapshot, no git child): pass for all three. Check 4
  (`--redact`): pass; planted values absent from stdout, stderr and the report;
  single-file config behaviour unchanged. Check 5: offline without a DB fails
  recognisably (exit 127, `results: []`); no DB was staged, so the with-DB part did not
  run (not a stop condition). Check 6: local rules, plain and dead proxy, exit 0 and
  byte-identical (1 finding). Check 7: all three killed at 1 s, no Scanner process left.
  Check 8: every flag accepted; OSV exit 1 means findings (success).
- **Fixtures:** this run rewrote `opengrep-findings.json`, `opengrep-local-rules.json`,
  `gitleaks-findings.json`, `gitleaks-redact-report.json`, `osv-findings.json` and
  `osv-offline-no-db.json` from these copies; `osv-offline.json` is still the 2026-12-02
  recording with the staged DB. Secret-looking values remain replaced by the
  placeholders; gitleaks's own `Secret`/`Match` fields are `REDACTED`.
- **The two `ward-check` failures were not Scanner failures**, and the spike's own rule
  pack does not cover them, so the spike passed before and after:
  1. Opengrep exited 7 because `rules/opengrep/javascript/spawn-shell.yaml` held three
     plain YAML scalars containing `: ` (`spawn(..., { shell: true, ... }, ...)` and the
     two siblings). All three are now quoted; `opengrep scan --test` on the whole Hades
     rule pack passes (20 rules), and `rules-static.test.ts` now rejects an unquoted
     `: ` in a `pattern:` value.
  2. OSV-Scanner exits 1 when it finds vulnerabilities. `runScanner` recorded every
     non-zero exit as `spawnError`, so `runScanners` reported OSV as `failed` before it
     looked at the exit code. `runScanner` now sets `spawnError` only when the program
     could not be spawned or was killed; `runners-exec.test.ts` covers a child that
     exits 1 with JSON on stdout.
- **Minimum version:** Opengrep 2.1.0 (the version run here) is already the
  `MIN_VERSIONS.opengrep` value in `src/runners/detect.ts`; no change was needed.
