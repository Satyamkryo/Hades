import type { BriefFile } from "./layout.js";
import type { StoredBriefV1 } from "./brief-store.js";

/**
 * Redact every text a Stored brief holds besides the diff lines (those, and the hunk function
 * contexts, are redacted line by line when the diff is read): Source texts, echo texts, commit
 * subjects, excerpts, Escaped soul subjects, history warnings, pull request title and body, and
 * every warning. Pure: the input is not changed.
 *
 * The redactor is the Shared helper's string form (`makeSecretRedactor(env).text`).
 */
export function redactBrief(brief: StoredBriefV1, r: (text: string) => string): StoredBriefV1 {
  const files: BriefFile[] = brief.files.map((file) => {
    const out: BriefFile = {
      ...file,
      escapedSouls: file.escapedSouls.map((s) => ({ ...s, subject: r(s.subject) })),
    };
    if (file.symlink?.target !== undefined) out.symlink = { target: r(file.symlink.target) };
    if (file.history !== undefined) {
      out.history = {
        ...file.history,
        echoes: file.history.echoes.map((e) => ({ ...e, text: r(e.text) })),
        commits: file.history.commits.map((c) => ({ ...c, subject: r(c.subject) })),
        excerpts: file.history.excerpts.map((x) => ({ ...x, diff: r(x.diff) })),
        warnings: file.history.warnings.map(r),
      };
    }
    return out;
  });
  const out: StoredBriefV1 = {
    ...brief,
    files,
    commits: brief.commits.map((c) => ({ ...c, subject: r(c.subject) })),
    shown: { ...brief.shown, sources: brief.shown.sources.map((s) => ({ ...s, text: r(s.text) })) },
    warnings: brief.warnings.map(r),
  };
  if (brief.pr !== undefined) out.pr = { ...brief.pr, title: r(brief.pr.title), body: r(brief.pr.body) };
  return out;
}
