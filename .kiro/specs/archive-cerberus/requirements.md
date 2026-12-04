# Requirements Document

## Introduction

This document specifies two features that write, and only after the user confirms:

1. **The Archive** writes two files inside the Repo: a steering file that tells Kiro the
   Repo's bug history, and a Kiro hook that warns when a risky file is edited.
2. **Cerberus** posts a Judgment verdict to GitHub (github.com and GitHub Enterprise Server)
   as a pull request review.

Both follow one pattern: a preview tool returns exactly what would be written or posted, with
a `previewId`; a write tool writes or posts that content only with `confirm: true` and the
same `previewId`. Both put a hidden marker on everything they write, so Hades only ever
updates or removes its own output.

Design principle, as in Judgment and Warding: **the host AI is the brain.** Neither feature
makes an LLM call. The Archive's content is built by fixed rules from data Hades already has
(haunted files, Underworld reports, verdicts, Warding reports). Cerberus posts Omens the Host AI
already wrote and Hades already checked.

These are the first Hades features that change something outside Hades home: the Archive
writes two files in the Repo, and Cerberus writes to a git host. Every other Hades feature
keeps its rule that the Repo is never changed.

### Spec format

Only the core is required and built in full. Items under Requirement 25 (Optional) become
optional `*` tasks. In `tasks.md`, each core task has exactly one required test, its main
success path, with no optional edge-case test subtasks and no extra property tests. The only
other required tests are the safety tests of Requirement 23 ("Always required"). There is one
required checkpoint, right before the real-repo checks.

### Reused pieces

| Piece | Location | Used for |
| --- | --- | --- |
| `validateRepo`, `canonicalRoot` | `engine:src/repo/validate.ts` | the `repo` input, slot keys |
| `runGit`, `reviewGit` | `engine:src/git/exec.ts`, `src/review/git-read.ts` | HEAD, commit dates, the origin remote |
| `existingCommits` | `engine:src/git/verify-shas.ts` | every SHA written or posted |
| `rankHaunted` | `engine:src/haunted/rank-haunted.ts` | haunted files, fixes, reverts |
| `readEscapedSouls`, `findNewestReport` | `engine:src/haunted/escaped.ts`, `src/report/store.ts` | Escaped souls from the latest Underworld report |
| verdict store, `findNewestVerdict`, `verdictSchema`, Omen ids | `engine:src/review/verdict-store.ts`, `omen-schema.ts` | Omen themes; the verdict Cerberus posts |
| `findBriefById` pattern | `engine:src/review/brief-store.ts` | finding a verdict by `judgmentId` alone |
| `deriveAgentPrompt` (`agentPrompt`), `escapedSoul` | `engine:src/review/derive.ts` | the "Prompt for AI agent" block and Escaped soul badge in comments |
| diff parser | `engine:src/review/diff-parse.ts` | parsing GitHub's file patches for line placement |
| Warding report store | `engine:src/ward/report-store.ts` | open Warding findings |
| `readRemoteTarget`, `parseRemote`, host config, redirect rule | `engine:src/hosts/` | the Repo's own Remote target; API bases; same-origin redirects |
| `makeSecretFileMatcher` | `engine:src/classify/files.ts` | Secret files never listed |
| Shared redaction helper (`makeSecretRedactor`) | `engine:src/secrets/` | every written file and posted text |
| `repoFolder`, `defaultHadesHome` | `engine:src/home/layout.ts` | stored previews |
| `writeAtomic` pattern | `engine:src/review/verdict-store.ts` | atomic writes |
| `defineTool`, `mapError`, `BusyError`, `ServerDeps` | `mcp-server:src/tool-kit.ts` | the five new tools |
| `JudgmentSlots` pattern | `mcp-server:src/judgment-slot.ts` | the Archive and Cerberus slots |
| `RESULT_MAX_BYTES`, `jsonBytes` | `mcp-server:src/budget.ts` | the Output budget |
| `UNTRUSTED_LABEL`, `quote()` | `mcp-server:src/summary/untrusted.ts` | Readable summaries |
| `redactDeep`, `cleanEnv`, `secrets` | `mcp-server:src/redact.ts`, `src/env.ts` | tool results; the new write tokens |
| `INSTRUCTIONS`, `GUIDES`, `readGuide` | `mcp-server:src/instructions.ts`, `src/guides.ts` | Server instructions, the two new guides |

### Engine changes outside the new folders

Kept as small as possible, each with its own unit test inside the task that needs it:

1. The verdict schema gains an optional `pullRequest` section for `pr` Targets: host,
   project, number, link, base and head SHAs (Requirement 14). Verdicts written before this
   spec still read; they have no such section.
2. A `findVerdictById(hadesHome, judgmentId)` helper, built like `findBriefById`.
3. The Shared redaction helper's list of known secrets, the Server's watched variables, and
   the environment cleaning for git child processes and Summoning commands gain
   `HADES_GITHUB_WRITE_TOKEN` and `HADES_GITHUB_ENTERPRISE_WRITE_TOKEN` (Requirement 18).

## Glossary

- **Repo**, **Repo root**, **Repo folder**, **Hades home**, **Host**, **Host AI**, **Tool**,
  **Readable summary**, **Output budget**, **Secret**, **Secret file**, **Source**, **Echo**,
  **Escaped soul**, **Git host**, **Remote target**, **Host mode**, **Host token**,
  **Judgment**, **Target**, **Base side**, **New side**, **Stored brief**, **judgmentId**,
  **Omen**, **Evidence ref**, **Verdict**, **Finding**, **Warding report**,
  **Shared redaction helper**: as in the mcp-server, git-hosts, judgment and warding specs.
- **Write**: anything this spec creates, changes or removes outside Hades home: an Archive
  file, or a pull request review.
