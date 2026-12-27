#!/usr/bin/env node
// Architecture gate: src/domain is pure (imports only relative domain files).
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
let bad = 0;
for (const f of readdirSync("src/domain")) {
  if (!f.endsWith(".ts") || f.endsWith(".test.ts")) continue;
  const src = readFileSync(join("src/domain", f), "utf8");
  for (const m of src.matchAll(/from\s+"([^"]+)"/g)) {
    if (!m[1].startsWith("./")) { console.error(`boundary: src/domain/${f} imports ${m[1]}`); bad++; }
  }
}
if (bad) process.exit(1);
console.log("boundaries ok: domain is pure");
