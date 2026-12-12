// Faz 6C load profiles (docs/spec/06 §18.2) through the real gateway of the perf profile.
// Synthetic load, clearly labelled: user_perf_* accounts and the throwaway Clerk issuer of
// perf-seed. Each online driver uploads one GPS fix every 4 s (driver app cadence 3-10 s);
// the GPS arrival rate decides how many drivers are online, the rest go stale (offline).
// INVALID_PERCENT of the fixes are deliberately invalid (too old or bad accuracy) and must
// come back as rejected. Riders browse nearby drivers and request quotes.
// PROFILE=smoke | ramp | spike | soak | chaos. chaos keeps a steady load while `npm run perf:chaos`
// stops dependencies; a probe logs one status line per second ("probe <ms> <gps> <nearby> <quote>
// <surge>") so outage and recovery times can be read off the timeline.
import exec from "k6/execution";
import http from "k6/http";
import { check } from "k6";
import { SharedArray } from "k6/data";
import { Counter } from "k6/metrics";

// Parsed once inside SharedArray: a top-level JSON.parse would copy the whole seed state (all
// tokens, several MB) into every VU and run k6 out of memory.
const drivers = new SharedArray("drivers", () => JSON.parse(open("/perf/state.json")).drivers);
const riders = new SharedArray("riders", () => JSON.parse(open("/perf/state.json")).riders);
const BASE = __ENV.BASE_URL || "http://perf-gateway:8080";
const PROFILE = __ENV.PROFILE || "smoke";
const CADENCE_S = 4;
const INVALID_PERCENT = Number(__ENV.INVALID_PERCENT ?? 2);

const rejectedFixes = new Counter("gps_rejected_fixes");
const invalidFixes = new Counter("gps_invalid_sent");
const throttled = new Counter("http_429");
const unavailable = new Counter("http_5xx");

/** Arrival rate (per second) of GPS uploads for `count` online drivers. */
const gpsRate = (count) => Math.round(Math.min(count, drivers.length) / CADENCE_S);
// Open model: VUs = rate x latency. Pre-allocated for ~100 ms, at most ~250 ms (the GPS SLO);
// when the system is slower than that, iterations are dropped and counted (saturation signal).
// One VU per request per second would need ~1 MB each and runs k6 out of memory at 1K rps.
const vus = (rate) => ({ preAllocatedVUs: Math.max(5, Math.ceil(rate / 10)), maxVUs: Math.max(20, Math.ceil(rate / 4)) });
const constant = (fn, rate, duration) => ({
  executor: "constant-arrival-rate",
  exec: fn,
  rate,
  timeUnit: "1s",
  duration,
  ...vus(rate),
});
const seconds = (duration) => Number(duration.slice(0, -1)) * (duration.endsWith("m") ? 60 : 1);
const ramping = (fn, stages) => ({
  executor: "ramping-arrival-rate",
  exec: fn,
  startRate: stages[0].target,
  timeUnit: "1s",
  stages,
  ...vus(Math.max(...stages.map((stage) => stage.target))),
});

const PROFILES = {
  // 100 drivers, a few riders: the whole pipeline once, as a baseline.
  smoke: {
    gps: constant("gps", gpsRate(100), "1m"),
    nearby: constant("nearby", 5, "1m"),
    quotes: constant("quote", 2, "1m"),
  },
  // Online drivers 500 -> 1K -> 2K -> 4K (2 min each) with matching rider traffic.
  ramp: {
    gps: ramping("gps", [
      { target: gpsRate(500), duration: "30s" },
      { target: gpsRate(500), duration: "90s" },
      { target: gpsRate(1000), duration: "30s" },
      { target: gpsRate(1000), duration: "90s" },
      { target: gpsRate(2000), duration: "30s" },
      { target: gpsRate(2000), duration: "90s" },
      { target: gpsRate(4000), duration: "30s" },
      { target: gpsRate(4000), duration: "90s" },
    ]),
    nearby: ramping("nearby", [
      { target: 25, duration: "2m" },
      { target: 50, duration: "2m" },
      { target: 100, duration: "2m" },
      { target: 200, duration: "2m" },
    ]),
    quotes: ramping("quote", [
      { target: 5, duration: "2m" },
      { target: 10, duration: "2m" },
      { target: 20, duration: "2m" },
      { target: 40, duration: "2m" },
    ]),
  },
  // Steady 2K drivers; rider requests jump 10x for 30 s, then recover.
  spike: {
    gps: constant("gps", gpsRate(2000), "3m"),
    nearby: ramping("nearby", [
      { target: 20, duration: "60s" },
      { target: 200, duration: "5s" },
      { target: 200, duration: "30s" },
      { target: 20, duration: "5s" },
      { target: 20, duration: "80s" },
    ]),
    quotes: ramping("quote", [
      { target: 10, duration: "60s" },
      { target: 100, duration: "5s" },
      { target: 100, duration: "30s" },
      { target: 10, duration: "5s" },
      { target: 10, duration: "80s" },
    ]),
  },
  // Steady 2K drivers and moderate rider traffic: heap, lag and latency drift over time.
  soak: {
    gps: constant("gps", gpsRate(2000), `${__ENV.SOAK_MINUTES || 15}m`),
    nearby: constant("nearby", 30, `${__ENV.SOAK_MINUTES || 15}m`),
    quotes: constant("quote", 5, `${__ENV.SOAK_MINUTES || 15}m`),
  },
  // Steady 400 drivers and light rider traffic (~107 rps, below the ~140 rps one-gateway ceiling
  // measured by ramp, so outages are not hidden by saturation), plus the 1/s probe.
  chaos: {
    gps: constant("gps", gpsRate(400), `${__ENV.CHAOS_MINUTES || 12}m`),
    nearby: constant("nearby", 5, `${__ENV.CHAOS_MINUTES || 12}m`),
    quotes: constant("quote", 2, `${__ENV.CHAOS_MINUTES || 12}m`),
    probe: { ...constant("probe", 1, `${__ENV.CHAOS_MINUTES || 12}m`), preAllocatedVUs: 3, maxVUs: 20 },
  },
};
if (!PROFILES[PROFILE]) throw new Error(`unknown PROFILE ${PROFILE}`);

