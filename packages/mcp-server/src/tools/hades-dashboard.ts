import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { defineTool, type ServerDeps } from "../tool-kit.js";

const outputSchema = z.object({
  started: z.boolean(),
  url: z.string().optional(),
  message: z.string(),
});

async function dashboardMessage(deps: ServerDeps): Promise<{ data: z.infer<typeof outputSchema>; summary: string }> {
  const dashboard = deps.dashboard;
  if (dashboard === undefined || !dashboard.available || dashboard.url === undefined) {
    const reason = dashboard?.unavailableReason ?? "the dashboard is off";
    const message =
      `The dashboard is unavailable: ${reason}. ` +
      `Set HADES_DASHBOARD=auto or HADES_DASHBOARD=manual and restart Hades to turn it on.`;
    const data = { started: false, message };
    return { data, summary: message };
  }
  const { started, note } = await dashboard.open();
  const message =
    note !== ""
      ? `${note}. Open that URL in a browser to watch Hades.`
      : started
        ? `Hades dashboard: ${dashboard.url} (opened in its own window)`
        : `Hades dashboard: ${dashboard.url}`;
  const data = { started, url: dashboard.url, message };
  return { data, summary: message };
}

export function registerHadesDashboard(server: McpServer, deps: ServerDeps): void {
  defineTool(
    server,
    {
      name: "hades_dashboard",
      title: "Open the Hades dashboard",
      description:
        "Open the Hades dashboard in its own window: a live monitor of what Hades is doing and the results it already saved. Returns the dashboard URL and whether a window was started. Read-only; it never changes a repo or a result.",
      input: z.strictObject({}),
      output: outputSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
      run: async () => dashboardMessage(deps),
    },
    deps,
  );
}
