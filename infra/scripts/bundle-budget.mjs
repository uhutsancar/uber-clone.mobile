// `npm run mobile:bundle-budget` after `npm run mobile:export`: fails when a Hermes bundle of the
// passenger app grows past the budget. Faz 6 baseline (2026-12-12): android 6,966,696 B,
// ios 6,964,520 B. The budget keeps ~5 % headroom; raising it is a reviewed decision.
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const BUDGET_BYTES = 7 * 1024 * 1024;
const root = "apps/passenger-mobile/dist/_expo/static/js";

let failed = false;
for (const platform of ["android", "ios"]) {
  let files;
  try {
    files = readdirSync(join(root, platform)).filter((name) => name.endsWith(".hbc"));
  } catch {
    console.error(`${platform}: no export found in ${root}; run npm run mobile:export first`);
    process.exit(2);
  }
  for (const name of files) {
    const size = statSync(join(root, platform, name)).size;
    const over = size > BUDGET_BYTES;
    failed ||= over;
    console.log(`${platform} ${name}: ${size} B (${((size / BUDGET_BYTES) * 100).toFixed(1)} % of ${BUDGET_BYTES} B)${over ? " OVER BUDGET" : ""}`);
  }
}
process.exit(failed ? 1 : 0);
