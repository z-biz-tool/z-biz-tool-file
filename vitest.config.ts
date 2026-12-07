import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts", "src/apps/aigen/**/*.test.ts", "src/apps/aigen/**/*.test.tsx"],
    globals: false,
    setupFiles: ["tests/setup-jsdom.ts"],
    restoreMocks: true,
  },
});
