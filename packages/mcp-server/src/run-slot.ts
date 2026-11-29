import { BusyError } from "./tool-kit.js";

export interface RunState {
  repo: string;
  startedAt: Date;
  controller: AbortController;
  lastProgress?: string;
  done: Promise<void>;
}

export interface RunHandle {
  signal: AbortSignal;
  /** Abort the run's engine work. The slot frees in `release` after cleanup settles. */
  abort: () => void;
  release: () => void;
}

/**
 * One Summoning at a time. `acquire` throws `BusyError` while a run holds the
 * slot; `release` runs in `finally` after the engine settles, so the slot
 * frees only after cleanup finishes.
 */
export class RunSlot {
  current?: RunState;

  acquire(repo: string): RunHandle {
    if (this.current !== undefined) {
      throw new BusyError(
        `A Summoning is already running for ${this.current.repo} since ${this.current.startedAt.toISOString()}.`,
      );
    }
    const controller = new AbortController();
    let settle!: () => void;
    const done = new Promise<void>((resolve) => {
      settle = resolve;
    });
    this.current = { repo, startedAt: new Date(), controller, done };
    let released = false;
    return {
      signal: controller.signal,
      abort: () => {
        controller.abort();
      },
      release: () => {
        if (released) return;
        released = true;
        if (this.current?.controller === controller) {
          this.current = undefined;
        }
        settle();
      },
    };
  }

  /** Abort the running Summoning, if any, and wait for it to settle (bounded). */
  async abortAll(reason: string): Promise<void> {
    const state = this.current;
    if (state === undefined) return;
    state.controller.abort(new Error(reason));
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        state.done,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 30_000);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
