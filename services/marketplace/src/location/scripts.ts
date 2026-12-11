import type { ChainableCommander, Redis } from "ioredis";

/*
 * Atomic per-driver updates of the live index (docs/spec/05a §5.2). Every
 * script touches the keys of one shard only (KEYS: driver hash, GEO set,
 * freshness ZSET, supply HASH, all with the shard's hash tag), so each runs
 * as one unit on one cluster slot. Ordering rules:
 * - presence fields (online, eligibility, busy, session) move forward by the
 *   PostgreSQL projection's presence_version (`pv`);
 * - position fields move forward by (session generation, sequence);
 * - availability is recomputed from both after every write, so a GPS fix never
 *   makes a busy, offline or flagged driver available again.
 */

// Recomputes whether the driver is matchable and keeps GEO + H3 supply in step.
const REINDEX = `
local function reindex(h, geo, supply, id, now, freshMs, matchAcc)
  local v = redis.call('HMGET', h, 'online', 'eligible', 'busy', 'risk', 'cat', 'gen', 'lgen', 'rcv', 'acc', 'idx', 'flat', 'flon', 'h3', 'incell')
  local available = v[1] == '1' and v[2] == '1' and (not v[3] or v[3] == '') and (not v[4] or v[4] == '')
    and v[5] and v[5] ~= '' and v[6] and v[7] == v[6] and v[8] and tonumber(v[8]) >= now - freshMs
    and v[9] and tonumber(v[9]) <= matchAcc and v[10] == '1' and v[11] and v[12] and v[13]
  local newcell = ''
  if available then
    redis.call('GEOADD', geo, v[12], v[11], id)
    newcell = v[5] .. '|' .. v[13]
  else
    redis.call('ZREM', geo, id)
  end
  local incell = v[14] or ''
  if newcell ~= incell then
    if incell ~= '' and redis.call('HINCRBY', supply, incell, -1) <= 0 then redis.call('HDEL', supply, incell) end
    if newcell ~= '' then redis.call('HINCRBY', supply, newcell, 1) end
    redis.call('HSET', h, 'incell', newcell)
  end
  if available then return 1 end
  return 0
end
`;

const HAVERSINE = `
local function haversine(lat1, lon1, lat2, lon2)
  local r = math.pi / 180
  local dlat = (lat2 - lat1) * r
  local dlon = (lon2 - lon1) * r
  local a = math.sin(dlat / 2) ^ 2 + math.cos(lat1 * r) * math.cos(lat2 * r) * math.sin(dlon / 2) ^ 2
  if a > 1 then a = 1 end
  if a < 0 then a = 0 end
  return 2 * 6371008.8 * math.asin(math.sqrt(a))
end
`;

/**
 * One GPS fix. Returns {status, risk, newRisk, snapshotDue, available} where
 * status is applied | stale | session_mismatch | need_presence.
 * ARGV: id, sid, gen, seq, lat, lon, acc, obs, rcv, h3, s2, spd, hdg, mocked,
 * indexable, ttl, maxSpeed, matchAcc, snapshotEveryMs, noise, now, freshMs.
 */
