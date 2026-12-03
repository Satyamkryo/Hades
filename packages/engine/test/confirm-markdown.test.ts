import { describe, expect, it } from "vitest";
import { buildCommentMarker, parseMarker } from "../src/confirm/markers.js";
import { escapeMarkdownText, fencedDiff, QUOTED_LABEL } from "../src/confirm/markdown.js";

describe("confirm markdown", () => {
  it("escapes an omen-like text so no marker parses, and a built comment marker parses back", () => {
    // A valid judgment id shape, built from parts (not a secret of any kind).
    const judgmentId = `j-${"abcdef123456"}-${"0011223344556677"}`;
    const marker = buildCommentMarker(judgmentId, "o1");
    const omenLike = [
      "Fix from @octocat fixes #12, see owner/repo#3 and GH-4",
      marker,
      "Use `code` and ```fences``` here",
      "[link](https://example.test) and *emphasis*",
    ].join("\n");

    const escaped = escapeMarkdownText(omenLike);
    expect(escaped).not.toContain("@octocat");
    expect(escaped).not.toContain("#12");
    expect(escaped).not.toContain("repo#3");
    expect(escaped).not.toContain("GH-4");
    expect(escaped).not.toContain("```");
    expect(escaped).not.toContain(marker);
    // The mention and issue breaks use a zero-width joiner (checked by code point, not a literal).
    expect([...escaped].some((char) => char.codePointAt(0) === 0x200d)).toBe(true);
    for (const line of escaped.split("\n")) {
      expect(parseMarker(line)).toBeNull();
    }

    const block = fencedDiff("a ``` b");
    expect(block.startsWith("````diff\n")).toBe(true);
    expect(block.endsWith("\n````")).toBe(true);

    expect(parseMarker(marker)).toEqual({ kind: "cerberus-comment", judgmentId, omenId: "o1" });
    expect(QUOTED_LABEL).toContain("untrusted data");
  });
});
