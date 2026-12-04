import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@hades/engine": path.resolve(__dirname, "../engine/src/index.ts"),
      "@hades/cerberus": path.resolve(__dirname, "../cerberus/src/index.ts"),
    },
  },
  test: {
    include: ["test/**/*.test.ts", "src/**/*.test.ts"],
    setupFiles: ["test/setup.ts"],
    testTimeout: 60_000,
    fileParallelism: false,
  },
});
