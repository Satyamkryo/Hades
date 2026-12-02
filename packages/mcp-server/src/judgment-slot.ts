import { canonicalRoot } from "@hades/engine";
import type { RunHandle, RunState } from "./run-slot.js";
import { BusyError } from "./tool-kit.js";

/**
 * One new Judgment at a time per Repo, separate from the Summoning slot. Keyed by the canonical
 * Repo root (realpath, lower-case on Windows). Judgments for different Repos run at once.
 * `release` runs in `finally` after the engine settles, so the slot frees only after cleanup.
 */
export class JudgmentSlots {
  private readonly states = new Map<string, RunState>();

  /** The canonical key of a Repo root. */
  static key(repo: string): string {
    return canonicalRoot(repo);
  }

  acquire(repo: string): RunHandle {
    const key = JudgmentSlots.key(repo);
    if (this.states.has(key)) {
      throw new BusyError(`A Judgment is already being prepared for ${repo}.`);
    }
    const controller = new AbortController();
    let settle!: () => void;
    const done = new Promise<void>((resolve) => {
      settle = resolve;
    });
    this.states.set(key, { repo, startedAt: new Date(), controller, done });
    let released = false;
    return {
      signal: controller.signal,
      abort: () => {
        controller.abort();
      },
      release: () => {
        if (released) return;
        released = true;
        if (this.states.get(key)?.controller === controller) this.states.delete(key);
        settle();
      },
    };
  }

  /** Abort every running Judgment and wait for them to settle (bounded). */
  async abortAll(reason: string): Promise<void> {
    const running = [...this.states.values()];
    if (running.length === 0) return;
    for (const state of running) state.controller.abort(new Error(reason));
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        Promise.all(running.map((s) => s.done)),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 30_000);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
