import { Buffer } from "node:buffer";

const SIMPLE_ESCAPES: Record<string, string> = {
  a: "\x07",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
  '"': '"',
  "\\": "\\",
};

/**
 * Undo git's C-style path quoting (`-c core.quotePath=false` still quotes
 * paths holding `"`, `\` or control characters): `"a\"b"` → `a"b`, octal
 * bytes → UTF-8 text. Unquoted paths pass through untouched.
 */
export function unquotePath(path: string): string {
  if (path.length < 2 || !path.startsWith('"') || !path.endsWith('"')) {
    return path;
  }
  const body = path.slice(1, -1);
  const parts: Buffer[] = [];
  let textStart = 0;
  let i = 0;
  const flushText = (end: number): void => {
    if (end > textStart) {
      parts.push(Buffer.from(body.slice(textStart, end), "utf8"));
    }
  };
  while (i < body.length) {
    if (body[i] !== "\\") {
      i += 1;
      continue;
    }
    const next = body[i + 1];
    if (next === undefined) {
      break;
    }
    const simple = SIMPLE_ESCAPES[next];
    if (simple !== undefined) {
      flushText(i);
      parts.push(Buffer.from(simple, "utf8"));
      i += 2;
      textStart = i;
    } else if (next >= "0" && next <= "7") {
      const octal = body.slice(i + 1, i + 4);
      if (/^[0-7]{1,3}$/.test(octal)) {
        flushText(i);
        parts.push(Buffer.from([Number.parseInt(octal, 8)]));
        i += 1 + octal.length;
        textStart = i;
      } else {
        i += 1;
      }
    } else {
      // Not one of git's escapes: keep both characters as-is.
      i += 2;
    }
  }
  flushText(body.length);
  return Buffer.concat(parts).toString("utf8");
}
