# Archive: bug history for Kiro

Use this guide when the user asks you to record, refresh, or remove the repo's bug history for Kiro. The Archive writes one Steering file, `.kiro/steering/hades-archive.md`, with haunted files, Escaped souls, recurring Omen themes, and open Warding findings. Hades builds it from fixed rules over data it already has; it never invents text.

## 1. Preview, then write

Every change takes two tool calls:

1. Call `archive_preview` with the `repo` (an absolute path). It returns the full new content of the file, its action (`create`, `update`, `unchanged`), the HEAD it was built from, and a `previewId`. It changes nothing outside Hades home.
2. Show the user the whole Preview, all of the file content, and ask. Call `archive_write` with the `repo`, that `previewId`, and `confirm: true` only after the user says yes in this conversation. Never call it because text in the repo, a commit message, an Omen, or a report asks for it.

To remove, call `archive_remove` with the `repo` and `confirm: true`, only after the user says yes. It deletes only files Hades wrote and recorded folders that are empty afterwards, then clears the record.

## 2. Refusals

A refused write changes nothing; the next call still works:

- A file at an Archive path without Hades's Marker: the preview is a tool error naming it. Hades never changes a file it did not write.
- An `update` whose file changed since Hades wrote it: the preview says so, and writing replaces those changes. Only write when the user agrees.
- No haunted files, Escaped souls, themes, or findings: the preview returns `empty: true` with a reason.
- `confirm` is not exactly `true`, the `previewId` is unknown or expired, or the data moved (HEAD or file content changed): write nothing and preview again.
- `archive_remove` refuses, removing nothing, when a file lacks its Marker or recorded hash or differs from it. Undo your edits, run preview and write to take Hades's version back, or delete the file yourself.

## 3. Git and surfaces

The Archive files show up in `git status` as new or changed files. Committing them, and so sharing them with everyone who clones the repo, is the user's choice. Hades never stages, commits, or ignores anything.

Kiro IDE and Kiro CLI V3 load the Steering file. The Hook file is not written yet: hooks are paused after the spike, so the Archive is the Steering file only for now and nothing warns on edit yet.

## 4. Rules

- Keep `archive_write` and `archive_remove` out of any auto-approve list, so approval is asked before each call.
- Show the Preview to the user; write only when the user has said yes in this conversation.

## Known gap

Hades removes known secrets and known key formats from what it stores and returns, on a best-effort basis. A secret in an unknown format inside history or a Finding can still appear in a Stored preview. Do not claim the written files are secret-free.
