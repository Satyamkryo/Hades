import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  WARD_PAGE_MAX_BYTES,
  capWarnings,
  orderForPages,
  paginate,
} from "../src/ward/layout.js";

describe("finding pages", () => {
  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch must not be called"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("splits 300 Findings into pages of at most 61,440 bytes holding every Finding once", () => {
    const findings = Array.from({ length: 300 }, (_, i) => ({
      id: `f${i + 1}`,
      scanner: "opengrep" as const,
      ruleId: "hades.js.eval-non-literal",
      severity: "ERROR",
      file: `src/f${i}.js`,
      lines: [1, 1] as [number, number],
      message: "x".repeat(1000),
    }));
    const render = (slice: typeof findings) => ({ findings: slice });
    const pages = paginate(findings, render);
    expect(pages.length).toBeGreaterThan(1);
    for (const page of pages) {
      expect(Buffer.byteLength(JSON.stringify(render(page)), "utf8")).toBeLessThanOrEqual(
        WARD_PAGE_MAX_BYTES,
      );
    }
    expect(pages.flat()).toEqual(findings);

    const mixed = [
      { id: "f1", inDiff: false },
      { id: "f2", inDiff: true },
      { id: "f3", inDiff: false },
    ];
    expect(orderForPages(mixed, "judgment").map((f) => f.id)).toEqual(["f2", "f1", "f3"]);
    expect(orderForPages(mixed, "repo").map((f) => f.id)).toEqual(["f1", "f2", "f3"]);

    const capped = capWarnings(Array.from({ length: 25 }, (_, i) => `w${i}`));
    expect(capped).toHaveLength(21);
    expect(capped[20]).toContain("5 more");
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });
});
