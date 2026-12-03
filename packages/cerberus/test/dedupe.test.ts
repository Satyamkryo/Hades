import { describe, expect, it } from "vitest";
import { dedupePostedOmens } from "../src/index.js";

const JUDGMENT = "j-abcdef012345-0123456789abcdef";

describe("dedupe posted omens", () => {
  it("Omens already in the own user's Markers are left out", () => {
    const comments = [
      {
        id: 1,
        url: "https://fake.invalid/c1",
        path: "a.js",
        line: 1,
        side: "RIGHT",
        body: `old\n<!-- hades-cerberus:v1 judgment=${JUDGMENT} omen=o1 -->`,
        login: "hades-bot",
      },
      {
        id: 2,
        url: "https://fake.invalid/c2",
        path: "a.js",
        line: 2,
        side: "RIGHT",
        body: `other\n<!-- hades-cerberus:v1 judgment=${JUDGMENT} omen=o2 -->`,
        login: "someone-else",
      },
    ];
    const reviews = [
      {
        id: 10,
        url: "https://fake.invalid/r10",
        body: `earlier\n<!-- hades-cerberus:v1 judgment=${JUDGMENT} review body-omens=o3 -->`,
        login: "hades-bot",
        state: "COMMENTED",
        commitId: null,
      },
    ];
    const own = dedupePostedOmens(JUDGMENT, comments, reviews, "hades-bot");
    expect([...own.posted].sort()).toEqual(["o1", "o3"]);
    expect(own.warnings).toEqual([]);
    expect(own.earlierUrl).toBe("https://fake.invalid/c1");

    const anyAuthor = dedupePostedOmens(JUDGMENT, comments, reviews, null);
    expect([...anyAuthor.posted].sort()).toEqual(["o1", "o2", "o3"]);
    expect(anyAuthor.warnings).toHaveLength(1);
  });
});
