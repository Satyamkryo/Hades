import type { DashboardMode } from "../server/http.js";
import { log } from "../../log.js";

/**
 * Read `HADES_DASHBOARD`: `auto` (the default, also when unset or blank),
 * `manual`, `off`. Any other value behaves as `manual` and is logged once to
 * stderr.
 */
export function readDashboardMode(env: NodeJS.ProcessEnv = process.env): DashboardMode {
  const raw = env["HADES_DASHBOARD"];
  if (raw === undefined || raw === "") return "auto";
  if (raw === "auto" || raw === "manual" || raw === "off") return raw;
  log("error", `HADES_DASHBOARD=${raw} is not auto, manual or off; using manual`);
  return "manual";
}
