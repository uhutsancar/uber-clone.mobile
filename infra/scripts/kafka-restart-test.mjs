// `npm run test:kafka-restart`: real broker restart test (docs/spec/03 §9 / 3C).
// Runs tests/integration/restart in the services-test container and restarts
// the disposable test broker when the test prints READY_FOR_BROKER_RESTART.
// Only test-profile containers are touched; they are removed at the end.
import { spawn, spawnSync } from "node:child_process";

const compose = (...args) => ["compose", "--profile", "test", ...args];
const run = (args) => {
  const result = spawnSync("docker", args, { stdio: "inherit" });
  if (result.status !== 0) throw new Error(`docker ${args.join(" ")} failed (${result.status})`);
};

let exitCode = 1;
try {
  run(compose("build", "services-test"));
  const test = spawn("docker", compose("run", "--rm", "services-test", "node", "--test", "tests/integration/restart/broker-restart.test.ts"), {
    stdio: ["ignore", "pipe", "inherit"],
  });
  let restarted = false;
  test.stdout.on("data", (chunk) => {
    process.stdout.write(chunk);
    if (!restarted && chunk.toString().includes("READY_FOR_BROKER_RESTART")) {
      restarted = true;
      const started = Date.now();
      // stop + start: the broker is really down for the stop/start interval.
      run(compose("stop", "test-kafka"));
      run(compose("start", "test-kafka"));
      console.log(JSON.stringify({ brokerRestart: "done", ms: Date.now() - started }));
    }
  });
  exitCode = await new Promise((resolve) => test.on("close", resolve));
  if (!restarted) {
    console.error("the test never asked for a broker restart");
    exitCode = 1;
  }
} finally {
  spawnSync("docker", compose("rm", "-sfv", "test-postgres", "test-redis", "test-kafka"), { stdio: "inherit" });
}
process.exit(exitCode);
