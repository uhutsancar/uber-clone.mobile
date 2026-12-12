// `npm run perf:chaos`: failure tests of docs/spec/06 §18.2 on the isolated perf profile
// (`npm run perf:up` first). k6 keeps a steady load (PROFILE=chaos) while this script stops
// dependencies on a fixed schedule; the k6 probe logs one line per second, and the outage and
// recovery of every step are read off that timeline. Disposable test containers only: the core
// stack and the owner database are never touched. Single-broker/single-Redis results show
// fail-closed behaviour and recovery, not high availability.
import { spawn, spawnSync } from "node:child_process";

const project = "uber-clone";
const minutes = 12;
const container = (service) => `${project}-${service}-1`;
const docker = (...args) => {
  const result = spawnSync("docker", args, { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`docker ${args.join(" ")}: ${result.stderr.trim()}`);
  return result.stdout.trim();
};
// Containers are stopped and started directly: `docker compose start/up` also starts the
// dependencies, re-running perf-seed (new test database and keys) in the middle of the test.
const stop = (service) => docker("stop", container(service));
const start = (service) => docker("start", container(service));

/** at/until: seconds after k6 start. fail: the action; restore: brings the dependency back. */
const steps = [
  {
    name: "analytics down",
    at: 60,
    until: 150,
    fail: () => stop("perf-analytics"),
    restore: () => start("perf-analytics"),
  },
  {
    name: "kafka down",
    at: 210,
    until: 270,
    fail: () => stop("test-kafka"),
    restore: () => start("test-kafka"),
  },
  {
    name: "redis down (data lost: no persistence)",
    at: 390,
    until: 435,
    fail: () => stop("test-redis"),
    restore: () => start("test-redis"),
  },
  {
    name: "marketplace SIGKILL",
    at: 540,
    until: 545,
    fail: () => docker("kill", "--signal", "KILL", container("perf-marketplace")),
    restore: () => start("perf-marketplace"),
  },
  {
    name: "postgres paused (DB timeouts)",
    at: 600,
    until: 620,
    fail: () => docker("pause", container("test-postgres")),
    restore: () => docker("unpause", container("test-postgres")),
  },
];

const probes = [];
const events = [];
const k6 = spawn("docker", ["compose", "--profile", "perf", "run", "--rm", "-T", "-e", "PROFILE=chaos", "-e", `CHAOS_MINUTES=${minutes}`, "perf-k6"]);
let summary = "";
let buffer = "";
const onData = (chunk) => {
  buffer += chunk.toString();
  const lines = buffer.split("\n");
  buffer = lines.pop() ?? "";
  for (const line of lines) {
    const match = /probe (\d+) (\d+) (\d+):(\S+) (\d+) (\S+)/.exec(line);
    if (match) probes.push({ at: Number(match[1]), gps: Number(match[2]), nearby: Number(match[3]), nearbyStatus: match[4], quote: Number(match[5]), surge: match[6] });
    else if (/^(profile=|gps |nearby |quote |total )/.test(line.trim())) summary += `${line.trim()}\n`;
  }
};
k6.stdout.on("data", onData);
k6.stderr.on("data", onData);

const started = Date.now();
const sleepUntil = (seconds) => new Promise((resolve) => setTimeout(resolve, Math.max(0, started + seconds * 1000 - Date.now())));
for (const step of steps) {
  await sleepUntil(step.at);
  events.push({ step: step.name, kind: "fail", at: Date.now() });
  step.fail();
  await sleepUntil(step.until);
  events.push({ step: step.name, kind: "restore", at: Date.now() });
  step.restore();
}
await new Promise((resolve) => k6.on("close", resolve));

const ok = (probe) => probe.gps === 200 && probe.nearby === 200 && probe.nearbyStatus === "ok" && probe.quote === 201;
const describe = (list) => {
  const counts = {};
  for (const probe of list) {
    const key = `gps ${probe.gps} / nearby ${probe.nearby}:${probe.nearbyStatus} / quote ${probe.quote} x${probe.surge}`;
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return Object.entries(counts)
    .sort((a, b) => b[1] - a[1])
    .map(([key, count]) => `${count}× ${key}`)
    .join("; ");
};
console.log(`probes=${probes.length} healthy before first step: ${probes.filter((probe) => probe.at < started + steps[0].at * 1000).every(ok)}`);
for (const step of steps) {
  const failAt = events.find((event) => event.step === step.name && event.kind === "fail").at;
  const restoreAt = events.find((event) => event.step === step.name && event.kind === "restore").at;
  const during = probes.filter((probe) => probe.at >= failAt && probe.at < restoreAt);
  const after = probes.filter((probe) => probe.at >= restoreAt);
  // Recovered: the first probe after restore from which three in a row are healthy.
  const index = after.findIndex((_, i) => after.slice(i, i + 3).length === 3 && after.slice(i, i + 3).every(ok));
  const recovery = index >= 0 ? `${((after[index].at - restoreAt) / 1000).toFixed(0)} s` : "not recovered";
  console.log(`- ${step.name} (${((restoreAt - failAt) / 1000).toFixed(0)} s): during: ${describe(during) || "no probe"}`);
  console.log(`  recovery after restore: ${recovery}; until then: ${describe(after.slice(0, index >= 0 ? index : after.length)) || "-"}`);
}
const tail = probes.filter((probe) => probe.at > started + (steps.at(-1).until + 30) * 1000);
console.log(`after the last step (+30 s): ${tail.filter(ok).length}/${tail.length} probes healthy`);
console.log(summary.trim());
