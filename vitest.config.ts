import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    // テストはネットワークに出ない（Gemini も GitHub もフェイク）
    restoreMocks: true,
  },
});
