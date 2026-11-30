import fc from "fast-check";
import { afterAll, beforeAll } from "vitest";
import { startRealHomeGuard } from "../../engine/test/helpers/real-home-guard.js";
import { leakedTemps } from "../../engine/src/summon/temp-registry.js";

// A failing property prints its seed, path and counterexample, so it can be replayed with
// `fc.assert(prop, { seed, path })`. Verbose also prints every failing attempt.
fc.configureGlobal({ verbose: true });

// Fail the file if a temp folder created by this process is still there at the end.
// Only paths registered in this process are checked; other processes are never inspected.
// Shares one module instance with the engine helpers through the vitest alias.
afterAll(() => {
  const leaked = leakedTemps();
  if (leaked.length > 0) {
    throw new Error(`temp folders created by this test file were not removed:\n${leaked.join("\n")}`);
  }
});

// Fail the file if anything under the real ~/.hades was added, changed or removed while it ran.
// The guard only reads names, sizes and mtimes.
let checkRealHome: (() => void) | undefined;
beforeAll(() => {
  checkRealHome = startRealHomeGuard();
});
afterAll(() => {
  checkRealHome?.();
});
