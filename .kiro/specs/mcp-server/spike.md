# Spike results: MCP Server (task 1)

Record for task 1.5. Covers Requirement 1.1–1.3 checks, per-Host limits,
env expansion, path resolution, and the background-mode gate (Requirement 1.6).
Task 17 consequences noted; no code or registration changed here.

## 1. Versions

| Piece | Version | Source |
| --- | --- | --- |
| Node | v24.4.1 | `node --version` |
| npm | 11.4.2 | `npm --version` |
| `@modelcontextprotocol/sdk` | 1.32.2 | `npm list --workspace=@hades/mcp-server` + `package-lock.json` (`node_modules/@modelcontextprotocol/sdk`) |
| `zod` | 4.6.7 | `npm list --workspace=@hades/mcp-server` (deduped via `zod-to-json-schema`) |
| Kiro CLI | 3.6.0 (V3 session, model Claude Haiku 5.5) | `kiro-cli --version` |
| Kiro IDE | 1.5.49 (user setup; model Claude Haiku 5.5), VS Code base 1.145.0, Kiro Agent 0.66.123-hotfix.2, Electron 44.11.4 | user setup |
| Windows | 10.0.26300 x64 | user setup |
| Vitest (spike runner) | 4.1.12 | `vitest run` output header |

No secret or probe variable values are recorded anywhere in this file
(statuses only, per the probe design).

## 2. Import paths (task 1.2, confirmed working)

From `packages/mcp-server/test/spike/sdk.test.ts` (all resolve, test file passes):

- `@modelcontextprotocol/sdk/server/mcp.js` (`McpServer`)
- `@modelcontextprotocol/sdk/server/stdio.js` (`StdioServerTransport`, referenced only, never constructed in-process)
- `@modelcontextprotocol/sdk/inMemory.js` (`InMemoryTransport.createLinkedPair()`)
- `@modelcontextprotocol/sdk/client/index.js` (`Client`)
- `zod` (`z.strictObject`, `z.object`)

## 3. Part A — SDK in-process checks (task 1.2, own run)

Run: `npm test --workspace=@hades/mcp-server` on 2026-11-27.
Result: **1 file, 5 tests, all passed** (`Test Files 1 passed (1)`, `Tests 5 passed (5)`).

| Check | How (in `test/spike/sdk.test.ts`) | Result |
| --- | --- | --- |
| Import paths resolve | `typeof` on `McpServer`, `StdioServerTransport`, `InMemoryTransport.createLinkedPair`, `Client` | Pass |
| Strict zod object as `inputSchema` | `registerTool` with `z.strictObject({ word: z.string() })` | Pass |
| Unknown field rejected, engine not called | Call with extra field; expect `isError: true`; handler call count stays 1 (SDK input validation becomes a tool error) | Pass |
| `outputSchema` + `structuredContent` | `z.object({ echoed: z.string() })`; client reads `result.structuredContent` equal to `{ echoed: "hello" }` | Pass |
| Progress received via `onprogress` | Tool sends 3 `notifications/progress` via `extra.sendNotification` for `extra._meta?.progressToken`; client `callTool(..., { onprogress })` sees `[{progress 1..3, total 3}]` | Pass |
| Client abort fires `extra.signal` | `AbortController` on `client.callTool`; handler waits on `extra.signal`; client call rejects, handler observes `aborted === true` | Pass |
| `resetTimeoutOnProgress` (client-side mechanism Hosts may or may not use) | 3 s tool, progress every 500 ms, client `timeout: 1000`: without reset → rejects; with `resetTimeoutOnProgress: true` + `onprogress` → succeeds with `structuredContent { done: true }` | Pass (both halves) |

No check in 1.2 failed, so there was no STOP condition (Requirement 1.5).

## 4. Part B — Host runs (task 1.4, user-run)

### 4.1 Kiro docs consulted

