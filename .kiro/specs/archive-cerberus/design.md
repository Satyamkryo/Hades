# Design: The Archive and Cerberus

## Overview

The Archive and Cerberus are Hades's two write paths, and both use the same preview-then-confirm
pattern. A preview Tool builds the exact content, redacts and escapes it, and stores it under
Hades home with a `previewId`. The matching write Tool requires `confirm: true` and that
`previewId`, rebuilds the content from current data, and writes or posts only when the hash
matches. Neither feature makes an LLM call.

The Archive writes only `.kiro/steering/hades-archive.md` and
`.kiro/hooks/hades-archive.json` in the Repo, on the user's confirmation. Cerberus posts one
`COMMENT` review to the GitHub pull request recorded by Judgment. Both put Markers on their own
output, so later calls never change or remove content Hades did not write.

## Architecture

### File and package layout

```
packages/engine/src/confirm/
  preview-id.ts      canonical JSON, SHA-256, previewId pattern
  preview-store.ts   <Repo folder>/previews/<previewId>.json, TTL 1 h, cap 20
  markers.ts         Marker build and parse for both features
  markdown.ts        escaping (Requirement 5.3), fences
packages/engine/src/archive/
  inputs.ts          rankHaunted, Escaped souls, verdicts, Warding report, SHA checks, dates
  steering.ts        Steering file text
  hook.ts            Hook file JSON
  files.ts           path checks, symlink refusal, atomic write, remove, written-hash record
  archive.ts         preview, write, remove
packages/cerberus/src/
  config.ts          Write tokens per host (the only reader)
  client.ts          fetch, same-origin redirects, timeouts, rate limits, errors
  pull.ts            pull request, files, comments, reviews (paged)
  place.ts           GitHub hunks, Placed and Body Omens
  render.ts          comment and review bodies
  dedupe.ts          Markers already posted
  cerberus.ts        preview, post
packages/mcp-server/src/tools/
  archive-preview.ts archive-write.ts archive-remove.ts cerberus-preview.ts cerberus-post.ts
skills/archive/SKILL.md, skills/cerberus/SKILL.md
```

### The preview and confirm flow

```
preview Tool                              write Tool (confirm: true, previewId)
  read current data                         check pattern, load Stored preview
  build content (+ redact, escape)          read current data again
  canonical JSON -> SHA-256 -> previewId    rebuild content with the stored build time
  save Stored preview                       hash equals previewId?  no -> refuse, preview again
  return content + previewId + question     yes -> write/post the Stored preview's content
```

The build time is kept in the Stored preview, so a rebuild with unchanged data gives the same
hash.

## Components and Interfaces

### Steering file template

```markdown
---
inclusion: fileMatch
fileMatchPattern: ["src/plugin/utc/index.js", "src/index.js"]
---
<!-- hades-archive:v1 steering -->
# Bug history (Hades Archive)

Built 2026-12-20 14:05 UTC from HEAD 1a2b3c4.

## Most haunted files
- src/plugin/utc/index.js: score 7, 5 fixes, 1 revert (9f8e7d6 2024-03-02, 5c4b3a2 2023-11-18)

## Escaped souls (the current tests would not catch these bugs if they came back)
- 9f8e7d6 (2024-03-02): reverted src/plugin/utc/index.js; Summoning report of 2026-12-19

## Recurring Omen themes
- src/index.js: 3 warnings in 2 Judgments (j-..., j-...), latest 2026-12-18

## Open Warding findings (report of 2026-12-19, HEAD 1a2b3c4)
- opengrep hades.js.eval-input: src/parse.js line 40
- gitleaks: 1 finding, not listed here. Run ward_report to see it.

Written by Hades on request. Refresh or remove it with Hades. Evidence: git history and the
Hades reports under ~/.hades.
```

Every line is Hades's own fixed wording around counts, SHAs, dates, paths, rule ids and
`judgmentId`s; no commit, Omen or Finding text appears.

### Kiro hook file format and events

From the Kiro docs (`kiro.dev/docs/hooks`, `/docs/hooks/types`, `/docs/hooks/actions`): a hook
file is `.kiro/hooks/<id>.json` with `version: "v1"` and a `hooks` array. Each hook has `name`,
optional `description` (documentation only), `trigger` (PascalCase), optional `matcher`,
`action` (`{ type: "command", command }` or `{ type: "agent", prompt }`), optional `timeout`
(seconds, default 60) and `enabled`. A command runs in the project root and gets the event JSON
on standard input; on exit 0 its standard output is added to the agent's context; on another
exit code its standard error goes to the agent, and for Pre Tool Use the tool call is blocked.

