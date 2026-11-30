import type { HostSettings } from "./config.js";
import { createGithubHost } from "./github.js";
import type { GitHost, ParsedRemote } from "./types.js";

/**
 * The only place that maps a host kind to its adapter. A local remote has no host: the result
 * is `undefined`. Each adapter gets only its own host's token, from `settings.tokenFor`.
 */
export function createHost(
  target: ParsedRemote,
  settings: HostSettings,
  opts: { timeoutMs: number },
): GitHost | undefined {
  if (target.kind === "local") return undefined;
  switch (target.kind) {
    case "github": {
      const known = settings.known.find((k) => k.host === target.host);
      const name = known?.enterprise === true ? `GitHub Enterprise (${target.host})` : "GitHub";
      const token = settings.tokenFor(target.host);
      return createGithubHost(target, {
        ...(token !== undefined ? { token } : {}),
        timeoutMs: opts.timeoutMs,
        name,
      });
    }
  }
}
