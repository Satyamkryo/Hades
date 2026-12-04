import { afterAll, beforeAll } from "vitest";
import { startRealHomeGuard } from "../../engine/test/helpers/real-home-guard.js";
import { leakedTemps } from "../../engine/src/summon/temp-registry.js";
import { installFetchGuard } from "./helpers/fake-github.js";

// Fail the file if a temp folder created by this process is still there at the end.
afterAll(() => {
  const leaked = leakedTemps();
  if (leaked.length > 0) {
    throw new Error(`temp folders created by this test file were not removed:\n${leaked.join("\n")}`);
  }
});

// Fail the file if anything under the real ~/.hades was added, changed or removed while it ran.
let checkRealHome: (() => void) | undefined;
beforeAll(() => {
  checkRealHome = startRealHomeGuard();
});
afterAll(() => {
  checkRealHome?.();
});

// Fail any request that is not sent to an injected fake host (Requirement 23.2.6):
// with no fake registered every host throws, so no test can reach a real git host.
let restoreFetch: (() => void) | undefined;
beforeAll(() => {
  restoreFetch = installFetchGuard();
});
afterAll(() => {
  restoreFetch?.();
});
