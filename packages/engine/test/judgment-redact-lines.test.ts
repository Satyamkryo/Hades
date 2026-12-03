import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { DiffFile, DiffLine, Hunk } from "../src/review/diff-parse.js";
import { makeSecretRedactor } from "../src/secrets/redact.js";
import { redactFiles, redactHunks, redactLines } from "../src/review/redact-lines.js";

// Key-shaped values are built at run time from parts, never stored as one literal.
const ghToken = ["gh", "p_"].join("") + "a1B2".repeat(9);
const awsKey = ["AK", "IA"].join("") + ["IOSF", "ODNN", "7EXA", "MPLE"].join("");
const skKey = ["sk", "-"].join("") + "x9Y8".repeat(8);
const patToken = ["github", "_pat_"].join("") + "Ab1_".repeat(8);

const added = (text: string, n: number): DiffLine => ({ kind: "added", text, new: n });
const text = (lines: DiffLine[]): string[] => lines.map((l) => l.text);

const redact = makeSecretRedactor({});

describe("redactLines", () => {
  it("leaves ordinary code alone", () => {
    const lines = [added("const x = compute(a, b);", 1), added("// keys are handled elsewhere", 2), added("", 3)];
    expect(redactLines(lines, redact)).toEqual(lines);
  });

  it("masks known key formats best-effort, keeping the rest of the line", () => {
    const out = redactLines([
      added(`token = "${ghToken}"`, 1),
      added(`pat: ${patToken}`, 2),
      added(`aws ${awsKey} end`, 3),
      added(`key=${skKey};`, 4),
    ], redact);
    expect(text(out)).toEqual(['token = "***"', "pat: ***", "aws *** end", "key=***;"]);
  });

  it("removes the Host tokens and the LLM key of the given environment exactly (not process.env)", () => {
    const redactor = makeSecretRedactor({
      GITHUB_TOKEN: "plain-token-value-1",
      HADES_GITHUB_ENTERPRISE_TOKEN: "enterprise-value-2",
      HADES_LLM_API_KEY: "my-llm-key-3",
    });
    const out = redactLines(
      [
        added("a plain-token-value-1 b", 1),
        added("enterprise-value-2", 2),
        added("my-llm-key-3 and my-llm-key-3", 3),
      ],
      redactor,
    );
    expect(text(out)).toEqual(["a *** b", "***", "*** and ***"]);
  });

  it("masks a private-key block line by line, with BEGIN and END lines, and keeps the next line", () => {
    const out = redactLines([
      added("const before = 1;", 1),
      added("-----BEGIN RSA PRIVATE KEY-----", 2),
      added("MIIEowIBAAKCAQEAxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", 3),
      added("yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy", 4),
      added("-----END RSA PRIVATE KEY-----", 5),
      added("const after = 2;", 6),
    ], redact);
    expect(text(out)).toEqual(["const before = 1;", "***", "***", "***", "***", "const after = 2;"]);
    expect(out.map((l) => l.new)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("handles other key kinds, two blocks, and BEGIN and END on one line", () => {
    for (const kind of ["OPENSSH PRIVATE KEY", "EC PRIVATE KEY", "PRIVATE KEY", "ENCRYPTED PRIVATE KEY"]) {
      const out = redactLines([
        added(`-----BEGIN ${kind}-----`, 1),
        added("secretsecretsecretsecretsecret", 2),
        added(`-----END ${kind}-----`, 3),
        added("keep", 4),
      ], redact);
      expect(text(out)).toEqual(["***", "***", "***", "keep"]);
    }
    const two = redactLines([
      added("-----BEGIN PRIVATE KEY-----", 1),
      added("aaaa", 2),
      added("-----END PRIVATE KEY-----", 3),
      added("middle", 4),
      added("-----BEGIN PRIVATE KEY-----", 5),
      added("bbbb", 6),
      added("-----END PRIVATE KEY-----", 7),
    ], redact);
    expect(text(two)).toEqual(["***", "***", "***", "middle", "***", "***", "***"]);
    const oneLine = redactLines([
      added("x = '-----BEGIN PRIVATE KEY-----abc-----END PRIVATE KEY-----'", 1),
      added("after", 2),
    ], redact);
    expect(text(oneLine)).toEqual(["***", "after"]);
  });

  it("masks to the end of the hunk when the END line is missing", () => {
    const out = redactLines([
      added("-----BEGIN PRIVATE KEY-----", 1),
      added("aaaa", 2),
      { kind: "context", text: "still hidden", base: 3, new: 3 },
    ], redact);
    expect(text(out)).toEqual(["***", "***", "***"]);
  });

  it("masks context and deleted lines too, and keeps kinds and numbers", () => {
    const lines: DiffLine[] = [
      { kind: "deleted", text: "-----BEGIN PRIVATE KEY-----", base: 7 },
      { kind: "deleted", text: "oldkeymaterial", base: 8 },
      { kind: "deleted", text: "-----END PRIVATE KEY-----", base: 9 },
      { kind: "context", text: `x ${ghToken}`, base: 10, new: 7 },
    ];
    const out = redactLines(lines, redact);
    expect(text(out)).toEqual(["***", "***", "***", "x ***"]);
    expect(out.map((l) => [l.kind, l.base, l.new])).toEqual(lines.map((l) => [l.kind, l.base, l.new]));
  });

  it("masks a lone END line and the key material right above it, but not other lines", () => {
    const out = redactLines([
      { kind: "context", text: "function unrelated() {}", base: 1, new: 1 },
      { kind: "context", text: "MIIEowIBAAKCAQEAxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", base: 2, new: 2 },
      { kind: "context", text: "Proc-Type: 4,ENCRYPTED", base: 3, new: 3 },
      { kind: "context", text: "yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy", base: 4, new: 4 },
      { kind: "context", text: "-----END RSA PRIVATE KEY-----", base: 5, new: 5 },
      { kind: "context", text: "after", base: 6, new: 6 },
    ], redact);
    expect(text(out)).toEqual(["function unrelated() {}", "***", "***", "***", "***", "after"]);
  });

  it("never changes the number, kinds or numbers of lines (property)", () => {
    const piece = fc.oneof(
      fc.string({ maxLength: 40 }),
      fc.constantFrom(
        "-----BEGIN PRIVATE KEY-----",
        "-----END PRIVATE KEY-----",
        ghToken,
        awsKey,
        "MIIEowIBAAKCAQEAxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
        "plain",
      ),
    );
    const line = fc.record({
      kind: fc.constantFrom("added", "deleted", "context" as const),
      text: fc.array(piece, { maxLength: 3 }).map((p) => p.join(" ")),
    });
    fc.assert(
      fc.property(fc.array(line, { maxLength: 30 }), (raw) => {
        const lines: DiffLine[] = raw.map((l, i) => ({ kind: l.kind as DiffLine["kind"], text: l.text, base: i + 1, new: i + 1 }));
        const out = redactLines(lines, redact);
        expect(out).toHaveLength(lines.length);
        expect(out.map((l) => [l.kind, l.base, l.new])).toEqual(lines.map((l) => [l.kind, l.base, l.new]));
        for (const l of out) {
          expect(l.text.includes("\n")).toBe(false);
          expect(l.text).not.toContain("PRIVATE KEY-----");
          expect(l.text).not.toContain(ghToken);
          expect(l.text).not.toContain(awsKey);
        }
      }),
      { numRuns: 100 },
    );
  });

  it("does not mutate its input", () => {
    const lines = [added(ghToken, 1)];
    redactLines(lines, redact);
    expect(lines[0]!.text).toBe(ghToken);
  });
});

describe("redactHunks and redactFiles", () => {
  const hunk = (lines: DiffLine[], section = ""): Hunk => ({
    baseStart: 0, baseLines: 0, newStart: 1, newLines: lines.length, section, lines,
  });

  it("redacts the function context as a whole string and resets key blocks at each hunk", () => {
    const hunks = redactHunks([
      hunk([added("-----BEGIN PRIVATE KEY-----", 1), added("aaaa", 2)], `fn(${ghToken})`),
      hunk([added("this hunk is not part of the block", 10)]),
    ], redact);
    expect(hunks[0]!.section).toBe("fn(***)");
    expect(text(hunks[0]!.lines)).toEqual(["***", "***"]);
    expect(text(hunks[1]!.lines)).toEqual(["this hunk is not part of the block"]);
    expect(hunks[0]).toMatchObject({ baseStart: 0, newStart: 1, newLines: 2 });
  });

  it("redacts files' hunks and leaves files without hunks and every other field untouched", () => {
    const withHunks: DiffFile = {
      path: "a.ts", status: "added", additions: 1, deletions: 0, untracked: true,
      hunks: [hunk([added(`k=${ghToken}`, 1)])],
    };
    const noHunks: DiffFile = { path: "b.png", status: "binary", additions: 0, deletions: 0, hunks: [] };
    const out = redactFiles([withHunks, noHunks], redact);
    expect(out[0]).toMatchObject({ path: "a.ts", untracked: true, additions: 1 });
    expect(text(out[0]!.hunks[0]!.lines)).toEqual(["k=***"]);
    expect(out[1]).toBe(noHunks);
    expect(withHunks.hunks[0]!.lines[0]!.text).toContain(ghToken);
  });
});
