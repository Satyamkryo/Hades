import {
  BEGIN_PRIVATE_KEY,
  END_PRIVATE_KEY,
  KEY_MATERIAL_LINE,
  KNOWN_KEY_FORMATS,
} from "./formats.js";

export const MASK = "***";

/**
 * Exact values removed from every output. Later specs extend this list
 * (for example Phantom credentials).
 */
export const SECRET_ENV_NAMES = [
  "GITHUB_TOKEN",
  "HADES_GITHUB_ENTERPRISE_TOKEN",
  "HADES_GITHUB_WRITE_TOKEN",
  "HADES_GITHUB_ENTERPRISE_WRITE_TOKEN",
  "HADES_LLM_API_KEY",
] as const;

export interface SecretRedactor {
  /** One string; line breaks are never added or removed. */
  text(value: string): string;
  /**
   * A list of lines (no line breaks inside items); key blocks are tracked
   * across items.
   */
  lines(values: readonly string[]): string[];
}

/**
 * The Shared redaction helper: one place that removes secrets from everything
 * Hades shows or saves.
 *
 * - Exact values (the trimmed, non-blank `SECRET_ENV_NAMES` entries of `env`
 *   plus `extra`, longest first) are replaced with `***`, repeating until none
 *   is left (at most 10 rounds, then the affected lines become `***`).
 *   A value that itself holds line breaks is masked per line part, so the
 *   number of line breaks never changes.
 * - Private-key blocks are masked line by line, including a block that starts
 *   or ends outside the given text (a BEGIN with no END masks to the end; an
 *   END with no BEGIN masks itself plus the key-material lines above it).
 * - Known key formats are replaced best-effort.
 *
 * Known gap: secrets in an unknown format are not caught.
 */
export function makeSecretRedactor(
  env: NodeJS.ProcessEnv = process.env,
  extra: readonly string[] = [],
): SecretRedactor {
  const needles = collectNeedles(env, extra);

  function text(value: string): string {
    const originalParts = value.split("\n");
    const blockMask = computeBlockMask(originalParts);
    const afterExact = redactExact(value, needles);
    const parts = afterExact.split("\n");
    if (parts.length !== originalParts.length) {
      return maskBlocksAndFormats(parts).join("\n");
    }
    return applyMaskAndFormats(parts, blockMask).join("\n");
  }

  function lines(values: readonly string[]): string[] {
    const blockMask = computeBlockMask(values);
    const afterExact = values.map((v) => redactExact(v, needles));
    return applyMaskAndFormats(afterExact, blockMask);
  }

  return { text, lines };
}

function collectNeedles(
  env: NodeJS.ProcessEnv,
  extra: readonly string[],
): string[] {
  const raw: string[] = [];
  for (const name of SECRET_ENV_NAMES) {
    const value = env[name]?.trim();
    if (value !== undefined && value !== "") raw.push(value);
  }
  for (const item of extra) {
    const value = item.trim();
    if (value !== "") raw.push(value);
  }
  // A multi-line value is masked per line part so line breaks are preserved.
  // Blank parts are skipped: masking every space would destroy the text.
  const needles: string[] = [];
  for (const value of raw) {
    if (value.includes("\n") || value.includes("\r")) {
      for (const part of value.split(/\r\n|\r|\n/)) {
        if (part !== "" && part.trim() !== "") needles.push(part);
      }
    } else {
      needles.push(value);
    }
  }
  needles.sort((a, b) => b.length - a.length);
  return needles;
}

function redactExact(input: string, needles: readonly string[]): string {
  let out = input;
  for (const needle of needles) {
    if (needle === "") continue;
    let converged = false;
    for (let i = 0; i < 10; i++) {
      if (!out.includes(needle)) {
        converged = true;
        break;
      }
      out = out.split(needle).join(MASK);
    }
    if (!converged && out.includes(needle)) {
      // Would join lines if returned as one MASK; keep the line structure.
      return out
        .split("\n")
        .map((part) => (part.endsWith("\r") ? `${MASK}\r` : MASK))
        .join("\n");
    }
  }
  return out;
}

