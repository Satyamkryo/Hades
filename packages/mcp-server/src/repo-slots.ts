import { canonicalRoot } from "@hades/engine";
import type { RunHandle, RunState } from "./run-slot.js";
import { BusyError } from "./tool-kit.js";

/**
 * One running call at a time per Repo, keyed by the canonical Repo root
 * (realpath, lower-case on Windows). Calls for different Repos run at once.
 * `release` runs in `finally` after the engine settles, so the slot frees
 * only after cleanup.
 */
export class RepoSlots {
  private readonly states = new Map<string, RunState>();

  constructor(private readonly busyMessage: (repo: string) => string) {}

  /** The canonical key of a Repo root. */
  static key(repo: string): string {
    return canonicalRoot(repo);
  }

  acquire(repo: string): RunHandle {
    const key = RepoSlots.key(repo);
    if (this.states.has(key)) {
      throw new BusyError(this.busyMessage(repo));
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

  /** Abort every running call and wait for them to settle (bounded). */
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

/** One new Judgment at a time per Repo, separate from the other slots. */
export class JudgmentSlots extends RepoSlots {
  constructor() {
    super((repo) => `A Judgment is already being prepared for ${repo}.`);
  }
}

/** One scanning Warding at a time per Repo, separate from the other slots. */
export class WardingSlots extends RepoSlots {
  constructor() {
    super((repo) => `A Warding is already running for ${repo}.`);
  }
}

/** One Archive change at a time per Repo, separate from the other slots. */
export class ArchiveSlots extends RepoSlots {
  constructor() {
    super((repo) => `An Archive change is already in progress for ${repo}.`);
  }
}

/** One Cerberus call at a time per Judgment, keyed by the `judgmentId`. */
export class CerberusSlots {
  private readonly states = new Map<string, RunState>();

  acquire(judgmentId: string): RunHandle {
    if (this.states.has(judgmentId)) {
      throw new BusyError(`A Cerberus change is already in progress for ${judgmentId}.`);
    }
    const controller = new AbortController();
    let settle!: () => void;
    const done = new Promise<void>((resolve) => {
      settle = resolve;
    });
    this.states.set(judgmentId, { repo: judgmentId, startedAt: new Date(), controller, done });
    let released = false;
    return {
      signal: controller.signal,
      abort: () => {
        controller.abort();
      },
      release: () => {
        if (released) return;
        released = true;
        if (this.states.get(judgmentId)?.controller === controller) this.states.delete(judgmentId);
        settle();
      },
    };
  }
}
