import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { HadesConfigError } from "../src/errors.js";
import {
  JUDGMENT_ID,
  OMEN_ID,
  assertJudgmentId,
  createJudgmentId,
  isJudgmentId,
  judgmentIdTime,
  omenId,
} from "../src/review/ids.js";

describe("createJudgmentId", () => {
  it("has the documented format: j- + 12 hex time + - + 16 hex random, 31 characters", () => {
    const id = createJudgmentId(1_700_000_000_000);
    expect(id).toMatch(JUDGMENT_ID);
    expect(id).toHaveLength(31);
    expect(id.slice(0, 2)).toBe("j-");
    expect(id.slice(2, 14)).toBe((1_700_000_000_000).toString(16).padStart(12, "0"));
    expect(id[14]).toBe("-");
  });

  it("uses the current time by default and fresh randomness each time", () => {
    const before = Date.now();
    const a = createJudgmentId();
    const b = createJudgmentId();
    expect(judgmentIdTime(a)).toBeGreaterThanOrEqual(before);
    expect(judgmentIdTime(a)).toBeLessThanOrEqual(Date.now());
    expect(a).not.toBe(b);
  });

  it("makes name order equal creation order (time order), whatever the random part", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 2 ** 48 - 2 }),
        fc.integer({ min: 1, max: 2 ** 40 }),
        (t, delta) => {
          const later = Math.min(t + delta, 2 ** 48 - 1);
          fc.pre(later > t);
          expect(createJudgmentId(t) < createJudgmentId(later)).toBe(true);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("round-trips the time and rejects times that do not fit", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 2 ** 48 - 1 }), (t) => {
        expect(judgmentIdTime(createJudgmentId(t))).toBe(t);
      }),
      { numRuns: 100 },
    );
    expect(() => createJudgmentId(-1)).toThrow(RangeError);
    expect(() => createJudgmentId(2 ** 48)).toThrow(RangeError);
    expect(() => createJudgmentId(1.5)).toThrow(RangeError);
    expect(() => createJudgmentId(Number.NaN)).toThrow(RangeError);
  });
});

describe("assertJudgmentId", () => {
  it("accepts every created id", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 2 ** 48 - 1 }), (t) => {
        const id = createJudgmentId(t);
        expect(isJudgmentId(id)).toBe(true);
        expect(() => assertJudgmentId(id)).not.toThrow();
      }),
      { numRuns: 100 },
    );
  });

  it("rejects paths, traversal, wrong case, wrong length and non-strings with the unknown-id error", () => {
    const good = createJudgmentId(1);
    const bad: unknown[] = [
      "",
      "j-",
      `${good}.json`,
      ` ${good}`,
      `${good}\n`,
      good.toUpperCase(),
      good.slice(1),
      `${good}0`,
      `..\\${good}`,
      `../${good}`,
      "j-000000000001-../../../etc/pass",
      "j-00000000000g-0123456789abcdef",
      "j-000000000001_0123456789abcdef",
      "j-000000000001-0123456789abcde",
      undefined,
      null,
      42,
      {},
      ["j-000000000001-0123456789abcdef"],
    ];
    for (const value of bad) {
      expect(isJudgmentId(value), String(value)).toBe(false);
      expect(() => assertJudgmentId(value)).toThrow(HadesConfigError);
      expect(() => assertJudgmentId(value)).toThrow(/unknown or expired/);
    }
  });

  it("never accepts a string with a path separator or a dot", () => {
    fc.assert(
      fc.property(fc.string(), (s) => {
        if (/[\\/.]/.test(s)) expect(isJudgmentId(s)).toBe(false);
      }),
      { numRuns: 100 },
    );
  });
});

describe("omenId", () => {
  it("is o + n for n from 1", () => {
    expect(omenId(1)).toBe("o1");
    expect(omenId(500)).toBe("o500");
    for (const n of [1, 2, 9, 10, 500]) expect(omenId(n)).toMatch(OMEN_ID);
  });

  it("rejects numbers that are not positive integers", () => {
    for (const n of [0, -1, 1.5, Number.NaN, 1_000_000_000]) expect(() => omenId(n)).toThrow(RangeError);
    expect("o0").not.toMatch(OMEN_ID);
    expect("o01").not.toMatch(OMEN_ID);
    expect("o1x").not.toMatch(OMEN_ID);
  });
});