function maskBlocksAndFormats(items: readonly string[]): string[] {
  const out: string[] = [];
  let inBlock = false;
  for (const rawLine of items) {
    let current: string;
    if (inBlock) {
      current = withCarriage(rawLine, MASK);
      if (END_PRIVATE_KEY.test(rawLine)) inBlock = false;
    } else if (BEGIN_PRIVATE_KEY.test(rawLine)) {
      current = withCarriage(rawLine, MASK);
      if (!END_PRIVATE_KEY.test(rawLine)) inBlock = true;
    } else if (END_PRIVATE_KEY.test(rawLine)) {
      current = withCarriage(rawLine, MASK);
      for (let i = out.length - 1; i >= 0; i--) {
        if (!isKeyMaterialLine(out[i]!)) break;
        out[i] = withCarriage(out[i]!, MASK);
      }
    } else {
      current = rawLine;
      for (const pattern of KNOWN_KEY_FORMATS) {
        pattern.lastIndex = 0;
        current = current.replace(pattern, MASK);
      }
    }
    out.push(current);
  }
  return out;
}

/**
 * Which lines are private-key block lines, decided from the original input
 * before exact-value replacement. Mirrors `maskBlocksAndFormats` (including
 * diff-prefixed key-material above a lone END), so block-masking decisions
 * survive `redactExact`.
 */
function computeBlockMask(items: readonly string[]): boolean[] {
  const mask: boolean[] = new Array(items.length).fill(false);
  let inBlock = false;
  for (let idx = 0; idx < items.length; idx++) {
    const rawLine = items[idx]!;
    if (inBlock) {
      mask[idx] = true;
      if (END_PRIVATE_KEY.test(rawLine)) inBlock = false;
    } else if (BEGIN_PRIVATE_KEY.test(rawLine)) {
      mask[idx] = true;
      if (!END_PRIVATE_KEY.test(rawLine)) inBlock = true;
    } else if (END_PRIVATE_KEY.test(rawLine)) {
      mask[idx] = true;
      for (let i = idx - 1; i >= 0; i--) {
        if (!isKeyMaterialLine(items[i]!)) break;
        mask[i] = true;
      }
    }
  }
  return mask;
}

/** Apply precomputed block decisions, then known key formats outside blocks. */
function applyMaskAndFormats(items: readonly string[], blockMask: readonly boolean[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < items.length; i++) {
    const rawLine = items[i]!;
    if (blockMask[i] === true) {
      out.push(withCarriage(rawLine, MASK));
      continue;
    }
    let current = rawLine;
    for (const pattern of KNOWN_KEY_FORMATS) {
      pattern.lastIndex = 0;
      current = current.replace(pattern, MASK);
    }
    out.push(current);
  }
  return out;
}

/**
 * A key-material line matches when EITHER the raw line or the line with one
 * diff prefix stripped matches: a base64 body line can itself start with
 * `+`, so stripping first would drop a significant character on a 16-char
 * body, while a context/added/removed diff prefix must be ignored.
 */
function isKeyMaterialLine(line: string): boolean {
  return KEY_MATERIAL_LINE.test(stripCarriage(line)) || KEY_MATERIAL_LINE.test(stripForKeyMaterial(line));
}

/**
 * Line content for key-material matching without a single diff prefix
 * (` ` context, `+` added, `-` removed), so key body lines inside a diff
 * hunk are still recognized above a lone END marker.
 */
function stripForKeyMaterial(line: string): string {
  const noCarriage = line.endsWith("\r") ? line.slice(0, -1) : line;
  if (noCarriage.startsWith(" ") || noCarriage.startsWith("+") || noCarriage.startsWith("-")) {
    return noCarriage.slice(1);
  }
  return noCarriage;
}

function stripCarriage(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

function withCarriage(original: string, replacement: string): string {
  return original.endsWith("\r") ? `${replacement}\r` : replacement;
}