Triggers that matter here: **Pre Tool Use** (IDE, CLI; matcher is a tool selector such as the
`write` category, so the path must be read from `tool_input` on standard input) and **File
Save** (IDE, CLI V3; "when the agent saves or modifies files"; matcher is a regex on the path).
CLI 2.x keeps hooks in agent configuration only.

Fallback shape (File Save, one hook per Risky file, `echo` command), used when the spike shows
no mechanism that warns before the edit; the Pre Tool Use shape is one hook with matcher
`write` and a `node -e` command, with the same safe-set warning texts embedded:

```json
{
  "version": "v1",
  "hooks": [
    {
      "name": "Hades Archive: src/plugin/utc/index.js",
      "description": "hades-archive:v1 hook",
      "trigger": "PostFileSave",
      "matcher": "(^|[\\\\/])src[\\\\/]plugin[\\\\/]utc[\\\\/]index\\.js$",
      "action": {
        "type": "command",
        "command": "echo Hades Archive warning: src/plugin/utc/index.js has an Escaped soul - fix 9f8e7d6. Tell the user before changing it."
      },
      "timeout": 5,
      "enabled": true
    }
  ]
}
```

### GitHub endpoints and request bodies

| Call | Endpoint | Notes |
| --- | --- | --- |
| Pull request | `GET /repos/{owner}/{repo}/pulls/{number}` | `head.sha`, `state`, `merged_at`, `html_url` |
| Files | `GET /repos/{owner}/{repo}/pulls/{number}/files?per_page=100&page=N` | `filename`, `status`, `previous_filename`, `patch` (may be missing) |
| Review comments | `GET /repos/{owner}/{repo}/pulls/{number}/comments?per_page=100&page=N` | `id`, `body`, `user.login`, `path`, `line`, `side` |
| Reviews | `GET /repos/{owner}/{repo}/pulls/{number}/reviews?per_page=100&page=N` | `id`, `body`, `user.login`, `state`, `html_url`, `commit_id` |
| Token's user | `GET /user` | `login`; a failure means Markers from any author count (Requirement 17.2) |
| Create review | `POST /repos/{owner}/{repo}/pulls/{number}/reviews` | body below; 200 with the review |

Headers: `Accept: application/vnd.github+json`, `X-GitHub-Api-Version: 2022-11-28`,
`Authorization: Bearer <Write token>`. Paging stops when a page has fewer than 100 items.

```json
{
  "commit_id": "<verdict head SHA>",
  "event": "COMMENT",
  "body": "<review body ending with the review Marker>",
  "comments": [
    { "path": "src/a.ts", "side": "RIGHT", "line": 42, "body": "<comment>" },
    { "path": "src/b.ts", "side": "LEFT", "start_side": "LEFT", "start_line": 10, "line": 14, "body": "<comment>" }
  ]
}
```

A review with comments is created as a whole or not at all: if any comment's line is not in
the diff, GitHub answers 422 and nothing is posted.

### Omen lines to review comment positions

| Omen | GitHub comment |
| --- | --- |
| `side: "new"`, `lines: [n, n]` | `side: "RIGHT"`, `line: n` |
| `side: "new"`, `lines: [s, e]`, `s < e` | `start_side: "RIGHT"`, `start_line: s`, `side: "RIGHT"`, `line: e` |
| `side: "base"`, `lines: [n, n]` | `side: "LEFT"`, `line: n` |
| `side: "base"`, `lines: [s, e]` | `start_side: "LEFT"`, `start_line: s`, `side: "LEFT"`, `line: e` |
| renamed file | `path` is the new name on both sides |
| file not in GitHub's list, no `patch`, or a line outside one GitHub hunk on that side | Body Omen |

The Judgment's own diff and GitHub's diff both run from the merge base to the head, but their
context lines can differ, so placement is always checked against GitHub's hunks read at post
time.

### The two Marker kinds

| Where | Marker |
| --- | --- |
| Steering file | `<!-- hades-archive:v1 steering -->` (first line after the front matter) |
| Hook file | `"description": "hades-archive:v1 hook"` on each hook |
| Cerberus inline comment | `<!-- hades-cerberus:v1 judgment=<judgmentId> omen=<omenId> -->` (last line) |
| Cerberus review body | `<!-- hades-cerberus:v1 judgment=<judgmentId> review body-omens=<id>,<id> -->` (last line) |

Parsing accepts only these exact forms with ids matching their patterns.

## Data Models

### MCP tool schemas

