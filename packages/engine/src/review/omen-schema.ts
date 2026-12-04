import { z } from "zod";
import { OMEN_ID } from "./ids.js";

/** Requirement 10.1: the Omen shape. Strict: an unknown field is a bad Omen. */
const relPath = z.string().min(1).max(500);
const sha = z.string().regex(/^[0-9a-fA-F]{7,40}$/);

const evidenceRef = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("commit"), sha }).strict(),
  z.object({ kind: z.literal("echo"), sourceId: z.string().min(1).max(200) }).strict(),
  z.object({ kind: z.literal("haunted"), file: relPath }).strict(),
  z.object({ kind: z.literal("escaped"), sha }).strict(),
  z.object({ kind: z.literal("finding"), id: z.string().regex(/^f[1-9][0-9]{0,3}$/) }).strict(),
]);

const echoField = z
  .object({
    confidence: z.enum(["said", "inferred", "none"]),
    sourceId: z.string().min(1).max(200).optional(),
    text: z.string().min(1).max(600).optional(),
  })
  .strict();

export const omenFieldsSchema = z
  .object({
    file: relPath,
    side: z.enum(["new", "base"]).default("new"),
    lines: z
      .tuple([z.number().int().positive(), z.number().int().positive()])
      .refine(([a, b]) => a <= b, "lines start must be <= end"),
    // Checked as its own step so the rejection code is `invalid-severity`.
    severity: z.string(),
    title: z
      .string()
      .min(1)
      .max(120)
      .refine((t) => !/[\r\n]/.test(t), "title must be one line"),
    explanation: z.string().min(1).max(4000),
    quote: z.string().min(1).max(1000).optional(),
    evidence: z.array(evidenceRef).max(10).optional(),
    echo: echoField.optional(),
    suggestedFix: z.string().min(1).max(8000).optional(),
  })
  .strict();

export const SEVERITIES = ["critical", "warning", "nitpick"] as const;
export type Severity = (typeof SEVERITIES)[number];

export function isSeverity(value: unknown): value is Severity {
  return typeof value === "string" && (SEVERITIES as readonly string[]).includes(value);
}

/** An Evidence ref as stored in a verdict: SHAs are full, paths normalised. */
export type StoredEvidenceRef =
  | { kind: "commit"; sha: string }
  | { kind: "echo"; sourceId: string }
  | { kind: "haunted"; file: string }
  | { kind: "escaped"; sha: string }
  | { kind: "finding"; id: string; scanner: "gitleaks" | "opengrep" | "osv"; ruleId: string };

export interface OmenEcho {
  confidence: "said" | "inferred" | "none";
  sourceId?: string;
  text?: string;
}

/** An accepted Omen's own fields (Requirement 10.1), with the Evidence refs resolved. */
export interface Omen {
  file: string;
  side: "new" | "base";
  lines: [number, number];
  severity: Severity;
  title: string;
  explanation: string;
  quote?: string;
  evidence?: StoredEvidenceRef[];
  echo?: OmenEcho;
  suggestedFix?: string;
}

/** An Omen as a verdict file holds it. */
export type StoredOmen = Omen & { id: string; acceptedAt: string };

export type RejectCode =
  | "unknown-judgment"
  | "expired"
  | "invalid-field"
  | "invalid-severity"
  | "secret-file"
  | "file-not-in-diff"
  | "lines-not-in-diff"
  | "quote-mismatch"
  | "unknown-evidence"
  | "invalid-echo"
  | "duplicate";

export interface Rejection {
  index: number;
  code: RejectCode;
  reason: string;
}

const storedRef = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("commit"), sha: z.string().regex(/^[0-9a-f]{40}$/) }).strict(),
  z.object({ kind: z.literal("echo"), sourceId: z.string() }).strict(),
  z.object({ kind: z.literal("haunted"), file: z.string() }).strict(),
  z.object({ kind: z.literal("escaped"), sha: z.string().regex(/^[0-9a-f]{40}$/) }).strict(),
  z
    .object({
      kind: z.literal("finding"),
      id: z.string().regex(/^f[1-9][0-9]{0,3}$/),
      scanner: z.enum(["gitleaks", "opengrep", "osv"]),
      ruleId: z.string(),
    })
    .strict(),
]);

/** What a verdict file holds for one Omen. Used by the verdict reader. */
export const storedOmenSchema = z
  .object({
    id: z.string().regex(OMEN_ID),
    acceptedAt: z.string(),
    file: z.string(),
    side: z.enum(["new", "base"]),
    lines: z.tuple([z.number().int().positive(), z.number().int().positive()]),
    severity: z.enum(SEVERITIES),
    title: z.string(),
    explanation: z.string(),
    quote: z.string().optional(),
    evidence: z.array(storedRef).optional(),
    echo: echoField.optional(),
    suggestedFix: z.string().optional(),
  })
  .strict();
