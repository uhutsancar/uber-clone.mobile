/*
 * Pure candidate ranking (docs/spec/05b §6.1 step 6). Lower cost is better:
 *   0.65 * etaNorm + 0.15 * distanceNorm + 0.10 * idlePenalty + 0.10 * reliabilityPenalty
 * Every term is clamped to [0, 1]. Only operational signals are used (no
 * personal or protected attributes). Ties: longer idle first, then driver id.
 */

export interface ScoringWeights {
  eta: number;
  distance: number;
  idle: number;
  reliability: number;
}

export interface ScoringScale {
  /** ETA (s) that counts as the worst. */
  etaCapSec: number;
  /** Distance (m) that counts as the worst. */
  distanceCapM: number;
  /** Idle time (s) after which the fairness penalty is zero. */
  idleCapSec: number;
  /** Location age (s) that counts as the least reliable (the matching freshness). */
  freshSec: number;
}

export const DEFAULT_WEIGHTS: ScoringWeights = { eta: 0.65, distance: 0.15, idle: 0.1, reliability: 0.1 };

export interface CandidateSignals {
  driverId: string;
  /** Route-matrix pickup ETA; null when the provider had no answer for this driver. */
  etaSec: number | null;
  /** Route distance when known, else great-circle distance. */
  distanceM: number;
  idleSec: number;
  locationAgeSec: number;
}

export interface RankedCandidate extends CandidateSignals {
  cost: number;
}

const clamp01 = (value: number) => (Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 1);

export function costOf(candidate: CandidateSignals, scale: ScoringScale, weights: ScoringWeights = DEFAULT_WEIGHTS): number {
  const eta = candidate.etaSec === null ? 1 : clamp01(candidate.etaSec / scale.etaCapSec);
  const distance = clamp01(candidate.distanceM / scale.distanceCapM);
  const idle = 1 - clamp01(candidate.idleSec / scale.idleCapSec);
  const reliability = clamp01(candidate.locationAgeSec / scale.freshSec);
  return weights.eta * eta + weights.distance * distance + weights.idle * idle + weights.reliability * reliability;
}

/** Stable order: cost ascending, then longer idle, then driver id (so equal inputs always rank the same). */
export function rankCandidates(candidates: CandidateSignals[], scale: ScoringScale, weights: ScoringWeights = DEFAULT_WEIGHTS): RankedCandidate[] {
  return candidates
    .map((candidate) => ({ ...candidate, cost: costOf(candidate, scale, weights) }))
    .sort((a, b) => a.cost - b.cost || b.idleSec - a.idleSec || (a.driverId < b.driverId ? -1 : a.driverId > b.driverId ? 1 : 0));
}
