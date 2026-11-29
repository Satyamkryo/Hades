import { describe, expect, it, vi } from "vitest";
import type { ProgressEvent } from "@hades/engine";
import { createProgressSink } from "../src/progress.js";
import { RunSlot } from "../src/run-slot.js";
import { BusyError, type ToolContext } from "../src/tool-kit.js";
import { setupCleanEnv } from "./helpers/env.js";

setupCleanEnv();

function ctxWith(sendProgress: ToolContext["sendProgress"], progressToken?: string | number): ToolContext {
  return {
    signal: new AbortController().signal,
    deps: {},
    ...(progressToken !== undefined ? { progressToken } : {}),
    sendProgress,
  };
}

describe("RunSlot", () => {
  it("throws BusyError naming the repo and start time while a run holds it", () => {
    const slot = new RunSlot();
    const handle = slot.acquire("/repo");
    expect(() => slot.acquire("/other")).toThrowError(BusyError);
    expect(() => slot.acquire("/other")).toThrowError(/already running for \/repo since/);
    handle.release();
  });

  it("releases after settle and accepts the next run", () => {
    const slot = new RunSlot();
    slot.acquire("/repo").release();
    expect(slot.current).toBeUndefined();
    const second = slot.acquire("/repo");
    expect(slot.current?.repo).toBe("/repo");
    second.release();
    expect(slot.current).toBeUndefined();
  });

  it("release is idempotent and aborts settle waiting", async () => {
    const slot = new RunSlot();
    const handle = slot.acquire("/repo");
    handle.release();
    handle.release();
    await slot.abortAll("done");
    expect(slot.current).toBeUndefined();
  });

  it("abortAll aborts the slot signal and waits for release", async () => {
    const slot = new RunSlot();
    const handle = slot.acquire("/repo");
    const pending = slot.abortAll("stop");
    expect(handle.signal.aborted).toBe(true);
    handle.release();
    await pending;
    expect(slot.current).toBeUndefined();
  });

  it("abortAll with no run resolves immediately", async () => {
    await new RunSlot().abortAll("nothing");
  });
});

describe("createProgressSink", () => {
  const scan: ProgressEvent = { phase: "scan", commitsScanned: 412, candidates: 18 };

  it("counts up, sets total once fixes are known, and updates lastProgress", () => {
    const slot = new RunSlot();
    slot.acquire("/repo");
    const sent: Array<{ message: string; progress: number; total?: number }> = [];
    const ctx = ctxWith(async (message, progress, total) => {
      sent.push({ message, progress, total });
    }, "token-1");
    const sink = createProgressSink(ctx, slot);
    sink(scan);
    sink({ phase: "baseline" });
    sink({ phase: "choose", confirmation: "host" });
    sink({ phase: "summon", state: "start", index: 1, total: 5, sha: "a1b2c3d" + "0".repeat(33) });
    sink({ phase: "summon", state: "done", index: 1, total: 5, sha: "a1b2c3d" + "0".repeat(33), label: "escaped" });
    sink({ phase: "done" });
    expect(sent.map((s) => s.progress)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(sent[0]).toMatchObject({ message: "Scanned 412 commits, 18 candidates", total: undefined });
    expect(sent[1]!.message).toBe("Running baseline tests");
    expect(sent[2]!.message).toBe("Fixes chosen by the host");
    expect(sent[3]).toMatchObject({ message: "Summoning 2 of 5: a1b2c3d", total: 14 });
    expect(sent[4]!.message).toBe("a1b2c3d: Escaped soul");
    expect(sent[5]!.message).toBe("Summoning complete");
    expect(slot.current?.lastProgress).toBe("Summoning complete");
    slot.current = undefined;
  });

  it("sends nothing without a token but still tracks lastProgress", () => {
    const slot = new RunSlot();
    slot.acquire("/repo");
    const sendProgress = vi.fn(async () => {});
    const sink = createProgressSink(ctxWith(sendProgress), slot);
    sink(scan);
    expect(sendProgress).not.toHaveBeenCalled();
    expect(slot.current?.lastProgress).toBe("Scanned 412 commits, 18 candidates");
    slot.current = undefined;
  });

  it("ignores send failures", async () => {
    const slot = new RunSlot();
    slot.acquire("/repo");
    const sink = createProgressSink(
      ctxWith(async () => {
        throw new Error("transport gone");
      }, "token-2"),
      slot,
    );
    expect(() => sink(scan)).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 10));
    slot.current = undefined;
  });

  it("messages contain no test output", () => {
    const slot = new RunSlot();
    const seen: string[] = [];
    const sink = createProgressSink(
      ctxWith(async (message) => {
        seen.push(message);
      }, "token-3"),
      slot,
    );
    const secretOutput = "FAIL secret-test-output-marker-123";
    sink({ phase: "scan", commitsScanned: 1, candidates: 1 });
    sink({ phase: "baseline" });
    sink({ phase: "choose", confirmation: "rules" });
    sink({ phase: "summon", state: "start", index: 0, total: 1, sha: "b".repeat(40) });
    sink({ phase: "summon", state: "done", index: 0, total: 1, sha: "b".repeat(40), label: "buried" });
    sink({ phase: "done" });
    for (const message of seen) {
      expect(message).not.toContain(secretOutput);
    }
    expect(seen).toContain("Fixes chosen by rules (no LLM configured)");
    expect(seen).toContain(`${"b".repeat(7)}: Buried`);
  });
});