const GPS = `${REINDEX}${HAVERSINE}
local h = KEYS[1]
local p = redis.call('HMGET', h, 'pv', 'sid', 'gen', 'lgen', 'seq', 'lat', 'lon', 'obs', 'flat', 'flon', 'var', 'risk', 'snap', 'acc')
if not p[1] then return {'need_presence'} end
local gen = tonumber(ARGV[3])
local pgen = tonumber(p[3])
if gen > pgen then return {'need_presence'} end
if gen < pgen or ARGV[2] ~= p[2] then return {'session_mismatch'} end
local seq = tonumber(ARGV[4])
local same = p[4] and tonumber(p[4]) == gen
if same and p[5] and tonumber(p[5]) >= seq then return {'stale'} end
local lat = tonumber(ARGV[5])
local lon = tonumber(ARGV[6])
local acc = math.max(tonumber(ARGV[7]), 1)
local obs = tonumber(ARGV[8])
local matchAcc = tonumber(ARGV[18])
local risk = ''
if same and p[12] then risk = p[12] end
local newRisk = ''
local flat, flon, var = lat, lon, acc * acc
if same and p[6] and p[8] then
  local plat, plon, pobs = tonumber(p[6]), tonumber(p[7]), tonumber(p[8])
  local pacc = math.max(tonumber(p[14] or '1'), 1)
  local dt = (obs - pobs) / 1000
  -- Distance beyond both accuracy radii, over at least one second.
  local moved = haversine(plat, plon, lat, lon) - pacc - acc
  if acc <= matchAcc and pacc <= matchAcc and moved > 200 and moved / math.max(dt, 1) > tonumber(ARGV[17]) then
    if risk == '' then
      risk = 'impossible_jump'
      newRisk = risk
    end
  elseif dt > 0 and p[9] and p[10] and p[11] and math.abs(lon - tonumber(p[10])) < 180 then
    -- Kalman step: variance grows with time (process noise), shrinks with each fix.
    local q = tonumber(ARGV[20])
    local v = tonumber(p[11]) + dt * q * q
    local k = v / (v + acc * acc)
    flat = tonumber(p[9]) + k * (lat - tonumber(p[9]))
    flon = tonumber(p[10]) + k * (lon - tonumber(p[10]))
    var = (1 - k) * v
  end
end
if ARGV[14] == '1' and risk == '' then
  risk = 'mock_provider'
  newRisk = risk
end
redis.call('HSET', h, 'lgen', ARGV[3], 'seq', ARGV[4], 'lat', ARGV[5], 'lon', ARGV[6], 'acc', ARGV[7], 'obs', ARGV[8],
  'rcv', ARGV[9], 'h3', ARGV[10], 's2', ARGV[11], 'spd', ARGV[12], 'hdg', ARGV[13], 'idx', ARGV[15],
  'flat', string.format('%.7f', flat), 'flon', string.format('%.7f', flon), 'var', string.format('%.3f', var), 'risk', risk)
redis.call('ZADD', KEYS[3], ARGV[9], ARGV[1])
local available = reindex(h, KEYS[2], KEYS[4], ARGV[1], tonumber(ARGV[21]), tonumber(ARGV[22]), matchAcc)
redis.call('EXPIRE', h, ARGV[16])
local due = 0
if not same or not p[13] or newRisk ~= '' or tonumber(ARGV[9]) - tonumber(p[13]) >= tonumber(ARGV[19]) then
  redis.call('HSET', h, 'snap', ARGV[9])
  due = 1
end
return {'applied', risk, newRisk, due, available}
`;

/**
 * Presence from the PostgreSQL projection. mode "update" changes an existing
 * hash only; "hydrate" also creates it (after need_presence or a rebuild) and
 * may carry the latest durable snapshot.
 * ARGV: id, pv, online, eligible, busy, sid, gen, cat, idleMs, mode, ttl, now,
 * freshMs, matchAcc, risk, hasSnapshot, lgen, seq, lat, lon, acc, obs, rcv, h3, s2, idx.
 * Returns absent | stale | available | unavailable.
 */
const PRESENCE = `${REINDEX}
local h = KEYS[1]
local cur = redis.call('HMGET', h, 'pv', 'gen', 'lgen', 'seq')
if ARGV[10] == 'update' and not cur[1] then return 'absent' end
if cur[1] and tonumber(cur[1]) >= tonumber(ARGV[2]) then return 'stale' end
redis.call('HSET', h, 'pv', ARGV[2], 'online', ARGV[3], 'eligible', ARGV[4], 'busy', ARGV[5], 'sid', ARGV[6], 'gen', ARGV[7], 'cat', ARGV[8], 'idle', ARGV[9])
if not cur[2] or cur[2] ~= ARGV[7] then redis.call('HSET', h, 'risk', '') end
if ARGV[10] == 'hydrate' then
  if ARGV[15] ~= '' then redis.call('HSET', h, 'risk', ARGV[15]) end
  if ARGV[16] == '1' then
    local lgen, seq = tonumber(ARGV[17]), tonumber(ARGV[18])
    if not cur[3] or lgen > tonumber(cur[3]) or (lgen == tonumber(cur[3]) and seq > tonumber(cur[4])) then
      local acc = math.max(tonumber(ARGV[21]), 1)
      redis.call('HSET', h, 'lgen', ARGV[17], 'seq', ARGV[18], 'lat', ARGV[19], 'lon', ARGV[20], 'acc', ARGV[21], 'obs', ARGV[22],
        'rcv', ARGV[23], 'h3', ARGV[24], 's2', ARGV[25], 'idx', ARGV[26], 'flat', ARGV[19], 'flon', ARGV[20],
        'var', string.format('%.3f', acc * acc), 'snap', ARGV[23])
      redis.call('ZADD', KEYS[3], ARGV[23], ARGV[1])
    end
  end
end
local available = reindex(h, KEYS[2], KEYS[4], ARGV[1], tonumber(ARGV[12]), tonumber(ARGV[13]), tonumber(ARGV[14]))
redis.call('EXPIRE', h, ARGV[11])
if available == 1 then return 'available' end
return 'unavailable'
`;

