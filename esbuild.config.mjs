// src/cli/*.ts → dist/*.mjs（依存を同梱）
import { build } from "esbuild";
import { readdirSync, existsSync } from "node:fs";
import { join } from "node:path";

const cliDir = "src/cli";
// src/cli のうちエントリではないもの（A/B の本物を詰める deps）
const NOT_ENTRIES = new Set(["deps.ts"]);
const entries = existsSync(cliDir)
  ? readdirSync(cliDir)
      .filter((f) => f.endsWith(".ts") && !NOT_ENTRIES.has(f))
      .sort()
      .map((f) => join(cliDir, f))
  : [];

if (entries.length === 0) {
  console.log("esbuild: no entries in src/cli");
  process.exit(0);
}

await build({
  entryPoints: entries,
  outdir: "dist",
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  sourcemap: false,
  minify: false,
  legalComments: "none",
  logLevel: "info",
  // ESM バンドルで CJS 依存が require を使えるように
  banner: {
    js: "import { createRequire as __prq_createRequire } from 'node:module'; const require = __prq_createRequire(import.meta.url);",
  },
});