- `https://kiro.dev/docs/mcp/` — MCP overview; local (stdio) servers supported in IDE and CLI; workspace config at `.kiro/settings/mcp.json`.
- `https://kiro.dev/docs/mcp/configuration/` — config file structure (`command`, `args`, `env`, `disabled`, `autoApprove`, `disabledTools`); env reference syntax `"${VARIABLE_NAME}"`; `timeout` / `timeoutMs` documented as the **connection** timeout for Kiro CLI (V2 `timeout`/`timeoutMs`, V3 `timeoutMs` since 3.4.0), **not** a tool-call time limit; no documented tool-call time limit and no documented "progress resets the limit" setting found.

### 4.2 Probe registration used

Temporary entry in the project `.kiro/settings/mcp.json` (removed after the runs, see §7):

```json
{
  "mcpServers": {
    "hades-probe": {
      "command": "node",
      "args": ["packages/mcp-server/spike/host-probe.mjs"],
      "env": {
        "HADES_PROBE_VAR": "${HADES_PROBE_VAR}",
        "HADES_PROBE_UNSET": "${HADES_PROBE_UNSET}"
      }
    }
  }
}
```

Probe: `packages/mcp-server/spike/host-probe.mjs` (plain JS, not shipped).
`probe_wait({ seconds, progress })` waits `seconds`, sends one progress
notification per 10 s when `progress` is true **and** a `progressToken` is
present, logs start/tick/finish with timestamps to stderr and appends them to
`E:/Hades-spike/probe.log` (statuses and timings only, never values).
`probe_env()` returns only `expanded | literal | empty | missing` (never values)
for `HADES_PROBE_VAR`, `HADES_PROBE_UNSET`, `HADES_PROBE_INHERIT`.
`HADES_PROBE_INHERIT` was set in the parent shell only (not listed in `env`).

Timings below come from the probe's stderr log where available, not from the
Host AI's reply, per the task. CLI runs predate the `probe.log` logging, so
only user-reported Host timings exist for the CLI; IDE runs have both.

### 4.3 Kiro CLI (V3, Claude Haiku 5.5) — user-reported

| Call | Result (user-reported) |
| --- | --- |
| `probe_wait` 150 s, `progress: true` | Finished, 150.6 s, 0 progress ticks, `aborted=false` |
| `probe_wait` 150 s, `progress: false` | Finished, 150.4 s, 0 ticks, `aborted=false` |
| `probe_env` | `HADES_PROBE_VAR`: expanded; `HADES_PROBE_UNSET`: literal; `HADES_PROBE_INHERIT`: expanded (statuses only) |
| `probe_wait` 600 s, `progress: true` | Finished, 600.3 s, 0 ticks, `aborted=false` |

Notes: `hades-probe` loaded from the project `.kiro/settings/mcp.json` with
the relative `args` path. Tools are loaded lazily: the first `probe_env` call
failed with "not loaded yet", then the Host loaded it and the retry succeeded.

### 4.4 Kiro IDE (Claude Haiku 5.5) — user-reported + probe log

Probe log: `E:/Hades-spike/probe.log` (IDE runs only; CLI runs predate the logging):

```
[hades-probe] 2026-11-27T13:21:52.401Z ready (pid 32452)
[hades-probe] 2026-11-27T13:21:53.399Z ready (pid 6084)
[hades-probe] 2026-11-27T13:22:46.832Z probe_wait start seconds=150 progress=true token=undefined
[hades-probe] 2026-11-27T13:25:17.244Z probe_wait finish seconds=150 ticks=0 aborted=false
[hades-probe] 2026-11-27T13:35:52.138Z probe_wait start seconds=150 progress=false token=undefined
[hades-probe] 2026-11-27T13:38:22.533Z probe_wait finish seconds=150 ticks=0 aborted=false
[hades-probe] 2026-11-27T13:49:56.150Z probe_env HADES_PROBE_VAR=expanded HADES_PROBE_UNSET=literal HADES_PROBE_INHERIT=expanded
[hades-probe] 2026-11-27T13:50:32.169Z probe_wait start seconds=600 progress=true token=undefined
[hades-probe] 2026-11-27T14:00:32.757Z probe_wait finish seconds=600 ticks=0 aborted=false
```