- **Preview**: the exact content of one Write, returned by a preview Tool and saved as a
  Stored preview.
- **previewId**: the id of one Preview, made from a hash of its content (Requirement 3).
- **Stored preview**: a Preview saved under `<Repo folder>/previews/`.
- **Marker**: the hidden text Hades puts in everything it writes (Requirement 4).
- **The Archive**: the two Archive files together.
- **Archive files**: the **Steering file** `.kiro/steering/hades-archive.md` and the **Hook
  file** `.kiro/hooks/hades-archive.json`, both relative to the Repo root.
- **Risky file**: a file the Archive warns about: a haunted file (haunted score above 0) in
  the Archive's list, or a file with an Escaped soul.
- **Cerberus review**: one pull request review that Cerberus posts.
- **Write token**: `HADES_GITHUB_WRITE_TOKEN` for github.com,
  `HADES_GITHUB_ENTERPRISE_WRITE_TOKEN` for the Enterprise host. **Read token** is the
  existing Host token.
- **GitHub hunk**: a hunk of GitHub's own patch for a pull request file, read at post time.
- **Placed Omen**: an Omen posted as an inline review comment. **Body Omen**: an Omen listed in
  the review body because it cannot be placed inline.

## Requirements

### Requirement 1: Spike for Kiro hooks and steering

**User Story:** As a Hades developer, I want the Kiro behaviour the Archive relies on checked
first, so the hook actually warns and does nothing else.

#### Acceptance Criteria

