import { z } from "zod";

/** String caps for the Activity event schema. */
const TEXT_MAX = 300;
const PATH_MAX = 512;
const NAME_MAX = 64;

const textField = z.string().max(TEXT_MAX);
const pathField = z.string().max(PATH_MAX);
const nameField = z.string().max(NAME_MAX);

const scalarField = z.union([z.string().max(PATH_MAX), z.number(), z.boolean()]);

const repoRefSchema = z
  .object({ id: z.string().regex(/^[0-9a-f]{16}$/), name: nameField })
  .strict();

const placementSchema = z.union([
  z
    .object({
      omenId: z.string().max(NAME_MAX),
      path: pathField,
      line: z.number().int(),
      startLine: z.number().int().optional(),
      side: z.string().max(16),
    })
    .strict(),
  z.object({ omenId: z.string().max(NAME_MAX), body: z.literal(true) }).strict(),
]);

const cerberusFieldsSchema = z
  .object({
    judgmentId: z.string().max(NAME_MAX),
    pr: z.number().int(),
    status: z.string().max(NAME_MAX).optional(),
    reviewUrl: z.string().max(PATH_MAX).optional(),
    placements: z.array(placementSchema).max(100).optional(),
  })
  .strict();

const baseFields = {
  v: z.literal(1),
  seq: z.number().int().positive(),
  at: z.string().min(1).max(NAME_MAX),
  session: z.string().min(1).max(NAME_MAX),
};

export const activityEventSchema = z.discriminatedUnion("kind", [
  z
    .object({
      ...baseFields,
      kind: z.literal("session-start"),
      number: z.number().int().nonnegative(),
      mode: z.enum(["auto", "manual", "off"]),
    })
    .strict(),
  z
    .object({
      ...baseFields,
      kind: z.literal("tool-start"),
      callId: z.string().min(1).max(NAME_MAX),
      tool: nameField,
      repo: repoRefSchema.optional(),
      inputs: z.record(z.string().max(NAME_MAX), scalarField),
    })
    .strict(),
  z
    .object({
      ...baseFields,
      kind: z.literal("phase"),
      callId: z.string().min(1).max(NAME_MAX),
      step: nameField,
      fields: z.record(z.string().max(NAME_MAX), scalarField),
    })
    .strict(),
  z
    .object({
      ...baseFields,
      kind: z.literal("peek"),
      callId: z.string().min(1).max(NAME_MAX),
      what: pathField,
      peekKind: z.enum(["file", "commit", "pr", "scanner"]),
      tag: z.string().max(NAME_MAX).optional(),
    })
    .strict(),
  z
    .object({
      ...baseFields,
      kind: z.literal("tool-end"),
      callId: z.string().min(1).max(NAME_MAX),
      outcome: z.enum(["ok", "error", "cancelled"]),
      durationMs: z.number().int().nonnegative(),
      counts: z.record(z.string().max(NAME_MAX), z.number().int()),
      error: textField.optional(),
      cerberus: cerberusFieldsSchema.optional(),
    })
    .strict(),
  z
    .object({
      ...baseFields,
      kind: z.literal("warning"),
      callId: z.string().min(1).max(NAME_MAX).optional(),
      text: textField,
    })
    .strict(),
]);

export type ActivityEvent = z.infer<typeof activityEventSchema>;

/** Everything `emit()` fills in itself. */
export type ActivityInput =
  | { kind: "session-start"; number: number; mode: "auto" | "manual" | "off" }
  | {
      kind: "tool-start";
      callId: string;
      tool: string;
      repo?: { id: string; name: string };
      inputs: Record<string, string | number | boolean>;
    }
  | { kind: "phase"; callId: string; step: string; fields: Record<string, string | number | boolean> }
  | { kind: "peek"; callId: string; what: string; peekKind: "file" | "commit" | "pr" | "scanner"; tag?: string }
  | {
      kind: "tool-end";
      callId: string;
      outcome: "ok" | "error" | "cancelled";
      durationMs: number;
      counts: Record<string, number>;
      error?: string;
      cerberus?: {
        judgmentId: string;
        pr: number;
        status?: string;
        reviewUrl?: string;
        placements?: (
          | { omenId: string; path: string; line: number; startLine?: number; side: string }
          | { omenId: string; body: true }
        )[];
      };
    }
  | { kind: "warning"; callId?: string; text: string };
