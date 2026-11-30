# Spike: file moves and manual redirects on Windows

Test file: `packages/engine/test/spike/hosts-spike.test.ts` (OS temp directory only).
Command: `npx vitest run test/spike/hosts-spike.test.ts` in `packages/engine`.

- Node version: v24.4.1
- OS: Windows (PowerShell), repo on drive E:, temp directory on the OS temp path
- Root `npm run build`: passed

| # | Check | Requirement | Result |
| --- | --- | --- | --- |
| 1 | `link(a, b)` rejects with `EEXIST` when `b` exists; both files keep their bytes and mtimes | 1.1.1 | pass |
| 2 | `link(a, b)` then `unlink(a)` keeps a fixed past mtime on `b`; `a` is gone | 1.1.2 | pass |
| 3 | Fallback `copyFile(..., COPYFILE_EXCL)` + `utimes` keeps the mtime; `COPYFILE_EXCL` rejects with `EEXIST` and leaves an existing destination unchanged | 1.1.2 | pass |
| 4 | `fetch(url, { redirect: "manual" })` against a local `http` server answering `301` with `Location: /next` resolves with status 301 and `location` header `/next`; server closed in `finally` | 1.1.3 | pass |

Result: 4 of 4 tests passed. No check failed, so no fallback decision is needed
(`link` + `unlink` for no-overwrite moves and `redirect: "manual"` work as designed).