| Call | Probe-measured (stderr/log) | Host-reported (user) |
| --- | --- | --- |
| `probe_wait` 150 s, `progress: true` | 150.4 s (13:22:46.832Z → 13:25:17.244Z), 0 ticks, `aborted=false`, `token=undefined` | Finished, ~2m40s, 0 ticks, `aborted=false` |
| `probe_wait` 150 s, `progress: false` | 150.4 s (13:35:52.138Z → 13:38:22.533Z), 0 ticks, `aborted=false` | Finished, ~2m37s, 0 ticks, `aborted=false` |
| `probe_env` | `HADES_PROBE_VAR=expanded HADES_PROBE_UNSET=literal HADES_PROBE_INHERIT=expanded` (13:49:56.150Z, statuses only) | Same statuses |
| `probe_wait` 600 s, `progress: true` | 600.6 s (13:50:32.169Z → 14:00:32.757Z), 0 ticks, `aborted=false`, `token=undefined` | Finished, ~10m7s, 0 ticks, `aborted=false` |

Host-reported durations include Host overhead; probe-measured durations are the
tool runtimes. Both agree: every call ran to completion.

### 4.5 Per-Host summary (task 1.5)

| Question | Kiro CLI | Kiro IDE |
| --- | --- | --- |
| Tool-call limit observed? | No — 150 s (×2) and 600 s calls all finished, `aborted=false` | No — 150 s (×2) and 600 s calls all finished, `aborted=false` |
| Setting that controls the limit | None found. Docs name only `timeout`/`timeoutMs` (connection timeout), no tool-call limit setting | None found (same docs; no IDE tool-call limit setting) |
| Does progress reset a limit? | Not applicable — no limit hit; neither Host sent a `progressToken` (`token=undefined`, 0 ticks delivered in all `progress: true` runs), so there was nothing for progress to reset | Same — `token=undefined`, 0 ticks delivered; nothing to reset |
| Env syntax expanded | Yes — `${VAR}` expanded when set (`HADES_PROBE_VAR`: expanded) | Yes — `${VAR}` expanded when set |
| Behaviour for unset references | Arrives as literal text (`HADES_PROBE_UNSET`: literal, i.e. still `${...}`-shaped) — hence `cleanEnv` stays needed | Same — literal |
| Parent environment inherited? | Yes (`HADES_PROBE_INHERIT`: expanded although not listed in `env`) | Yes (same) |
| Relative `args` path resolved? | Yes — `hades-probe` loaded from the project `.kiro/settings/mcp.json` with `args: ["packages/mcp-server/spike/host-probe.mjs"]` | Yes — resolved from the workspace root |