/** GPS uploads per second the profile asks for `elapsedS` seconds into the run. */
function gpsRateAt(elapsedS) {
  const scenario = PROFILES[PROFILE].gps;
  if (scenario.executor === "constant-arrival-rate") return scenario.rate;
  let start = 0;
  let previous = scenario.startRate;
  for (const stage of scenario.stages) {
    const length = seconds(stage.duration);
    if (elapsedS < start + length) return previous + ((stage.target - previous) * (elapsedS - start)) / length;
    start += length;
    previous = stage.target;
  }
  return previous;
}
// Accounts in use: smoke is 100 drivers / 50 riders (warm caches after the first round);
// the other profiles cycle through every seeded account.
const ACTIVE_DRIVERS = PROFILE === "smoke" ? Math.min(100, drivers.length) : drivers.length;
/** Drivers online right now: rate x cadence, so each one reports every CADENCE_S seconds. */
const onlineDrivers = () =>
  Math.max(1, Math.min(ACTIVE_DRIVERS, Math.round(gpsRateAt(exec.instance.currentTestRunDuration / 1000) * CADENCE_S)));
const ACTIVE_RIDERS = PROFILE === "smoke" ? Math.min(50, riders.length) : riders.length;

export const options = {
  scenarios: PROFILES[PROFILE],
  discardResponseBodies: false,
  summaryTrendStats: ["avg", "med", "p(90)", "p(95)", "p(99)", "max"],
  // SLO starting values of the spec; reported, not used to abort a run.
  thresholds: {
    "http_req_duration{endpoint:gps}": ["p(95)<250"],
    "http_req_duration{endpoint:nearby}": ["p(95)<150"],
    "http_req_duration{endpoint:quote}": ["p(95)<200"],
    "http_req_failed{endpoint:gps}": ["rate<0.01"],
    "http_req_failed{endpoint:nearby}": ["rate<0.01"],
    "http_req_failed{endpoint:quote}": ["rate<0.01"],
    // Present only so the summary carries per-endpoint request counts.
    "http_reqs{endpoint:gps}": ["count>=0"],
    "http_reqs{endpoint:nearby}": ["count>=0"],
    "http_reqs{endpoint:quote}": ["count>=0"],
  },
};

function count(response) {
  if (response.status === 429) throttled.add(1);
  else if (response.status >= 500) unavailable.add(1);
}

export function gps() {
  const iteration = exec.scenario.iterationInTest;
  const index = iteration % onlineDrivers();
  const driver = drivers[index];
  const now = Date.now();
  // With the default 2 %, every 50th fix is invalid: alternately 10 min old or with 5 km accuracy.
  const every = INVALID_PERCENT > 0 ? Math.round(100 / INVALID_PERCENT) : 0;
  const invalid = every > 0 && iteration % every === 0;
  if (invalid) invalidFixes.add(1);
  const tooOld = invalid && (iteration / every) % 2 === 0;
  // A ~200 m circle every 2 minutes (~10 m/s): plausible speed between consecutive fixes.
  const angle = (now / 120_000) * 2 * Math.PI + index;
  const body = JSON.stringify({
    sessionId: driver.sessionId,
    points: [
      {
        eventId: crypto.randomUUID(),
        sequence: now,
        observedAt: new Date(now - (tooOld ? 600_000 : 300)).toISOString(),
        latitude: driver.lat + 0.0018 * Math.sin(angle),
        longitude: driver.lon + 0.0024 * Math.cos(angle),
        accuracyM: invalid && !tooOld ? 5_000 : 8,
        speedMps: 10,
        headingDeg: Math.round(((angle * 180) / Math.PI + 90) % 360),
      },
    ],
  });
  const response = http.post(`${BASE}/v1/driver/location/batch`, body, {
    headers: { authorization: `Bearer ${driver.token}`, "content-type": "application/json" },
    tags: { endpoint: "gps" },
  });
  count(response);
  const ok = check(response, { "gps 200": (r) => r.status === 200 });
  if (ok) rejectedFixes.add(response.json("rejected").length);
}

