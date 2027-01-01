#!/usr/bin/env node
/**
 * Nitro bundles @electric-sql/pglite JS but not the sibling wasm/data files
 * that `new URL("./pglite.wasm", import.meta.url)` resolves to. Copy them next
 * to the generated function so `vite preview` of the Vercel output can boot
 * PGLite when DATABASE_URL is unset. The same for the description of the worker's
 * calls, which the gRPC adapter reads from a file beside itself.
 */
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const srcDir = join(root, "node_modules/@electric-sql/pglite/dist");
const destDir = join(root, ".vercel/output/functions/__server.func/_libs");

if (!existsSync(destDir)) {
  console.warn("[pglite] skip copy — vercel function dir missing");
  process.exit(0);
}

mkdirSync(destDir, { recursive: true });
for (const name of ["pglite.data", "pglite.wasm", "initdb.wasm"]) {
  const src = join(srcDir, name);
  if (!existsSync(src)) {
    console.warn(`[pglite] missing ${name}`);
    continue;
  }
  copyFileSync(src, join(destDir, name));
}
copyFileSync(join(root, "runtime-rs/proto/execution.proto"), join(destDir, "../_ssr/execution.proto"));
console.log("[pglite] copied wasm/data next to bundled runtime");
