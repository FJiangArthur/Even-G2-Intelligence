import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // Tests run against the SDK source, so they need no prior build and pass on any OS.
  resolve: { alias: { "@helix/conversation-sdk": fileURLToPath(new URL("../../packages/conversation-sdk/src/index.ts", import.meta.url)) } },
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    testTimeout: 15_000,
  },
});