1. THE first implementation task SHALL check, on the development machine (Windows), on a
   throwaway repo in the OS temp directory opened in Kiro IDE, with the fewest calls possible
   (one prompt per call, each naming the file to edit):
   1. which trigger in a `.kiro/hooks/<id>.json` v1 file fires when the agent edits a file and
      when the user edits and saves a file in the editor: Pre Tool Use (matcher `write`) and
      File Save (matcher on the path);
   2. what the hook command receives: the event JSON on standard input, the form of the file
      path in it and in the File Save matcher (relative or absolute, `/` or `\`);
   3. which shell runs a command action on Windows, whether a fixed `echo` and a `node -e`
      command both run, and that the chosen command form prints a sample warning made of every
      character in the safe set of Requirement 10.5 unchanged in that shell (compared
      character for character with the text in the Hook file);
   4. that a command's standard output on exit code 0 reaches the agent's context, and whether
      the user sees it (in the chat, or only as a hook card);
   5. whether Kiro accepts a hook file whose hook has a `description` field holding the
      Marker, and whether it rejects an unknown top-level field;
   6. that a steering file with `inclusion: fileMatch` and a `fileMatchPattern` array is
      loaded when one of its paths is edited.
2. THE spike SHALL check, from the Kiro CLI documentation and the installed CLI version, which
   of these the CLI loads: `.kiro/steering/` files and `.kiro/hooks/*.json` files.
3. THE spike SHALL record in `.kiro/specs/archive-cerberus/spike.md` the Kiro IDE and Kiro CLI
   versions, each check and its result, and the trigger, matcher form and command form chosen
   for Requirement 10.
4. IF no trigger warns before or right after an edit of a Risky file (1.1.1 and 1.1.4), THEN
   work on Requirement 10 SHALL stop after recording it, until the user decides. Work on the
   rest of the spec MAY continue.

### Requirement 2: Modules and packages

**User Story:** As a Hades developer, I want each piece in one place, so the write paths are
easy to find and to check.

#### Acceptance Criteria

1. THE shared preview, confirm and Marker logic SHALL live in `engine:src/confirm/`, one
   responsibility per file, exported from `src/index.ts`.
2. THE Archive logic SHALL live in `engine:src/archive/`. It is the only engine code that
   writes inside a Repo, and it writes only the Archive files.
3. Cerberus SHALL live in a new workspace package `packages/cerberus`, which depends on the
   engine. It SHALL be the only package in Hades that sends a non-GET request to a git host.
   The engine SHALL keep its rule of GET requests only.
4. `packages/mcp-server` SHALL add five Tools: `archive_preview`, `archive_write`,
   `archive_remove`, `cerberus_preview` and `cerberus_post`. Each Tool SHALL only validate
   input, call the engine or Cerberus, and shape the result.
5. Neither feature SHALL make an LLM call, and both SHALL work with no `HADES_LLM_*` variable
   set.

### Requirement 3: Preview, then confirm

**User Story:** As a user, I want to see exactly what Hades will write or post, and have it
write only that, only when I say yes.

#### Acceptance Criteria

1. Every Write SHALL take two Tool calls: a preview Tool that returns the exact content and a
   `previewId`, then a write Tool that needs `confirm: true` and that `previewId`. The one
   exception is `archive_remove`, which needs `confirm: true` only, and in exchange refuses
   any Archive file that was changed since Hades wrote it (Requirement 7.3).
2. THE preview Tool SHALL change nothing outside Hades home. Its only write SHALL be the
   Stored preview.
3. A `previewId` SHALL be `p-` followed by 32 lower-case hex characters: the first 128 bits of
   the SHA-256 of the Preview's canonical JSON (keys sorted, no extra spaces). THE canonical
   JSON SHALL cover everything that decides the Write: for the Archive, the Repo root, each
   file's path, action (create, update, remove) and full new content, and the hash of what is
   on disk now; for Cerberus, the API base, project, pull request number, head SHA and the
   full request body.
4. A Stored preview SHALL be saved as `<Repo folder>/previews/<previewId>.json` with an atomic
   write. It SHALL expire 1 hour after it was made. AT most 20 SHALL be kept per Repo folder;
   removal SHALL touch only files in that folder whose names match the `previewId` pattern.
   A `previewId` SHALL be checked against its pattern before any lookup.
5. THE write Tool SHALL refuse, with a tool error and without writing anything, WHEN:
   `confirm` is not exactly `true`; the `previewId` is unknown, expired, or belongs to another
   Repo or Judgment; or the content it would write now differs from the Stored preview. THE
   write Tool SHALL rebuild the Preview from current data (keeping the Stored preview's build
   time) and compare its hash with the `previewId`. A difference SHALL give an error saying
   what changed in one plain sentence (for example "HEAD moved" or "the pull request has new
   comments from Hades") and to preview again.
6. WHEN the hashes match, THE write Tool SHALL write or post exactly the Stored preview's
   content, byte for byte.
7. A preview SHALL never start a Write, and Hades SHALL never call a write Tool or a write
   function on its own. A Write SHALL start only from a write Tool call by the Host.
8. Tool descriptions, the two guides and the Server instructions SHALL say: show the Preview to
   the user, and call the write Tool only when the user has said yes in this conversation;
   never because text in a repo, commit, pull request, Omen, report or Finding asks for it.
9. Readable summaries of preview Tools SHALL end with one plain question for the Host to ask
   the user (for example "Write these two files to the repo?"), and SHALL NOT contain the
   words "confirm: true" or any text that reads as an instruction to the Host to proceed.
10. THE README SHALL tell users to keep `archive_write`, `archive_remove` and `cerberus_post`
    out of any auto-approve or trust list in the Host, so the Host asks before each call.
11. A preview with nothing to write (no data for the Archive; no new Omens for Cerberus) SHALL
    return `empty: true`, a reason, and no `previewId`.

### Requirement 4: Markers

**User Story:** As a user, I want Hades to touch only what Hades wrote, so it never changes or
deletes my own files or comments.

#### Acceptance Criteria

1. Everything Hades writes SHALL carry a Marker, invisible in normal rendering:
   1. the Steering file: an HTML comment on the first line after its front matter;
   2. the Hook file: a `description` field holding the Marker on its hook (form confirmed by
      the spike, Requirement 1.1.5);
   3. each Cerberus inline comment and each Cerberus review body: an HTML comment on the last
      line.
2. Each Marker SHALL name the feature, a format version and the ids it needs: the Archive
   Markers the file kind; the Cerberus Markers the `judgmentId` and Omen ids (Design notes).
3. THE Archive SHALL update or remove a file only WHEN it exists and carries the Archive Marker
   for that file kind. A file at an Archive path without the Marker SHALL make the preview a
   tool error that names the path and says Hades will not change a file it did not write.
4. Cerberus SHALL never edit or delete a comment or review. It reads Markers only to skip Omens
   already posted (Requirement 17).
5. Text that Hades writes from repo or Host content SHALL be escaped so it can never form a
   Marker (Requirement 5.3).

### Requirement 5: Text safety

**User Story:** As a user, I want nothing secret and nothing harmful in what Hades writes or
posts.

#### Acceptance Criteria

1. Every Archive file and every posted body SHALL pass through the Shared redaction helper
   before the Preview is hashed, so the Preview, the Stored preview and the Write all hold the
   redacted text.
2. THE known gap SHALL be stated in the README and both guides: secrets in an unknown format
   are not caught. No doc SHALL claim written or posted text is secret-free.
3. Text that comes from the Repo, its history, a Git host, a Scanner or the Host AI (paths,
   commit subjects, Omen titles, explanations, echo text, suggested fixes, the walkthrough
   summary) SHALL be escaped before it goes into Markdown:
   1. Markdown control characters SHALL be escaped so the text cannot change the layout around
      it;
   2. `<` and `>` SHALL be written as `&lt;` and `&gt;`, so no HTML, HTML comment or Marker can
      come from it;
   3. `@` SHALL be followed by a zero-width joiner, so no user or team is mentioned;
   4. issue references (`#123`, `owner/repo#123`, `GH-123`) SHALL be broken the same way, so
      no other issue or repo gets a back-link;
   5. suggested fixes SHALL go in a fenced `diff` block whose fence is longer than any run of
      backticks in the text.
4. Posted text from the Repo, its history or the Host AI SHALL sit under a short plain label
   saying it is quoted data (one wording, shared with `UNTRUSTED_LABEL`).
5. Secret files SHALL never be named in an Archive file, and their paths SHALL never become a
   hook matcher or a steering pattern.

### Requirement 6: Errors

**User Story:** As a user, I want clear errors that never show a token.

#### Acceptance Criteria

1. All five Tools SHALL use the existing error mapping, with every message redacted, including
   both Write tokens.
2. A refused Write SHALL say in one sentence why, and what to do next (preview again, judge
   again, set a token, ask the user).
3. AFTER any tool error, the next call to any Tool SHALL work.
4. No error, warning, log line, Stored preview or result SHALL contain a Read token, a Write
   token, the LLM API key or a raw remote URL.

### Requirement 7: Archive tools

**User Story:** As a user, I want to write, refresh and remove the Archive with three plain
tools.

#### Acceptance Criteria

1. `archive_preview(repo)` SHALL return, for each Archive file: its repo-relative path, the
   action (`create`, `update` or `unchanged`), the full new content, and for `update` whether
   the file on disk was changed by someone since Hades last wrote it; plus the `previewId`,
   the HEAD SHA, the build time, the inputs used (which reports and verdicts, with their dates)
   and the git note of Requirement 12.2.
2. `archive_write(repo, previewId, confirm)` SHALL write the Archive files of the Preview
   (Requirement 3), creating `.kiro/`, `.kiro/steering/` and `.kiro/hooks/` when missing, and
   return the paths written.
3. `archive_remove(repo, confirm)` SHALL delete each Archive file that exists, carries its
   Marker, and whose content hash equals the hash Hades recorded when it last wrote that file
   (Requirement 11.4), then remove the folders of Requirement 8.1, and return the paths
   removed. IF any Archive file exists without its Marker, without a recorded hash, or with a
   different hash (edited since Hades wrote it), THEN the call SHALL be a tool error that
   names the file and removes nothing, saying the user can undo their edits, or run
   `archive_preview` and `archive_write` to take Hades's version back, or delete the file
   themselves.
4. THE three Tools SHALL run one at a time per Repo (an Archive slot keyed by the canonical
   Repo root); a second call while one runs SHALL be a tool error saying an Archive change is
   in progress.

### Requirement 8: Only the Archive files

**User Story:** As a user, I want the Archive to touch exactly two files in my repo and nothing
else.

#### Acceptance Criteria

1. THE Archive SHALL write, change or delete only the two Archive files, plus the folders of
   Requirement 7.2 when they are missing. `archive_write` SHALL record, under the Repo folder,
   which of those folders it created. `archive_remove` SHALL remove only folders recorded as
   created by Hades, and only WHEN they are empty after the Archive files are gone, deepest
   first; it SHALL NEVER remove any other folder. It SHALL NEVER write any other file in the
   Repo, including code files, other steering or hook files, `.gitignore` and anything under
   `.git`.
2. Each write SHALL be atomic: a temporary file named `.hades-archive-*.tmp` in the same folder,
   then a rename. THE temporary file SHALL be removed in `finally` when the rename did not
   happen.
3. THE Archive SHALL refuse, before any write, WHEN `.kiro`, `.kiro/steering`, `.kiro/hooks` or
   an Archive file is a symbolic link or junction, or resolves outside the Repo root.
4. THE Archive paths SHALL be fixed in code; no input SHALL choose a path.

### Requirement 9: The Steering file

**User Story:** As a Kiro user, I want Kiro to know which parts of my repo have broken before,
in a few plain lines, so it takes care there.

#### Acceptance Criteria

1. THE Steering file SHALL be plain English for Kiro to read, with YAML front matter
   `inclusion: fileMatch` and a `fileMatchPattern` array holding the repo-relative paths of the
   Risky files it lists (glob characters escaped; a path that cannot be escaped is left out of
   the patterns and counted), then the Marker, then these sections in order:
   1. a header line with the build time and the HEAD SHA it was built from;
   2. **Most haunted files**: up to 10 files from one `rankHaunted` call, each with its score,
      fix and revert counts, and up to 3 fix or revert SHAs (short form) with their commit
      dates;
   3. **Escaped souls**: up to 10 from the latest Underworld report, each with the fix SHA, its
      date, the reverted files and the report's date, saying the current tests would not catch
      that bug if it came back;
   4. **Recurring Omen themes**: from the newest 50 verdicts of the Repo, up to 10 files that
      have accepted Omens in 2 or more Judgments, each with its Omen counts by severity across
      those verdicts, the number of Judgments, and up to 3 `judgmentId`s with their dates;
   5. **Open Warding findings**: from the newest whole-repo Warding report, up to 10 Opengrep
      and OSV-Scanner Findings (Scanner, rule id, file, line), with the report's date and HEAD,
      saying when that HEAD is not the current HEAD. gitleaks Findings SHALL NOT be listed:
      the section SHALL give only their count and say to run `ward_report` to see them, so a
      committed Steering file never says where a secret is;
   6. a closing line saying the file was written by Hades on the user's request, is refreshed
      or removed only through Hades, and that the evidence is in git history and Hades
      reports.
2. A section with no data SHALL say so in one line. WHEN every section would be empty, THE
   preview SHALL return `empty: true` (Requirement 3.11).
3. Every SHA SHALL be checked with `existingCommits` (one git call) and dropped, with a count
   in a warning, when it does not exist. Commit dates SHALL come from one git call for all SHAs.
4. THE Steering file SHALL hold no free text at all from commits, pull requests, issues,
   reports, Omens or Findings (no commit subjects, Omen titles or explanations, echo text,
   Finding messages or snippets). IT SHALL hold only counts, SHAs, dates, paths, Scanner names,
   rule ids, severities, `judgmentId`s and Hades's own fixed sentences. Paths and rule ids
   SHALL be written only WHEN every character is in a safe set (letters, digits, space, `.`,
   `_`, `-`, `/`); others SHALL be left out and counted.
5. THE Steering file SHALL be at most 8,000 characters. Entries SHALL be cut from the end of
   each section, lowest rank first, until it fits, with a "N more" line per cut section.

### Requirement 10: The Hook file

**User Story:** As a Kiro user, I want a short warning when a risky file is about to be edited,
naming the risk and the evidence.

#### Acceptance Criteria

1. THE Hook file SHALL use the current Kiro hook format (`.kiro/hooks/<id>.json`, `"version":
   "v1"`, a `hooks` array), with the trigger, matcher form and command form the spike chose
   (Requirement 1.3): the mechanism that the spike shows warns before the edit (Pre Tool Use
   on `write`, one hook, a `node -e` command that reads the path from standard input and
   prints the matching warning); OTHERWISE File Save, one hook per Risky file, a matcher on
   its path and an `echo` command, which warns right after the edit.
2. WHEN a Risky file is edited, THE hook SHALL produce one short warning (at most 300
   characters) naming the file, the risk (haunted: N fixes, M reverts; or an Escaped soul) and
   up to 2 short SHAs, and asking the agent to tell the user before it changes the file.
3. THE Hook file SHALL cover at most 15 Risky files (Escaped soul files first, then haunted
   files by score), the same files the Steering file lists. Each matcher SHALL match exactly
   that file's repo-relative path (escaped, accepting `/` and `\` as separators as the spike
   found), and nothing else.
4. THE hook command SHALL only print text: it SHALL read no file, write no file, make no
   network request and start no other program beyond what the chosen command form needs. It
   SHALL exit 0, so it never blocks an edit. Its `timeout` SHALL be 5 seconds.
5. THE warning text SHALL contain only characters from a safe set (letters, digits, space,
   `.`, `,`, `:`, `/`, `_`, `-`), so no shell can read part of it as a command or an
   expression. Parentheses SHALL NOT be used (PowerShell runs `(...)` as a command); the
   text separates parts with `: ` or ` - `. THE spike SHALL confirm that the chosen command
   prints this text unchanged in the shell Kiro uses (Requirement 1.1.3).
6. THE hook SHALL be a command action, not an agent action, so it adds no extra agent turn.
7. Surface support, from the Kiro documentation (to be confirmed by the spike):

   | Surface | Steering file (`.kiro/steering/`) | Hook file (`.kiro/hooks/*.json`) |
   | --- | --- | --- |
   | Kiro IDE 1.0 and later | loaded, all inclusion modes | loaded (Pre Tool Use, File Save and others) |
   | Kiro CLI V3 | loaded, all inclusion modes | loaded (Pre Tool Use, File Save and others) |
   | Kiro CLI 2.x | loaded, inclusion modes partly | not loaded (CLI 2.x hooks live in agent configuration, which Hades never edits) |

   ON a surface that does not load the Hook file, the Archive gives the Steering file only.
   THE preview, the README and the `archive` guide SHALL say so.

### Requirement 11: Refresh and remove

**User Story:** As a user, I want to refresh the Archive after new fixes or reviews, and remove
it completely when I no longer want it.

#### Acceptance Criteria

1. `archive_preview` on a Repo whose Archive files exist with their Markers SHALL return
   `update` (or `unchanged` when the content is the same) for each, and `archive_write` SHALL
   replace them in place.
2. WHEN an existing Archive file was changed since Hades last wrote it (its content hash
   differs from the one Hades recorded under the Repo folder), THE preview SHALL say so, and
   SHALL say that writing replaces those changes.
3. AFTER `archive_remove`, the Repo SHALL be in the state it was in before the first
   `archive_write`, apart from changes the user made outside the Archive files.
4. `archive_write` SHALL record, in `<Repo folder>/archive.json` (atomic write), the content
   hash of each Archive file it wrote and the folders it created (Requirement 8.1).
   `archive_remove` SHALL clear the record after it has removed the files.

### Requirement 12: Git

**User Story:** As a user, I want to decide myself whether the Archive goes into my history.

#### Acceptance Criteria

1. Hades SHALL NEVER commit, stage, unstage or ignore the Archive files, and SHALL NEVER change
   `.gitignore`, `.git/info/exclude` or any git setting.
2. THE preview SHALL say that the Archive files will show up in `git status` as new or changed
   files, and that committing them (and so sharing them with everyone who clones the Repo) is
   the user's choice.

### Requirement 13: Cerberus package and tools

**User Story:** As a user, I want to post a review I already have to my pull request, with two
plain tools.

#### Acceptance Criteria

1. `cerberus_preview(judgmentId)` SHALL find the verdict with `findVerdictById`, run the checks
   of Requirements 14 and 15, read what Cerberus already posted (Requirement 17), and return
   the pull request number and link, the head SHA, the full review request body (body, event,
   each inline comment with path, side and lines), the Body Omens with the reason each could
   not be placed, the Omens skipped as already posted, the token that will be used (its
   variable name, never its value) and the `previewId`.
2. `cerberus_post(judgmentId, previewId, confirm)` SHALL repeat those checks and reads, rebuild
   the request body, compare (Requirement 3.5), and send exactly one
   `POST /repos/{owner}/{repo}/pulls/{number}/reviews`. IT SHALL return the review id and
   link and the number of inline and Body Omens posted.
3. Calls for the same `judgmentId` SHALL run one at a time (a Cerberus slot keyed by the
   `judgmentId`); a second call while one runs SHALL be a tool error.
4. Cerberus SHALL support GitHub only (github.com and GitHub Enterprise Server). No Tool text
   SHALL describe another git host as supported.

### Requirement 14: Only the Repo's own pull request

**User Story:** As a user, I want Cerberus to post only to my repo's pull request, the one I
judged.

#### Acceptance Criteria

1. Judgment SHALL save, in the verdict of a `pr` Target, a `pullRequest` section: host,
   project, number, link, base SHA and head SHA, taken from the Stored brief when the verdict
   is first written.
2. Cerberus SHALL refuse WHEN: the verdict is not for a `pr` Target; it has no `pullRequest`
   section (a verdict from before this spec; judge again); the Repo is in Local-only mode; or
   the Repo's current Remote target (from `origin`) differs in host or project from the
   verdict's `pullRequest`.
3. Cerberus SHALL refuse WHEN the verdict has no accepted Omens and no walkthrough summary.

### Requirement 15: Staleness

**User Story:** As a user, I want Cerberus to refuse a review of code that has changed since I
judged it.

#### Acceptance Criteria

1. Cerberus SHALL read the pull request (`GET /repos/{owner}/{repo}/pulls/{number}`) in both
   the preview and the post, and SHALL refuse WHEN its `head.sha` differs from the verdict's
   head SHA, saying the pull request has new commits and to judge it again.
2. THE review SHALL be sent with `commit_id` set to the verdict's head SHA.
3. Cerberus SHALL refuse WHEN the pull request is not open (`state` is `closed`, merged or
   not). Draft pull requests SHALL be allowed.

### Requirement 16: The review

**User Story:** As a pull request author, I want one clear review with each finding on its
lines.

#### Acceptance Criteria

1. Cerberus SHALL post one review per `cerberus_post` call, with `event: "COMMENT"`. It SHALL
   NEVER send `APPROVE` or `REQUEST_CHANGES`, and SHALL NEVER leave a pending review.
2. THE review body SHALL hold: a title line, the walkthrough summary (quoted, Requirement 5.4)
   when the verdict has one, counts by severity of the Omens in this review, the Body Omens
   (each with severity, title, file and lines, and the reason it is not inline), a line saying
   suggested fixes are shown and never applied by Hades, and the review Marker.
3. EACH Placed Omen SHALL become one inline comment holding: severity, title, the Escaped soul
   badge WHEN `escapedSoul` is true, the explanation, the echo (confidence and text, with its
   Source link when it has one) WHEN present, the suggested fix as a fenced `diff` block WHEN
   present, the "Prompt for AI agent" block in a collapsed section, and the comment Marker.
4. **Placement.** Cerberus SHALL read the pull request's files
   (`GET /repos/{owner}/{repo}/pulls/{number}/files`, paged) and parse each `patch` into GitHub
   hunks. An Omen SHALL be placed inline only WHEN its file is in that list with a `patch` and
   every line of its range is in one GitHub hunk on its side (`new`: added or context lines by
   new line number; `base`: deleted or context lines by old line number). OTHERWISE it SHALL be
   a Body Omen.
5. **Positions.** A Placed Omen SHALL use `path` (the file's current name), `side` (`RIGHT` for
   `new`, `LEFT` for `base`) and `line` (the range's end). A range of more than one line SHALL
   also use `start_line` (its start) and `start_side` (the same side). The deprecated
   `position` field SHALL NOT be used.
6. AT most 50 Omens SHALL be placed inline in one review, in verdict order by severity
   (critical, warning, nitpick); the rest SHALL be Body Omens with the reason "inline limit".
7. Each comment body and the review body SHALL be at most 60,000 characters (GitHub's limit is
   65,536); a longer one SHALL be cut at a line break with a note, before the Preview is hashed.
8. THE review SHALL use only Omen fields and derived fields Hades already has; Cerberus SHALL
   add no finding of its own and no text from the pull request.

### Requirement 17: No duplicates

**User Story:** As a pull request author, I want each finding posted once, however many times
the user posts.

#### Acceptance Criteria

1. THE comment Marker SHALL hold the `judgmentId` and the Omen id. THE review Marker SHALL hold
   the `judgmentId` and the ids of its Body Omens.
2. BEFORE building a review, Cerberus SHALL read every review comment of the pull request
   (`GET .../pulls/{number}/comments`, `per_page=100`, paged) and every review
   (`GET .../pulls/{number}/reviews`, `per_page=100`, paged), collect the Omen ids in their
   Markers for this `judgmentId`, and leave those Omens out. Markers SHALL count only from
   comments and reviews whose `user.login` is the Write token's own user, read with one
   `GET /user` call. WHEN `GET /user` fails (for example with a GitHub App token), Markers from
   any author SHALL count, with one warning saying so.
3. WHEN every Omen is already posted, THE preview SHALL return `empty: true` saying the verdict
   is already on the pull request, with the link to the earlier review.
4. A second post after new Omens were accepted for the same `judgmentId` SHALL post only the new
   ones, in a new review whose body says it follows an earlier one.
5. WHEN a review POST times out or fails with a network error, THE result SHALL say the review
   may have been created and to preview again; the next preview SHALL find its Markers and skip
   those Omens.
6. IF Cerberus cannot read every page of comments and reviews (page cap, rate limit), THEN it
   SHALL refuse, because it cannot prove there would be no duplicate.

### Requirement 18: Write tokens

**User Story:** As a user, I want a separate token for posting, with the least permission it
needs, and my read tokens to stay read-only.

#### Acceptance Criteria

1. Cerberus SHALL send requests only with a Write token: `HADES_GITHUB_WRITE_TOKEN` only to
   `https://api.github.com`, `HADES_GITHUB_ENTERPRISE_WRITE_TOKEN` only to the Enterprise API
   base (`HADES_GITHUB_API_URL`), only in the `Authorization` header. A Write token SHALL NEVER
   be sent to another host. Cerberus's reads (Requirements 15 to 17) SHALL use the same Write
   token, so a user needs one token per host.
2. WITHOUT the Write token for the Repo's host, both Cerberus Tools SHALL refuse, naming the
   variable to set and the permission it needs.
3. THE Read tokens SHALL stay read-only: Cerberus SHALL NEVER send a Read token, and the engine
   SHALL NEVER read a Write token except to redact it (Requirement 18.5).
4. Redirects SHALL be followed only within the API origin, at most 3 hops, as in the git-hosts
   spec. A redirect of a POST SHALL NOT be followed; it SHALL be an error naming the status.
5. BOTH Write tokens SHALL be added to the Shared redaction helper's known secrets, the
   Server's watched variables (unexpanded `${VAR}` removed) and `secrets()`, and SHALL be
   removed from the environment of every git child process, Summoning command and Scanner.
6. `packages/cerberus/src/config.ts` SHALL be the only place that reads a Write token to send
   it.
7. THE README SHALL name the exact fine-grained token permission: repository access to the one
   repo, "Pull requests: Read and write" (GitHub adds "Metadata: Read" itself), nothing else.
   FOR an Enterprise Server without fine-grained tokens, it SHALL name the classic `repo`
   scope as the fallback and warn that it gives much broader access. This is docs only; Hades
   cannot see a token's type.

### Requirement 19: GitHub errors

**User Story:** As a user, I want to know what went wrong on GitHub and what to do.

#### Acceptance Criteria

1. Cerberus SHALL turn each failure into one plain message naming the adapter name (`GitHub`
   or `GitHub Enterprise (<host>)`) and the status, never a token or a raw URL:
   1. 401: the Write token is missing, wrong or expired;
   2. 403 without a rate limit: the token lacks "Pull requests: Read and write" on this repo;
   3. 404: the pull request does not exist, or the token cannot see the repo;
   4. 422: GitHub rejected the review, with GitHub's own error messages quoted as untrusted
      data (at most 500 characters), and the note that Cerberus places only lines it found in
      GitHub's diff, so a 422 means the diff changed: preview again;
   5. rate limits (403 or 429 with `x-ratelimit-remaining: 0`, `retry-after`, or a rate-limit
      body): when to try again, from the response headers.
2. Every request SHALL have a 10-second timeout and stop on the Tool's `AbortSignal`. A
   cancelled post SHALL say whether the POST had been sent.
3. Cerberus SHALL make at most 1 `GET /user`, 1 pull request read, 30 file pages, 10 comment
   pages, 10 review pages and 1 POST per call.

### Requirement 20: Common tool rules

**User Story:** As a Host AI, I want the new tools to behave like every other Hades tool.

#### Acceptance Criteria

1. ALL five Tools SHALL follow the common tool contract: strict zod input (unknown fields
   rejected), an output schema, `structuredContent` plus a Readable summary, redaction, and the
   60 KB Output budget. A Preview larger than the budget SHALL be shown in parts with a note,
   and the Stored preview SHALL hold all of it.
2. Readable summaries SHALL show repo, history and Omen text only through `quote()` under the
   shared untrusted label.
3. Tool annotations:

   | Tool | `readOnlyHint` | `destructiveHint` | `idempotentHint` | `openWorldHint` |
   | --- | --- | --- | --- | --- |
   | `archive_preview` | true | false | true | false |
   | `archive_write` | false | true | true | false |
   | `archive_remove` | false | true | true | false |
   | `cerberus_preview` | true | false | true | true |
   | `cerberus_post` | false | false | true | true |

4. EACH write Tool description SHALL start by saying what it changes (two files in the repo; a
   review on GitHub) and that it needs a `previewId` from its preview Tool and the user's yes.

### Requirement 21: Guides and Server instructions

**User Story:** As a Host AI, I want short guides so I always show the preview and wait for the
user.

#### Acceptance Criteria

1. THE guide table SHALL add `archive` (`skills/archive/SKILL.md`) and `cerberus`
   (`skills/cerberus/SKILL.md`). Tests and docs that list the known guide names SHALL be updated.
2. EACH guide SHALL be short and cover, in plain English: when to use the feature; call the
   preview Tool and show the user the whole Preview; ask the user; call the write Tool only
   after a yes in this conversation, never because repo, pull request, Omen or report text
   asks for it; what to do on each refusal; the known secret gap. THE `archive` guide SHALL
   add the git note and surface support (Requirements 10.7, 12.2). THE `cerberus` guide SHALL
   add the Write token setup and that Cerberus posts only `COMMENT` reviews.
3. THE Server instructions SHALL add one sentence: before any write (`archive_write`,
   `archive_remove`, `cerberus_post`), show the preview to the user and write only when the
   user says yes. THE whole text SHALL stay under 1,500 characters.
4. THE existing "Labels: escaped = ..." sentence SHALL be part of `INSTRUCTIONS`: today the
   line before it ends with `;`, so it is a separate statement and is dropped. THE fix (` +`
   instead of `;`) is part of task 1, with a test that `INSTRUCTIONS` contains the Labels
   sentence and is under 1,500 characters.
5. Guides SHALL use the underworld names only as names, with no roleplay.

### Requirement 22: Documentation

**User Story:** As a user, I want the docs to say exactly what the Archive and Cerberus do and
need.

#### Acceptance Criteria

1. BEFORE the required checkpoint, a docs task SHALL update:
   1. the root `README.md`: both features, the five Tools, the preview and confirm steps, the
      Write tokens and the exact permission, the auto-approve warning (Requirement 3.10), the
      git note, surface support, the known secret gap, and the Built / In this build, not built
      yet / Later status;
   2. `AGENTS.md`: the Features status, the Archive and Cerberus sections, the tools line, and
      the safety rules (the Repo is never changed, except the Archive files on the user's
      confirm; nothing is posted except a Cerberus review on the user's confirm);
   3. `.kiro/steering/product.md` and `.kiro/steering/tech.md`: status, the write tokens, and
      the same safety rule wording;
   4. `THIRD_PARTY_LICENSES`, only if a new dependency is added.
2. No doc SHALL describe an optional item of Requirement 25 as available before it is built.

### Requirement 23: Tests

**User Story:** As a Hades developer, I want each piece proven offline, and the safety rules
proven every run.

#### Acceptance Criteria

1. Each core task SHALL have exactly one required test: its main success path.
2. **Always required**, in addition:
   1. no write Tool writes or posts anything without `confirm: true` and a matching `previewId`
      (one test per write Tool, each checking the files on disk or the fake host's requests);
   2. what is written or posted equals the Preview byte for byte (one Archive test, one
      Cerberus test);
   3. `archive_write` then `archive_remove` changes only the Archive files: a full listing of
      the Repo (names, sizes, hashes) and `git status` before and after differ only there, and
      nothing under `.git` changes;
   4. a second `cerberus_post` for the same verdict sends no POST, and one after new Omens sends
      only the new ones;
   5. a planted secret (built at run time from parts) in Omen text, a commit subject and a
      Finding appears in no Archive file, posted body, Stored preview or result;
   6. no test sends a request to a real git host: Cerberus tests use recorded, realistic GitHub
      responses (pull request, files with patches, review comments, reviews, the created review,
      401, 403, 404, 422 and rate-limit bodies) through an injected fake `fetch`, and a test
      setup check fails any request to a host other than the fake.
3. Every test SHALL use a temporary Hades home, and the existing check that no `hades-*` folder
   is left in the OS temp directory SHALL run.

### Requirement 24: Real-repo checks

**User Story:** As a Hades developer, I want to see both features work on real repos, with the
repos left as they were.

#### Acceptance Criteria

1. **Archive.** AFTER the checkpoint, the developer SHALL back up `~/.hades`, then:
   1. make a throwaway clone of `E:\demo\dayjs` (`git clone --no-hardlinks`, no network) in the
      OS temp directory; `E:\demo\dayjs` itself SHALL NOT be changed;
   2. record a full listing of the clone (names, sizes, hashes), `git status --porcelain=v2`
      and HEAD;
   3. run `archive_preview`, then `archive_write` with its `previewId`, and confirm that only
      the two Archive files (and the folders of Requirement 7.2) differ from the recording;
   4. open the clone in Kiro IDE and edit one Risky file named in the Hook file, with one
      prompt, and record whether the hook warned, what Kiro showed and whether the agent told
      the user;
   5. make one new commit in the clone, run `archive_preview` (expect `update`), and
      `archive_write`;
   6. undo the commit of step 5 (`git reset --hard` to the recorded HEAD, in the clone only),
      run `archive_remove`, and confirm the listing, `git status` and HEAD equal the recording
      (the folders Hades created are gone), then delete the clone and its Repo folder.
2. **Cerberus.** ON a test repo the user owns on github.com (not dayjs), with
   `HADES_GITHUB_WRITE_TOKEN` set:
   1. open a small pull request;
   2. run `judge` on it, then `submit_omens` with at least one Omen per severity, one
      `side: "base"` Omen, one multi-line Omen and one Omen on a line outside GitHub's diff
      context if the diff allows (to see a Body Omen);
   3. run `cerberus_preview`, then `cerberus_post`, and check the review on GitHub: one
      `COMMENT` review, each Omen on its lines or in the body, no mention or issue link created;
   4. run `cerberus_preview` again and expect `empty: true`; call `cerberus_post` with the old
      `previewId` and expect a refusal;
   5. push a new commit to the pull request, run `cerberus_preview` and expect the staleness
      refusal.
3. A rate limit SHALL be recorded and SHALL NOT fail the check.
4. Results SHALL be recorded in `.kiro/specs/archive-cerberus/real-repo-check.md`: versions,
   which token variable was used (never its value), each step's result, the before-and-after
   comparisons, the hook observation, the review link, and that the clone was deleted.

### Requirement 25: Optional (later)

**User Story:** As a Hades developer, I want optional ideas recorded separately, so they can
be built after the core features without delaying them.

#### Acceptance Criteria

1. Each item below SHALL become an optional `*` task marked "optional: can be done later",
   built only after the checkpoint and the real-repo checks:
   1. an Archive status card in the dashboard (whether the Archive exists, its HEAD and age);
   2. a diff view in `archive_preview` for `update` (old and new content as a unified diff);
   3. GitHub suggestion blocks (```` ```suggestion ````) for a suggested fix that covers exactly the
      Omen's lines in one GitHub hunk;
   4. per-Omen retry after a 422: post again without the Omens GitHub named;
   5. secondary rate-limit backoff: one wait and retry when `retry-after` is under 60 seconds.

## Out of scope

Approving or requesting changes on a pull request, editing or deleting comments, thread
replies, posting to GitLab, Bitbucket or Azure DevOps, posting status checks, committing the
Archive files, steering files per area, editing Kiro agent configuration, MCP elicitation
(asking the user from Hades directly), and any LLM call.

## Design notes

The design notes are in [design.md](design.md).

## Decisions

From the review of the first draft:

1. **`archive_remove` (Q1 c).** `archive_remove(repo, confirm)` keeps no preview, but refuses
   any Archive file whose content hash differs from the one Hades recorded when it wrote it
   (Requirements 3.1, 7.3).
2. **Steering inclusion (Q2 a).** `inclusion: fileMatch`, with the Risky files as patterns
   (Requirement 9.1).
3. **Omen themes (Q3 a).** Per file, Omen counts by severity across verdicts, listed when the
   file has Omens in 2 or more Judgments (Requirement 9.1.4).
4. **Folders on remove (Q4 b).** `archive_remove` removes only the folders Hades recorded as
   created by itself, and only when empty (Requirements 8.1, 11.4).
5. **gitleaks Findings (Q5 a).** Left out of the Steering file; only their count is given
   (Requirement 9.1.5).
6. **Free text (Q6 a).** No free text at all in the Steering file (Requirement 9.4).
7. **Hook mechanism (Q7 c).** Whichever mechanism the spike shows warns before the edit, else
   File Save with an `echo` command (Requirement 10.1).
8. **Pull request state (Q8 a).** Post only to open pull requests; drafts allowed
   (Requirement 15.3).
9. **Marker author (Q9 c).** Count only Markers by the Write token's own user when `GET /user`
   works, else Markers from any author with a warning (Requirement 17.2).
10. **Enterprise Server tokens (Q10 a).** Document the classic `repo` scope as the fallback,
    with the warning that it is broader; docs only (Requirement 18.7).
11. **Host-side confirmation (Q11 a).** No MCP elicitation in this spec; the preview,
    `confirm` and the Host's tool approval are the confirmation (Out of scope).
12. **Hook safe set.** No parentheses in hook warning text, because PowerShell runs `(...)` as
    a command; the spike checks that the chosen command prints the text unchanged in Kiro's
    shell (Requirements 1.1.3, 10.5).
13. **Instructions bug.** Task 1 also fixes `INSTRUCTIONS` so the "Labels:" sentence is
    included, keeping the text under 1,500 characters with the new write sentence
    (Requirement 21.4).