/**
 * Takes a driver out of the index (janitor: only if still stale at `cutoff`;
 * region move: unconditionally, deleting the hash). ARGV: id, cutoff ('' = always), delete.
 */
const LEAVE = `
if ARGV[2] ~= '' then
  local score = redis.call('ZSCORE', KEYS[3], ARGV[1])
  if score and tonumber(score) > tonumber(ARGV[2]) then return 0 end
end
redis.call('ZREM', KEYS[2], ARGV[1])
redis.call('ZREM', KEYS[3], ARGV[1])
local incell = redis.call('HGET', KEYS[1], 'incell')
if incell and incell ~= '' then
  if redis.call('HINCRBY', KEYS[4], incell, -1) <= 0 then redis.call('HDEL', KEYS[4], incell) end
  redis.call('HSET', KEYS[1], 'incell', '')
end
if ARGV[3] == '1' then redis.call('DEL', KEYS[1]) end
return 1
`;

/** Raises the ingestion high-water mark only forward. KEYS: hwm. ARGV: gen, seq, ttl. */
const HIGH_WATER = `
local cur = redis.call('HMGET', KEYS[1], 'gen', 'seq')
local g, s = tonumber(ARGV[1]), tonumber(ARGV[2])
if cur[1] and (tonumber(cur[1]) > g or (tonumber(cur[1]) == g and tonumber(cur[2]) >= s)) then return 0 end
redis.call('HSET', KEYS[1], 'gen', ARGV[1], 'seq', ARGV[2])
redis.call('EXPIRE', KEYS[1], ARGV[3])
return 1
`;

/** Deletes a key only if it still holds the caller's token (lock release). KEYS: key. ARGV: token. */
const COMPARE_AND_DELETE = `
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0
`;

const SCRIPTS = {
  mktGps: { lua: GPS, keys: 4 },
  mktPresence: { lua: PRESENCE, keys: 4 },
  mktLeave: { lua: LEAVE, keys: 4 },
  mktHighWater: { lua: HIGH_WATER, keys: 1 },
  mktCompareDelete: { lua: COMPARE_AND_DELETE, keys: 1 },
} as const;

export type ScriptName = keyof typeof SCRIPTS;

/** Registers the scripts (EVALSHA with automatic load, also inside pipelines). */
export function defineScripts(redis: Redis) {
  for (const [name, script] of Object.entries(SCRIPTS)) {
    redis.defineCommand(name, { numberOfKeys: script.keys, lua: script.lua });
  }
}

type Invoker = (...args: (string | number)[]) => unknown;

/** Runs a script on the client (a promise) or queues it on a pipeline. */
export function runScript(target: Redis, name: ScriptName, keys: string[], args: (string | number)[]): Promise<unknown>;
export function runScript(target: ChainableCommander, name: ScriptName, keys: string[], args: (string | number)[]): ChainableCommander;
export function runScript(target: Redis | ChainableCommander, name: ScriptName, keys: string[], args: (string | number)[]) {
  if (keys.length !== SCRIPTS[name].keys) throw new Error(`${name} takes ${SCRIPTS[name].keys} keys`);
  const invoke = (target as unknown as Record<ScriptName, Invoker>)[name];
  return invoke.call(target, ...keys, ...args);
}
