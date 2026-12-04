# Spike results: Kiro hooks and steering (task 1.4)

## Environment

- Kiro IDE 1.6.32
- Kiro CLI 3.8.1 (version only; CLI loading was not exercised in this spike)
- Spike folder: trusted
- Spike repo: throwaway repo from `scripts/archive-spike.ts` (task 1.1): `src/spike_a.js`
  (named by the hooks), `src/spike_b.js` (named by no hook), steering file
  `.kiro/steering/hades-archive.md` (`inclusion: fileMatch`, pattern on one file), hook file
  `.kiro/hooks/hades-archive.json` (v1, three hooks each with
  `"description": "hades-archive:v1 hook"`: (a) Pre Tool Use, matcher `write`, `node -e`;
  (b) File Save, matcher on the file path, `echo`; (c) File Save, matcher on the file path,
  `node -e`).

## What was done

1. Agent edit of `src/spike_a.js` (twice, one prompt per call).
2. User edit of `src/spike_a.js` saved in the editor with Ctrl+S (no prompt).
3. A test hook whose command writes `HOOK-FIRED.txt` (file-creation probe for any firing).
4. A hook created with Kiro's own hook UI (File Saved, Run Command), saved by Kiro as
   `.kiro/hooks/spike-ui-hook.json`.
5. Kiro settings search for "hook".

## Results per Requirement 1.1

- **1.1.1 (which trigger fires: Pre Tool Use `write` on agent edit; File Save on agent/user save):**
  NO HOOK FIRED. Both agent edits of `src/spike_a.js` and the user Ctrl+S save produced no
  hook card in chat, the agent never mentioned a warning, and `HOOK-FIRED.txt` was never
  created. The UI-created File Save hook also never fired.
- **1.1.2 (event JSON on stdin; path form, relative/absolute, `/` vs `\`):** could not be
  determined — no hook ran, so no event JSON was observed.
- **1.1.3 (which shell; `echo` and `node -e` both run; sample warning with every safe-set
  character prints unchanged):** could not be determined — no hook command produced output to
  compare character for character.
- **1.1.4 (stdout on exit 0 reaches agent context; what the user sees):** could not be
  determined — nothing was printed, no card appeared.
- **1.1.5 (`description` Marker accepted; unknown top-level field rejected):** the
  `description` field was present on all spike hooks and Kiro kept/saved the files (including
  its own UI-saved file in the same format), so the field is at least tolerated as file
  content. Whether Kiro loads it as a live hook, and the unknown-top-level-field check, could
  not be determined — the unknown-field edit was not exercised/reported and nothing fired.
- **1.1.6 (steering `fileMatch` file loaded when a listed path is edited):** no observation
  reported (the spike steering file asks for a `HADES-SPIKE-STEERING-LOADED` signal line; none
  was reported).

## Other observations

- **Hook format is right.** The UI-created hook (`.kiro/hooks/spike-ui-hook.json`) uses the
  same v1 JSON format as `scripts/archive-spike.ts` output. So the format is not the problem;
  something else stops hooks running (cause not determined: no setting, enablement, or
  version behaviour identified).
- **Kiro settings have no hook setting.** Searching settings for "hook" returns only Git and
  Terminal hits.

## Choice for Requirement 10 (rule of 10.1)

- No trigger was shown to warn before the edit (Pre Tool Use), and File Save showed no warning
  right after the edit either. Per Requirement 1.4, this meets the STOP condition.
- **STOP work on task 4.2 (`src/archive/hook.ts`) until the user decides.** Other tasks continue.
- The Requirement 10.5 safe-set print check (1.1.3) could not be performed — no output exists.
- **Docs:** no update to the Requirement 10.7 surface table in `requirements.md` or the hook
  example in `design.md` — the UI-saved file confirms the v1 format already documented there.

## Cleanup

- Spike repo `C:\Users\satya\AppData\Local\Temp\hades-archive-spike-S470ju`: deleted.
- Recheck in the real-repo check (task 17.1): after a Kiro restart, recheck that the
  steering file loads and the hook fires when editing a Risky file named in the Hook file.
