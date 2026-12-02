import { redact, redactSecrets } from "../report/redact.js";
import type { BriefFile } from "./layout.js";
import type { StoredBriefV1 } from "./brief-store.js";

const SECRET_VARIABLES = ["GITHUB_TOKEN", "HADES_GITHUB_ENTERPRISE_TOKEN", "HADES_LLM_API_KEY"] as const;

/**
 * A string redactor for everything in a brief that is not a diff line: the Host tokens and the
 * LLM key of `env` exactly, then known key formats best-effort (`redactSecrets`). It cannot
 * catch secrets in an unknown format.
 */
export function makeRedactor(env: NodeJS.ProcessEnv): (text: string) => string {
  const apiKey = env["HADES_LLM_API_KEY"]?.trim();
  const exact = SECRET_VARIABLES.map((name) => env[name]?.trim()).filter(
    (v): v is string => v !== undefined && v !== "",
  );
  return (text) => redactSecrets(exact.reduce((out, secret) => redact(out, secret), text), apiKey);
}

/**
 * Redact every text a Stored brief holds besides the diff lines (those, and the hunk function
 * contexts, are redacted line by line when the diff is read): Source texts, echo texts, commit
 * subjects, excerpts, Escaped soul subjects, history warnings, pull request title and body, and
 * every warning. Pure: the input is not changed.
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