Lazy loading observed on the CLI (first `probe_env` failed with "not loaded
yet", retry after the Host loaded it succeeded). Not a limit; recorded for
task 14/15 awareness.

## 5. Registration consequences (for task 14)

- Drop the `env` block from the `hades` entry: the parent environment is
  inherited by both Hosts (`HADES_PROBE_INHERIT` expanded), so no `env`
  mapping is needed and there is nothing to expand.
- Keep `cleanEnv` in the server (`src/env.ts` per the design): unset `${VAR}`
  references arrive as literal text, which would otherwise count as
  "LLM configured".
- Relative `args` path works in both Hosts
  (`packages/mcp-server/dist/index.js` from the workspace root), so task 14
  keeps the relative form.

## 6. Gate decision: background mode = SKIP

**Background mode = skip.** No Host stopped a tool call: the longest calls
(600 s with `progress: true`) finished on both Kiro CLI (600.3 s
Host-measured) and Kiro IDE (600.6 s probe-measured, ~10m7s Host-measured)
with `aborted=false`. Neither Host sends a `progressToken`, so the
"progress resets the limit" question is moot — there is no observed limit for
progress to reset. Per Requirement 1.6 and the design (§Spike Part B), that is
the SKIP condition. Task 17 will be marked skipped with this reason, and no
`HADES_MCP_WAIT_MS` value is set.

## 7. Cleanup (task 1.4)

The temporary `hades-probe` entry was removed from the root
`.kiro/settings/mcp.json` after the runs; the file now holds an empty
`mcpServers` object until task 14 adds the real `hades` entry.

## 8. Abort-cleanup race

### 3.1 Verification: 10 full engine-suite runs on Windows (2026-11-27)

Command per run: `npm test --workspace=@hades/engine` (vitest run, 58 files).
After each run: `hades-summon-*` folders in `%TEMP%`
(`C:\Users\satya\AppData\Local\Temp`) and new `hades-test-repo-*` fixture dirs
vs the pre-run baseline.

Baseline before run 1: 0 `hades-summon-*` folders. 288 `hades-test-repo-*`
dirs already present from earlier owner activity; all 288 checked with
`git worktree list --porcelain` and none contained a `hades-summon-` worktree
entry. Fixture repos are per-test temp dirs removed by `afterEach` cleanup,
so any repo surviving a full run would be a leftover; none did.

| Run | Suite result | Vitest duration | `hades-summon-*` after | New fixture repos after | Stale worktree entries |
| --- | --- | --- | --- | --- | --- |
| 1 | 58 files, 455 tests passed | 450.8 s | 0 | 0 (288 total, unchanged) | none (re-checked spot set: 0 of 288 with summon entries) |
| 2 | 58 files, 455 tests passed | 433.6 s | 0 | 0 (288 total, unchanged) | none |
| 3 | 58 files, 455 tests passed | 413.8 s | 0 | 0 (288 total, unchanged) | none |
| 4 | 58 files, 455 tests passed | 457.4 s | 0 | 0 (288 total, unchanged) | none |
| 5 | 58 files, 455 tests passed | 450.0 s | 0 | 0 (288 total, unchanged) | none |
| 6 | 58 files, 455 tests passed | 447.2 s | 0 | 0 (288 total, unchanged) | none |
| 7 | 58 files, 455 tests passed | 484.7 s | 0 | 0 (288 total, unchanged) | none |
| 8 | 58 files, 455 tests passed | 472.3 s | 0 | 0 (288 total, unchanged) | none |
| 9 | 58 files, 455 tests passed | 430.1 s | 0 | 0 (288 total, unchanged) | none |
| 10 | 58 files, 455 tests passed | 409.0 s | 0 | 0 (288 total, unchanged) | none |

No run left a `hades-summon-*` folder, no new fixture repo survived, and no
abort test failed in any run. The race is gone.

### 3.2 Fix (only if 3.1 found a leftover)

Not needed: no leftover in 10 full-suite runs.

### 3.3 Regression test

`packages/engine/test/abort.test.ts`: new test "abort at each summon phase
under CPU load, repeated HADES_PROPERTY_RUNS times" — aborts `summonOne` (a)
mid-test-run, (b) mid-install and (c) right after worktree creation while
`os.cpus()` busy-loop workers saturate the CPUs in parallel; every iteration
must reject with `HadesAbortError`, return the repo to 1 worktree and leave
temp unchanged. Helpers `startCpuLoad` / `abortOnce` / `waitForSecondWorktree`
plus `parsePropertyRuns` / `parsePropertyTimeoutMs` imports; per-test timeout
from `HADES_PROPERTY_TIMEOUT_MS`.

Results (2026-11-27):
- `npx vitest run test/abort.test.ts`: 8 passed (7 existing + 1 new), 148.3 s;
  `tsc --noEmit` clean; 0 `hades-summon-*` leftovers after.
- Full engine suite with the new test: 58 files, 456 tests passed, 540.3 s;
  0 leftovers after.
- `npm run test:props:full` (RUNS=20): 1 file, 5 tests passed, 249.4 s;
  0 leftovers after.
