import { unquotePath } from "../git/unquote-path.js";
import { makeSecretFileMatcher } from "./files.js";

/** Strip the `a/` or `b/` prefix git puts on diff paths. */
function stripPrefix(p: string): string {
  return p.replace(/^[ab]\//, "");
}

/** Undo git's C-style quoting, including octal byte escapes (`"a/caf\303\251"` -> `a/café`). */
const unquote = unquotePath;

/**
 * Candidate (old, new) path pairs of a `diff --git` header, or undefined when
 * the line is not a header. Quoted or space-free paths give one pair; an
 * unquoted path with spaces is ambiguous, so every split point is a candidate
 * and a Secret file in any of them marks the section.
 */
function headerPaths(line: string): [string, string][] | undefined {
  if (!line.startsWith("diff --git ")) return undefined;
  const rest = line.slice("diff --git ".length);
  const tokens = rest.match(/"(?:\\.|[^"\\])*"|\S+/g);
  if (tokens && tokens.length === 2 && tokens.join(" ").length <= rest.length) {
    const joined = /^(?:"(?:\\.|[^"\\])*"|\S+)\s+(?:"(?:\\.|[^"\\])*"|\S+)\s*$/.test(rest);
    if (joined) return [[unquote(tokens[0]!), unquote(tokens[1]!)]];
  }
  const pairs: [string, string][] = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] !== " ") continue;
    const a = rest.slice(0, i).trim();
    const b = rest.slice(i + 1).trim();
    if (a && b) pairs.push([unquote(a), unquote(b)]);
  }
  return pairs.length > 0 ? pairs : [[unquote(rest), unquote(rest)]];
}

/**
 * Remove the hunks of Secret files from a unified diff. A section headed by
 * `diff --git <old> <new>` where either path is a Secret file is replaced by
 * one line `secret file omitted: <path>` (the post-image path, or the
 * pre-image when the file was deleted). Text before the first header (for
 * example `--stat` output, which lists names only) is kept. Pure.
 */
export function omitSecretHunks(
  diff: string,
  isSecret: (path: string) => boolean = makeSecretFileMatcher(),
): { text: string; omitted: string[] } {
  const omitted: string[] = [];
  const out: string[] = [];
  let current: string[] | undefined;
  let currentSecret: string | undefined;

  const flush = () => {
    if (current === undefined) return;
    if (currentSecret !== undefined) {
      out.push(`secret file omitted: ${currentSecret}`);
      omitted.push(currentSecret);
    } else {
      for (const l of current) out.push(l);
    }
    current = undefined;
    currentSecret = undefined;
  };

  for (const line of diff.split("\n")) {
    const paths = headerPaths(line);
    if (paths !== undefined) {
      flush();
      current = [line];
      for (const [oldPath, newPath] of paths) {
        const shown =
          newPath === "/dev/null" || newPath === "dev/null"
            ? stripPrefix(oldPath)
            : stripPrefix(newPath);
        if (isSecret(stripPrefix(oldPath)) || isSecret(stripPrefix(newPath)) || isSecret(shown)) {
          currentSecret = shown;
          break;
        }
      }
      continue;
    }
    if (current === undefined) {
      out.push(line);
    } else {
      current!.push(line);
    }
  }
  flush();
  return { text: out.join("\n"), omitted };
}
