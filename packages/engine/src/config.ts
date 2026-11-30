import { z } from "zod";
import { HadesConfigError } from "./errors.js";
import type { LlmClient } from "./llm/types.js";
import type { SummonLabel } from "./report/types.js";

export interface ResurrectOptions {
  testCommand?: string;
  timeoutMs?: number;
  /** Host-chosen fixes: 1-50 full or short (7-40 hex) SHAs, matched against the scan. */
  shas?: string[];
  limit?: number;
  maxCommits?: number;
  maxLlmChecks?: number;
  extraTestPatterns?: string[];
  extraNonCodePatterns?: string[];
  installCommand?: string;
  installTimeoutMs?: number;
  alwaysInstall?: boolean;
  excerptChars?: number;
  /** Rerun failing tests this many times (0..3). Reruns are an optional feature. */
  rerunOnFail?: number;
  /** Ask the LLM for a Suggested test per Escaped soul (default false). */
  suggestTests?: boolean;
  /** At most this many Suggested tests are asked for (1-50, default 5). */
  maxTestSuggestions?: number;
}

export interface ResolvedOptions {
  testCommand: string;
  timeoutMs: number;
  shas?: string[];
  limit?: number;
  maxCommits: number;
  maxLlmChecks: number;
  extraTestPatterns: string[];
  extraNonCodePatterns: string[];
  installCommand?: string;
  installTimeoutMs: number;
  alwaysInstall: boolean;
  excerptChars: number;
  rerunOnFail: number;
  suggestTests: boolean;
  maxTestSuggestions: number;
}

export interface ResurrectDeps {
  /** `null` turns the engine's own LLM off, even when `HADES_LLM_*` is set. */
  llm?: LlmClient | null;
  signal?: AbortSignal;
  onProgress?: (event: ProgressEvent) => void;
}

/** Progress phases of a Summoning, for hosts that show progress notifications. */
export type ProgressEvent =
  | { phase: "scan"; commitsScanned: number; candidates: number }
  | { phase: "baseline" }
  | { phase: "choose"; confirmation: "host" | "rules" | "llm" }
  | { phase: "summon"; state: "start"; index: number; total: number; sha: string }
  | { phase: "summon"; state: "done"; index: number; total: number; sha: string; label: SummonLabel }
  | { phase: "done" };

export const DEFAULT_OPTIONS = {
  testCommand: "npm test",
  timeoutMs: 120_000,
  maxCommits: 500,
  maxLlmChecks: 50,
  installTimeoutMs: 600_000,
  alwaysInstall: false,
  excerptChars: 4000,
  rerunOnFail: 0,
  suggestTests: false,
  maxTestSuggestions: 5,
} as const;

const positiveInt = z.number().int().positive();
const nonEmpty = z.string().trim().min(1);

const optionsSchema = z
  .object({
    testCommand: nonEmpty.default(DEFAULT_OPTIONS.testCommand),
    timeoutMs: positiveInt.default(DEFAULT_OPTIONS.timeoutMs),
    shas: z
      .array(z.string().regex(/^[0-9a-f]{7,40}$/i))
      .min(1)
      .max(50)
      .transform((arr) => arr.map((s) => s.toLowerCase()))
      .optional(),
    limit: positiveInt.optional(),
    maxCommits: positiveInt.default(DEFAULT_OPTIONS.maxCommits),
    maxLlmChecks: positiveInt.default(DEFAULT_OPTIONS.maxLlmChecks),
    extraTestPatterns: z.array(nonEmpty).default([]),
    extraNonCodePatterns: z.array(nonEmpty).default([]),
    installCommand: nonEmpty.optional(),
    installTimeoutMs: positiveInt.default(DEFAULT_OPTIONS.installTimeoutMs),
    alwaysInstall: z.boolean().default(DEFAULT_OPTIONS.alwaysInstall),
    excerptChars: positiveInt.default(DEFAULT_OPTIONS.excerptChars),
    rerunOnFail: z.number().int().min(0).max(3).default(DEFAULT_OPTIONS.rerunOnFail),
    suggestTests: z.boolean().default(DEFAULT_OPTIONS.suggestTests),
    maxTestSuggestions: z.number().int().min(1).max(50).default(DEFAULT_OPTIONS.maxTestSuggestions),
  })
  .strict()
  .refine((o) => !o.alwaysInstall || o.installCommand !== undefined, {
    message: "alwaysInstall requires installCommand",
    path: ["alwaysInstall"],
  });

/** Validate options and fill defaults. Throws HadesConfigError before any git command runs. */
export function resolveOptions(input: ResurrectOptions = {}): ResolvedOptions {
  const parsed = optionsSchema.safeParse(input);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((i) => `${i.path.join(".") || "options"}: ${i.message}`)
      .join("; ");
    throw new HadesConfigError(`Invalid options: ${detail}`);
  }
  return parsed.data as ResolvedOptions;
}
