import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { defaultSkillsDir, KNOWN_GUIDES, readGuide } from "../guides.js";
import { defineTool, type ServerDeps } from "../tool-kit.js";

const inputSchema = z.strictObject({
  name: z.string().min(1).max(100),
});

const outputSchema = z.object({
  name: z.string(),
  available: z.boolean(),
  text: z.string().optional(),
  known: z.array(z.string()),
});

export function registerHadesGuide(server: McpServer, deps: ServerDeps): void {
  defineTool(server, {
    name: "hades_guide",
    description: "Get the Hades guide for a task. Call before starting a task.",
    input: inputSchema,
    output: outputSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (args) => {
      const skillsDir = deps.skillsDir ?? defaultSkillsDir();
      const result = await readGuide(args.name, skillsDir);
      const summary = result.available
        ? `Guide ${result.name} (${result.text?.length ?? 0} chars).`
        : result.text !== undefined
          ? `Guide ${result.name}: ${result.text}`
          : `Guide ${result.name} is not available yet. Known guides: ${KNOWN_GUIDES.join(", ")}.`;
      return { data: result, summary };
    },
  }, deps);
}
