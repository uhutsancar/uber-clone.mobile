import { SURGE_HEALTH_KEY } from "@uber-clone/service-kit";
import type { ChainableCommander, Redis } from "ioredis";

import type { DemandState, DriverState } from "./domain/windows.ts";

/*
 * Analytics state in Redis (AOF-persisted): the Kafka offsets of a batch are
 * committed only after its writes, so a restart resumes from durable state.
 * Every key carries the {an} hash tag, so each script runs on one cluster slot.
 * Updates are idempotent: a fix moves a driver forward only by event time,
 * fleet snapshots by aggregate version, and ride/fleet events are applied once
 * per event id (a replayed or redelivered event is reported as a duplicate).
 */
export const KEYS = {
  drivers: "{an}:drv",
  demand: "{an}:dem",
  rideDriver: "{an}:rdrv",
  history: "{an}:hist",
  health: SURGE_HEALTH_KEY,
  closed: "{an}:closed",
  epoch: "{an}:epoch",
  /** "<group>:<partition>" -> next offset applied while a rebuild runs (see rebuild.ts). */
  rebuild: "{an}:rebuild",
  lock: (windowStart: number) => `{an}:lock:${windowStart}`,
  seen: (purpose: "fleet" | "hold" | "demand", eventId: string) => `{an}:seen:${purpose}:${eventId}`,
  /** cellKey = "<category>|<cell>", the same key as service-kit surgeKey(category, cell). */
  surge: (cellKey: string) => `{an}:surge:${cellKey}`,
} as const;

/** Event ids are remembered for a day: far longer than any redelivery or replay window. */
export const SEEN_TTL_SECONDS = 86_400;

const DECODE = `
local function load(h, id)
  local raw = redis.call('HGET', h, id)
  if raw then return cjson.decode(raw) end
  return {}
end
local function store(h, id, d) redis.call('HSET', h, id, cjson.encode(d)) end
`;

// KEYS: drivers. ARGV: driverId, cell, region, fixAt, mocked. Moves forward by event time only.
const FIX = `${DECODE}
local d = load(KEYS[1], ARGV[1])
local at = tonumber(ARGV[4])
if d.f and d.f >= at then return 0 end
d.c = ARGV[2]; d.r = ARGV[3]; d.f = at; d.m = tonumber(ARGV[5])
store(KEYS[1], ARGV[1], d)
return 1
`;

// KEYS: drivers, seen. ARGV: driverId, online(0/1), version, at, category, ttl.
const FLEET = `${DECODE}
if not redis.call('SET', KEYS[2], '1', 'NX', 'EX', tonumber(ARGV[6])) then return -1 end
local d = load(KEYS[1], ARGV[1])
local version = tonumber(ARGV[3])
if d.ov and d.ov >= version then return 0 end
local online = tonumber(ARGV[2])
if d.o ~= online then d.oa = tonumber(ARGV[4]) end
d.o = online; d.ov = version
if ARGV[5] ~= '' then d.k = ARGV[5] end
store(KEYS[1], ARGV[1], d)
return 1
`;

// KEYS: drivers, rideDriver, seen. ARGV: rideId, driverId or '', hold(1/0), rideVersion, at, ttl, terminal(1/0).
const HOLD = `${DECODE}
if not redis.call('SET', KEYS[3], '1', 'NX', 'EX', tonumber(ARGV[6])) then return -1 end
local driver = ARGV[2]
if driver == '' then driver = redis.call('HGET', KEYS[2], ARGV[1]) end
if ARGV[7] == '1' then redis.call('HDEL', KEYS[2], ARGV[1]) end
if not driver then return 0 end
local d = load(KEYS[1], driver)
local holds = d.h or {}
local wasBusy = next(holds) ~= nil
local version = tonumber(ARGV[4])
if ARGV[3] == '1' then
  if not holds[ARGV[1]] or holds[ARGV[1]] < version then holds[ARGV[1]] = version end
  if ARGV[7] ~= '1' then redis.call('HSET', KEYS[2], ARGV[1], driver) end
elseif holds[ARGV[1]] and holds[ARGV[1]] <= version then
  holds[ARGV[1]] = nil
end
local busy = next(holds) ~= nil
if busy ~= wasBusy then d.ba = tonumber(ARGV[5]) end
if busy then d.h = holds else d.h = nil end
store(KEYS[1], driver, d)
return 1
`;

// KEYS: demand, seen. ARGV: rideId, kind(req/end), at, cell, region, category, ttl. Earliest times win.
const DEMAND = `${DECODE}
if not redis.call('SET', KEYS[2], '1', 'NX', 'EX', tonumber(ARGV[7])) then return -1 end
local r = load(KEYS[1], ARGV[1])
local at = tonumber(ARGV[3])
if ARGV[2] == 'req' then
  if not r.q or at < r.q then r.q = at end
  r.c = ARGV[4]; r.r = ARGV[5]; r.k = ARGV[6]
elseif not r.e or at < r.e then
  r.e = at
end
store(KEYS[1], ARGV[1], r)
return 1
`;

// KEYS: hash. ARGV: cutoff, ids... Deletes entries whose every timestamp is older than the cutoff.
const PRUNE = `
local removed = 0
local cutoff = tonumber(ARGV[1])
for i = 2, #ARGV do
  local raw = redis.call('HGET', KEYS[1], ARGV[i])
  if raw then
    local v = cjson.decode(raw)
    local newest = math.max(v.f or 0, v.oa or 0, v.ba or 0, v.q or 0, v.e or 0)
    if newest < cutoff and (v.h == nil or next(v.h) == nil) then
      redis.call('HDEL', KEYS[1], ARGV[i]); removed = removed + 1
    end
  end
end
return removed
`;

const SCRIPTS = {
  anFix: { lua: FIX, keys: 1 },
  anFleet: { lua: FLEET, keys: 2 },
  anHold: { lua: HOLD, keys: 3 },
  anDemand: { lua: DEMAND, keys: 2 },
  anPrune: { lua: PRUNE, keys: 1 },
} as const;

type ScriptName = keyof typeof SCRIPTS;

export function defineAnalyticsScripts(redis: Redis) {
  for (const [name, script] of Object.entries(SCRIPTS)) redis.defineCommand(name, { numberOfKeys: script.keys, lua: script.lua });
}

/** Queues a script on a pipeline (EVALSHA, loaded on first use). */
export function queue(pipeline: ChainableCommander, name: ScriptName, keys: string[], args: (string | number)[]): ChainableCommander {
  if (keys.length !== SCRIPTS[name].keys) throw new Error(`${name} takes ${SCRIPTS[name].keys} keys`);
  return (pipeline as unknown as Record<ScriptName, (...a: (string | number)[]) => ChainableCommander>)[name](...keys, ...args);
}

/** Reads a whole state hash in bounded pages (HSCAN), never one huge reply. */
export async function scanHash<T extends DriverState | DemandState>(redis: Redis, key: string): Promise<Map<string, T>> {
  const entries = new Map<string, T>();
  let cursor = "0";
  do {
    const [next, page] = await redis.hscan(key, cursor, "COUNT", 2_000);
    for (let i = 0; i < page.length; i += 2) entries.set(page[i]!, JSON.parse(page[i + 1]!) as T);
    cursor = next;
  } while (cursor !== "0");
  return entries;
}

/** Pipeline results: throws the first command error (the batch is then retried as a whole). */
export function results(replies: [Error | null, unknown][] | null): unknown[] {
  if (!replies) throw new Error("redis pipeline was discarded");
  return replies.map(([error, value]) => {
    if (error) throw error;
    return value;
  });
}
