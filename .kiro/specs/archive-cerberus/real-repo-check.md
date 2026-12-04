# Archive and Cerberus real-repo check

## Versions and identifiers

- dayjs HEAD (clone source for the Archive check): `d3e43be0489ff1d010aca42b3115b6059215ed60`.
- Throwaway clone commit (finish phase): `71ae5e43ff2f2ac716ab61c94105d142c8c544c5`.
- Test repo `E:\demo\hades-test`, pull request #1, head `465b92105933ffe1a6f2307d13129dc91664dfdd` at preview/post time.
- Cerberus review id: `6186826471`.
- Token variable: `HADES_GITHUB_WRITE_TOKEN` (value never recorded).

## Archive check, write phase (`archive-check-write.txt`)

- `archive_preview` on the clone: 1 file, HEAD `d3e43be`, action `create`, path `.kiro/steering/hades-archive.md`, with the git note and the surfaces note.
- `archive_write` with `confirm: true` wrote the file.
- Comparison after write: exactly `git status changed` plus `worktree file added: .kiro/steering/hades-archive.md` — nothing else.
- `E:\demo\dayjs`: UNCHANGED. Failures: 0.
- Hook observation skipped: hooks are paused after the spike, so this check covers the Steering-file-only flow.

## Archive check, finish phase (`archive-check-finish.txt`)

- One new commit in the clone; `archive_preview` after it: 1 file, action `update`; `archive_write` after it: wrote the file.
- Clone reset to the recorded HEAD; `archive_remove` with `confirm: true` removed the Steering file.
- Comparison after remove: exactly `git status changed` plus `worktree file removed: .kiro/steering/hades-archive.md` — nothing else.
- Clone folder deleted: yes.
- The script's own cleanup step then failed with `ENOENT: realpath` on the already-deleted clone path (script ordering: it canonicalised the clone after deleting it — not a Hades failure). Failures: 1, script-side only.
- `E:\demo\dayjs`: UNCHANGED.

## Cerberus check, post phase (`cerberus-check-post.txt`)

- `judge` on pull request #1: 1 file, +7 −2, one page, judgmentId `j-01a24074d4cf-3767efa27415749e`.
- `submit_omens`: 6 accepted, 0 rejected (critical 1, warning 2, nitpick 3, summary stored).
- `cerberus_preview`: 6 inline comments on `src/math.js`, 0 in the body.
- `cerberus_post` with `confirm: true`: posted review `6186826471`, 6 inline, 0 in body, no warnings.
- Review: https://github.com/Satyamkryo/hades-test/pull/1#pullrequestreview-6186826471
- `cerberus_preview` again: `empty` (all 6 skipped as already posted), as expected.
- `cerberus_post` with the old `previewId`: refused ("new comments from Hades since the preview; preview again"), as expected.
- Failures: 0. The post phase prints the judgmentId for the stale phase.

## Cerberus check, stale phase (`cerberus-check-stale-2.txt`)

- Ran after a new commit was pushed, reusing the post-phase judgmentId (the stale-phase script was fixed to take it as `stale <repo> <number> <judgmentId>` instead of judging again, which would have produced a fresh Judgment with no verdict).
- `cerberus_preview` refused: "the pull request has new commits since the Judgment; judge it again" — the staleness refusal, as expected.
- Failures: 0.

## Open user observations (to fill)

- IDE: the Steering file loads in the clone with its expected sections (write-phase clone).
- GitHub: the posted review shows one `COMMENT` review, the Omens on their lines (or in the body), with no mention or issue link created.
