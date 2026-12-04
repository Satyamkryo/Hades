import { randomBytes } from "node:crypto";
import { HadesConfigError } from "../errors.js";

/**
 * `w-` + 12 hex (the creation time in milliseconds, zero-padded) + `-` + 16 hex (random).
 * Same scheme as `judgmentId`.
 */
export const WARD_ID = /^w-[0-9a-f]{12}-[0-9a-f]{16}$/;

/** `f` + n, n = 1 … 5000 within one Warding, never reused. */
export const FINDING_ID = /^f[1-9][0-9]{0,3}$/;

const MAX_TIME = 2 ** 48 - 1;
const MAX_FINDINGS = 5000;

export function createWardId(now: number = Date.now()): string {
  if (!Number.isSafeInteger(now) || now < 0 || now > MAX_TIME) {
    throw new RangeError("the time for a Warding id must be an integer from 0 to 2^48 - 1");
  }
  return `w-${now.toString(16).padStart(12, "0")}-${randomBytes(8).toString("hex")}`;
}

export function isWardId(value: unknown): value is string {
  return typeof value === "string" && WARD_ID.test(value);
}

/**
 * Every function that turns a Warding id into a path calls this first. A
 * failing id is "unknown" and never touches the file system.
 */
export function assertWardId(value: unknown): asserts value is string {
  if (!isWardId(value)) {
    throw new HadesConfigError("This Warding is unknown; call ward again");
  }
}

/** The creation time (ms) encoded in a valid Warding id. */
export function wardIdTime(id: string): number {
  assertWardId(id);
  return Number.parseInt(id.slice(2, 14), 16);
}

export function findingId(n: number): string {
  if (!Number.isSafeInteger(n) || n < 1 || n > MAX_FINDINGS) {
    throw new RangeError("a Finding number must be an integer from 1 to 5000");
  }
  return `f${n}`;
}

export function isFindingId(value: unknown): value is string {
  return typeof value === "string" && FINDING_ID.test(value);
}
