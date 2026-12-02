import { randomBytes } from "node:crypto";
import { HadesConfigError } from "../errors.js";

/**
 * `j-` + 12 hex (the creation time in milliseconds, zero-padded) + `-` + 16 hex (random).
 * 31 characters. The time prefix makes file-name order equal creation order, so caps and expiry
 * need no file reads.
 */
export const JUDGMENT_ID = /^j-[0-9a-f]{12}-[0-9a-f]{16}$/;

/** `o` + n, n = 1, 2, ... within one verdict, never reused. */
export const OMEN_ID = /^o[1-9][0-9]{0,8}$/;

const MAX_TIME = 2 ** 48 - 1;

export function createJudgmentId(now: number = Date.now()): string {
  if (!Number.isSafeInteger(now) || now < 0 || now > MAX_TIME) {
    throw new RangeError("the time for a Judgment id must be an integer from 0 to 2^48 - 1");
  }
  return `j-${now.toString(16).padStart(12, "0")}-${randomBytes(8).toString("hex")}`;
}

export function isJudgmentId(value: unknown): value is string {
  return typeof value === "string" && JUDGMENT_ID.test(value);
}

/**
 * Every function that turns an id into a path calls this first. A failing id is "unknown" and
 * never touches the file system.
 */
export function assertJudgmentId(value: unknown): asserts value is string {
  if (!isJudgmentId(value)) {
    throw new HadesConfigError(
      "This Judgment is unknown or expired; call judge again without judgmentId",
    );
  }
}

/** The creation time (ms) encoded in a valid Judgment id. */
export function judgmentIdTime(id: string): number {
  assertJudgmentId(id);
  return Number.parseInt(id.slice(2, 14), 16);
}

export function omenId(n: number): string {
  if (!Number.isSafeInteger(n) || n < 1 || n > 999_999_999) {
    throw new RangeError("an Omen number must be an integer from 1 to 999999999");
  }
  return `o${n}`;
}
