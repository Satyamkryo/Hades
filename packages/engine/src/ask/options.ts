import path from "node:path";
import { z } from "zod";
import { HadesConfigError } from "../errors.js";

export interface AskHistoryOptions {
  /**
   * Read history as of this commit instead of HEAD: a full 40-character lower-case SHA. Log,
   * blame and symbol reads start there, cache keys use it as they use HEAD, and the answer's
   * `headSha` is this commit.
   */
  at?: string;
  lines?: [number, number];
  symbol?: string;
  maxCommits?: number;
  excerptChars?: number;
  /** Default: 100 with the repo host's own token, else 30 (filled in by `askHistory`). 0 turns host reads off. */
  maxHostRequests?: number;
  hostTimeoutMs?: number;
  hostTtlMs?: number;
  maxLlmChecks?: number;
}

export interface ResolvedAskOptions {
  at?: string;
  lines?: [number, number];
  symbol?: string;
  maxCommits: number;
  excerptChars: number;
  /** Undefined when not given: `askHistory` picks 30 or 100 once the repo's host is known. */
  maxHostRequests?: number;
  hostTimeoutMs: number;
  hostTtlMs: number;
  maxLlmChecks: number;
}

const positiveInt = z.number().int().positive();
/** 0 turns the feature off (host context, LLM echoes). */
const nonNegativeInt = z.number().int().min(0);

const askOptionsSchema = z
  .object({
    at: z
      .string()
      .regex(/^[0-9a-f]{40}$/, { message: "at must be a full 40-character lower-case commit SHA" })
      .optional(),
    lines: z
      .tuple([positiveInt, positiveInt])
      .refine(([start, end]) => start <= end, {
        message: "lines start must be <= end",
      })
      .optional(),
    symbol: z
      .string()
      .min(1)
      .max(200)
      .refine((s) => !/[:\n\r\0]/.test(s), {
        message: 'symbol must not contain ":", newline or NUL',
      })
      .optional(),
    maxCommits: positiveInt.default(50),
    excerptChars: positiveInt.default(4000),
    maxHostRequests: nonNegativeInt.optional(),
    hostTimeoutMs: positiveInt.default(10_000),
    hostTtlMs: positiveInt.default(86_400_000),
    maxLlmChecks: nonNegativeInt.default(5),
  })
  .strict();

/** Validate options and fill defaults. Throws HadesConfigError before any git call. */
export function resolveAskOptions(input: AskHistoryOptions = {}): ResolvedAskOptions {
  const parsed = askOptionsSchema.safeParse(input);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((i) => `${i.path.join(".") || "options"}: ${i.message}`)
      .join("; ");
    throw new HadesConfigError(`Invalid options: ${detail}`);
  }
  return parsed.data;
}

/**
 * Normalise a user-supplied target file to a repo-relative path with `/`
 * separators. Rejects empty and absolute paths (checked with both POSIX and
 * Windows rules, so `C:\\x` and UNC paths fail everywhere) and anything that
 * escapes the repo root. The file does not have to exist: deleted files have
 * history too. Throws HadesConfigError before any git call.
 */
export function normalizeTargetFile(_repoRoot: string, file: string): string {
  if (file === "") {
    throw new HadesConfigError("Invalid file: path is empty");
  }
  if (path.posix.isAbsolute(file) || path.win32.isAbsolute(file)) {
    throw new HadesConfigError("Invalid file: absolute paths are not allowed");
  }
  const normalised = path.posix.normalize(file.replace(/\\/g, "/"));
  if (normalised === "." || normalised === ".." || normalised.startsWith("../")) {
    throw new HadesConfigError("Invalid file: path escapes the repo");
  }
  return normalised;
}