```ts
archive_preview  { repo: string }
archive_write    { repo: string, previewId: string /* ^p-[0-9a-f]{32}$ */, confirm: boolean }
archive_remove   { repo: string, confirm: boolean }
cerberus_preview { judgmentId: string /* judgmentId pattern */ }
cerberus_post    { judgmentId: string, previewId: string, confirm: boolean }
```

All inputs are strict. `confirm` is typed boolean so the Host sees it; anything but `true`
refuses. Outputs (main fields):

- `archive_preview`: `{ empty, reason?, previewId?, expiresAt?, headSha, builtAt, files: [{ path,
  action, content, editedSinceWrite? }], inputs, gitNote, surfaces, warnings }`
- `archive_write` / `archive_remove`: `{ written | removed: string[], warnings }`
- `cerberus_preview`: `{ empty, reason?, previewId?, expiresAt?, pullRequest: { number, url,
  headSha }, tokenVariable, review: { event, body, comments: [{ path, side, line, startLine?,
  omenId }] }, bodyOmens: [{ omenId, reason }], skipped: [{ omenId, reviewUrl }], warnings }`
- `cerberus_post`: `{ reviewId, reviewUrl, inline, inBody, warnings }`

## Correctness Properties

### Property 1: Preview before Write

A Write requires `confirm: true` and a known, unexpired `previewId` for the same Repo or
Judgment. The write Tool rebuilds the Preview with the stored build time and refuses any hash
mismatch; a refusal changes nothing outside Hades home (Requirement 3).

**Validates: Requirements 3**

### Property 2: Byte equality

When the rebuilt hash matches, the Archive files written or the Cerberus request sent equal
the Stored preview byte for byte (Requirements 3.6 and 23.2.2).

**Validates: Requirements 3.6, 23.2.2**

### Property 3: Archive confinement

The Archive touches only its two fixed paths and the folders it records as created. It refuses
links or paths outside the Repo, writes atomically, and removes only unchanged files and
recorded empty folders (Requirements 7 and 8).

**Validates: Requirements 7, 8**

### Property 4: Ownership

The Archive updates or removes only files carrying its Marker; removal also requires the
content hash recorded by Hades. Cerberus never edits or deletes a review or comment
(Requirements 4 and 11).

**Validates: Requirements 4, 11**

### Property 5: Git is untouched

The Archive never stages, commits, ignores or changes git settings; its two files are the only
Repo writes in this spec, and both need the user's confirmation (Requirement 12).

**Validates: Requirements 12**

### Property 6: Cerberus target and idempotency

Cerberus posts only to the open pull request recorded in the verdict, with the same head SHA
and Repo remote, and only with `event: "COMMENT"`. Omen ids already posted by the Write token's
user are omitted; if every Omen is present, no POST is sent (Requirements 14 to 17).

**Validates: Requirements 14, 15, 16, 17**

### Property 7: Text safety

Redaction and Markdown escaping happen before the Preview is hashed. Secret files are never
named in the Archive, and no result, error or Stored preview holds a Read token, Write token,
LLM key or raw remote URL (Requirements 5 and 6).

**Validates: Requirements 5, 6**

## Error Handling

All five Tools use the existing error mapping, with every message redacted, including both
Write tokens. A refused Write says why in one plain sentence and what to do next, without
writing or posting anything; the next Tool call still works (Requirement 6).

Cerberus maps GitHub failures to a message naming the adapter and status: 401 for a missing,
wrong or expired Write token; 403 for insufficient permission; 404 for a missing or invisible
pull request; 422 with GitHub's quoted error messages and a request to preview again; and
rate limits with the retry time from response headers. Tokens and raw URLs never appear
(Requirement 19).

A POST redirect is not followed. Every request has a 10-second timeout and honours the Tool's
`AbortSignal`. A timeout or network failure after sending says the review may have been
created and to preview again; the next preview reads its Markers and skips those Omens
(Requirements 17.5 and 19.2).

## Testing Strategy

Each core task has one required test, its main success path. The always-required safety tests
cover preview confirmation, byte equality, Archive-only Repo changes, Cerberus duplicate
prevention and incremental posts, planted-secret removal, and the absence of requests to real
git hosts (Requirement 23).

All tests use a temporary Hades home and the existing `hades-*` temp-folder check. Cerberus
tests use recorded, realistic GitHub responses through an injected fake `fetch`; the test
setup fails any request to another host. After the required checkpoint, the real-repo checks
exercise the Archive on a throwaway clone and Cerberus on the user's test pull request, then
record the results in `real-repo-check.md` (Requirement 24).
