#!/usr/bin/env node
// Runs both test groups unconditionally — a failure in one must never
// silently skip the other (that hid the entire src/lib/os and app-data/auth
// suites behind a chained `&&` for an unknown period). Exits non-zero if
// either group fails.
import { spawnSync } from "node:child_process";

const groups = [
  { name: "scripts", args: ["--test", "scripts/**/*.test.mjs"] },
  {
    name: "app/os",
    args: [
      "--experimental-strip-types",
      "--test",
      "src/lib/app-data/app-data.test.ts",
      "src/lib/auth/gate-identity.test.ts",
      "src/lib/auth/sign-in-gate.test.ts",
      // The real suites only. src/lib/os/*.test.ts and runtime/*.test.ts are
      // re-export shims, which would run every test here a second time.
      "src/lib/os/{application,domain,infrastructure}/**/*.test.ts",
      "scripts/agent-eval/*.test.ts",
    ],
  },
];

let failed = false;
for (const group of groups) {
  console.log(`\n=== test group: ${group.name} ===`);
  const result = spawnSync(process.execPath, group.args, { stdio: "inherit", shell: true });
  if (result.status !== 0) failed = true;
}
process.exit(failed ? 1 : 0);
