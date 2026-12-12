// `npm run perf:k6 -- <smoke|ramp|spike|soak>`: one k6 load profile against the perf
// profile's gateway (`npm run perf:up` first; it needs the core images built by
// `npm run core:up`). Synthetic load on disposable data only.
import { spawnSync } from "node:child_process";

const profile = process.argv[2] ?? "smoke";
if (!["smoke", "ramp", "spike", "soak"].includes(profile)) {
  console.error("usage: npm run perf:k6 -- <smoke|ramp|spike|soak>");
  process.exit(2);
}
// Soak length: PERF_SOAK_MINUTES (compose, default 15). Failure tests: `npm run perf:chaos`.
const result = spawnSync("docker", ["compose", "--profile", "perf", "run", "--rm", "-e", `PROFILE=${profile}`, "perf-k6"], { stdio: "inherit" });
process.exit(result.status ?? 1);