export function nearby() {
  const rider = riders[exec.scenario.iterationInTest % ACTIVE_RIDERS];
  const response = http.get(`${BASE}/v1/nearby-drivers?lat=${rider.lat.toFixed(5)}&lon=${rider.lon.toFixed(5)}`, {
    headers: { authorization: `Bearer ${rider.token}` },
    tags: { endpoint: "nearby" },
  });
  count(response);
  check(response, { "nearby 200 ok": (r) => r.status === 200 && r.json("status") === "ok" });
}

export function quote() {
  const rider = riders[exec.scenario.iterationInTest % ACTIVE_RIDERS];
  const body = JSON.stringify({
    pickup: { lat: rider.lat, lon: rider.lon },
    dropoff: { lat: rider.lat + 0.02, lon: rider.lon + 0.03 },
    category: "STANDARD",
  });
  const response = http.post(`${BASE}/v1/quotes`, body, {
    headers: { authorization: `Bearer ${rider.token}`, "content-type": "application/json" },
    tags: { endpoint: "quote" },
  });
  count(response);
  check(response, { "quote 201": (r) => r.status === 201 });
}

/**
 * One GPS fix (a driver outside the load window), one nearby search and one quote per second,
 * each with a short timeout, logged as a single line: the outage/recovery timeline of chaos.
 */
export function probe() {
  const driver = drivers[drivers.length - 1];
  const rider = riders[exec.scenario.iterationInTest % ACTIVE_RIDERS];
  const now = Date.now();
  const params = (token, endpoint) => ({
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    tags: { endpoint: `probe_${endpoint}` },
    timeout: "5s",
  });
  const fix = http.post(
    `${BASE}/v1/driver/location/batch`,
    JSON.stringify({
      sessionId: driver.sessionId,
      points: [{ eventId: crypto.randomUUID(), sequence: now, observedAt: new Date(now - 300).toISOString(), latitude: driver.lat, longitude: driver.lon, accuracyM: 8, speedMps: 0, headingDeg: 0 }],
    }),
    params(driver.token, "gps"),
  );
  const near = http.get(`${BASE}/v1/nearby-drivers?lat=${rider.lat.toFixed(5)}&lon=${rider.lon.toFixed(5)}`, params(rider.token, "nearby"));
  const quoted = http.post(
    `${BASE}/v1/quotes`,
    JSON.stringify({ pickup: { lat: rider.lat, lon: rider.lon }, dropoff: { lat: rider.lat + 0.02, lon: rider.lon + 0.03 }, category: "STANDARD" }),
    params(rider.token, "quote"),
  );
  const nearbyStatus = near.status === 200 ? (near.json("status") ?? "?") : near.status;
  const surge = quoted.status === 201 ? (quoted.json("surgeMultiplier") ?? "-") : "-";
  console.log(`probe ${now} ${fix.status} ${near.status}:${nearbyStatus} ${quoted.status} ${surge}`);
}

/** One compact line per endpoint plus totals. */
export function handleSummary(data) {
  const lines = [`profile=${PROFILE} drivers=${ACTIVE_DRIVERS} riders=${ACTIVE_RIDERS}`];
  for (const endpoint of ["gps", "nearby", "quote"]) {
    const duration = data.metrics[`http_req_duration{endpoint:${endpoint}}`];
    const failed = data.metrics[`http_req_failed{endpoint:${endpoint}}`];
    if (!duration) continue;
    const v = duration.values;
    lines.push(
      `${endpoint.padEnd(6)} n=${data.metrics[`http_reqs{endpoint:${endpoint}}`]?.values.count ?? 0} avg=${v.avg.toFixed(1)}ms p50=${v.med.toFixed(1)} p90=${v["p(90)"].toFixed(1)} p95=${v["p(95)"].toFixed(1)} p99=${v["p(99)"].toFixed(1)} max=${v.max.toFixed(1)} failed=${((failed?.values.rate ?? 0) * 100).toFixed(2)}%`,
    );
  }
  const counter = (name) => data.metrics[name]?.values.count ?? 0;
  const reqs = data.metrics.http_reqs.values;
  lines.push(
    `total requests=${reqs.count} rate=${reqs.rate.toFixed(1)}/s 429=${counter("http_429")} 5xx=${counter("http_5xx")} gps_invalid_sent=${counter("gps_invalid_sent")} gps_rejected_fixes=${counter("gps_rejected_fixes")} dropped_iterations=${counter("dropped_iterations")}`,
  );
  return { stdout: `${lines.join("\n")}\n` };
}
