import { z } from "zod";

/** Test context of an Escaped soul, as returned by `resurrect` and `resurrection_report`. */
export const testContextSchema = z.object({
  sha: z.string(),
  message: z.string(),
  filesReverted: z.array(z.string()),
  fixDiff: z.string(),
  fixDiffTruncated: z.boolean(),
  testCommand: z.string(),
  relatedTests: z.array(z.string()),
});

/** A test the engine's LLM suggested. Shown only: `added` is always false. */
export const suggestedTestSchema = z.object({
  path: z.string(),
  code: z.string(),
  explanation: z.string(),
  added: z.literal(false),
  verification: z.literal("not-run"),
  verificationReason: z.string().optional(),
  codeOmitted: z.boolean().optional(),
});

export const SUGGESTED_TESTS_NOTE = "Hades shows suggested tests; it never adds them to your repo.";
