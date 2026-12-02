import { describe, expect, it } from "vitest";
import { computeLayout, renderPage, type PageHunk } from "../src/review/layout.js";
import { briefFile, makeBrief } from "./helpers/judgment-brief.js";

const KIB = 1024;

describe("layout: core", () => {
  it("the design's worked example: three pages, a split hunk, an index-only Lockfile", () => {
    // PAGE_MAX 60 KiB, envelope 6 KiB on every page plus 3 KiB on page 1, as in the design.
    const files = [
      briefFile({ path: "src/pay.ts", score: 5, headerKib: 4, hunks: [10, 12] }),
      briefFile({ path: "src/big.ts", score: 2, headerKib: 2, hunks: [70] }),
      briefFile({ path: "src/util.ts", score: 0, headerKib: 1, hunks: [3] }),
      briefFile({ path: "package-lock.json", extra: { lockfile: true, hunks: [] } }),
    ];
    const brief = makeBrief("E:\\repo", files);
    brief.layout = computeLayout(brief, {
      pageMax: 60 * KIB,
      unitMax: 40 * KIB,
      envelope: { first: 9 * KIB, other: 6 * KIB },
    });

    expect(brief.layout).toHaveLength(3);
    const kinds = (page: number): string[] =>
      brief.layout[page]!.map((p) =>
        p.kind === "index" ? "index" : p.kind === "header" ? `header:${p.file}` : `hunk:${p.file}.${p.hunk}${p.part ? `#${p.part}/${p.of}` : ""}`,
      );
    expect(kinds(0)).toEqual(["index", "header:0", "hunk:0.0", "hunk:0.1"]);
    expect(kinds(1)).toEqual(["header:1", "hunk:1.0#1/2"]);
    expect(kinds(2)).toEqual(["hunk:1.0#2/2", "header:2", "hunk:2.0"]);

    const pages = [1, 2, 3].map((n) => renderPage(brief, n));
    // The index lists every file; the Lockfile has no page and says why.
    expect(pages[0]!.index.map((e) => [e.path, e.page])).toEqual([
      ["src/pay.ts", 1], ["src/big.ts", 2], ["src/util.ts", 3], ["package-lock.json", null],
    ]);
    expect(pages[0]!.index[3]!.flags).toContain("lockfile");
    expect(pages[1]!.index).toEqual([]);
    // The continued part says which file and hunk it continues.
    expect(pages[2]!.files[0]!.hunks[0]!.continues).toEqual({ file: "src/big.ts", hunk: 0, part: 2, of: 2 });
    expect(pages[1]!.files[0]!.hunks[0]!.continues).toBeUndefined();
    expect(pages.map((p) => [p.page, p.pageCount, p.nextPage?.page ?? null])).toEqual([[1, 3, 2], [2, 3, 3], [3, 3, null]]);
    for (const page of pages) expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(60 * KIB);

    // Joining the parts of each hunk in page order gives back the Stored brief exactly.
    const joined = new Map<string, PageHunk["lines"]>();
    for (const page of pages) {
      for (const file of page.files) {
        for (const hunk of file.hunks) {
          const key = `${file.path}:${hunk.index}`;
          joined.set(key, [...(joined.get(key) ?? []), ...hunk.lines]);
        }
      }
    }
    files.forEach((file) =>
      file.hunks.forEach((hunk, i) => expect(joined.get(`${file.path}:${i}`), `${file.path}:${i}`).toEqual(hunk.lines)),
    );
    // A page never changes: rendering twice gives the same content.
    expect(JSON.stringify(renderPage(brief, 2))).toBe(JSON.stringify(pages[1]));
  });
});
