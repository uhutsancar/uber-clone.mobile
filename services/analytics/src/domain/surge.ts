/**
 * Bounded surge policy (docs/spec/06 §7.3), sandbox numbers. Multipliers are
 * integers in thousandths (1250 = x1.25) so every replica computes the same
 * value. A changed parameter set gets a new version; each quote names it.
 *
 *   ratio = (demand + prior) / (supply + prior)
 *   raw   = 1 + alpha * max(0, ratio - 1)
 *   next  = clamp(EMA(previous, raw), 1, cap), at most maxStep per window,
 *           changes smaller than the hysteresis band are ignored.
 */
export interface SurgePolicy {
  version: string;
  alpha: number;
  smoothingPrior: number;
  /** Weight of the new raw value in the EMA (0 < w <= 1). */
  emaWeight: number;
  capMilli: number;
  maxStepMilli: number;
  hysteresisMilli: number;
  /** Closed windows needed before a cell may surge (cold start = 1.0). */
  minWindows: number;
  /** Minimum mean active demand per window (sample size). */
  minDemand: number;
}

export const SANDBOX_SURGE_POLICY: SurgePolicy = {
  version: "surge-sandbox-2026-12-v1",
  alpha: 0.5,
  smoothingPrior: 2,
  emaWeight: 0.5,
  capMilli: 2_500,
  maxStepMilli: 250,
  hysteresisMilli: 50,
  minWindows: 4,
  minDemand: 2,
};

export const BASE_MULTIPLIER_MILLI = 1_000;

export interface WindowCount {
  windowStart: number;
  demand: number;
  supply: number;
}

/** Why a cell has its multiplier: shown on dashboards, never used to price differently per person. */
export type SurgeState = "COLD_START" | "NO_SUPPLY" | "LOW_SAMPLE" | "BALANCED" | "SURGE";

export interface SurgeDecision {
  multiplierMilli: number;
  rawMilli: number;
  state: SurgeState;
  meanDemand: number;
  meanSupply: number;
}

const mean = (values: number[]) => (values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length);

export function computeSurge(previousMilli: number, history: readonly WindowCount[], policy: SurgePolicy): SurgeDecision {
  const meanDemand = mean(history.map((window) => window.demand));
  const meanSupply = mean(history.map((window) => window.supply));
  let state: SurgeState;
  let rawMilli = BASE_MULTIPLIER_MILLI;
  if (history.length < policy.minWindows) state = "COLD_START";
  // A higher price does not create cars: no supply means no-driver/queue, not surge.
  else if (meanSupply === 0) state = "NO_SUPPLY";
  else if (meanDemand < policy.minDemand) state = "LOW_SAMPLE";
  else {
    const ratio = (meanDemand + policy.smoothingPrior) / (meanSupply + policy.smoothingPrior);
    rawMilli = Math.round(1_000 * (1 + policy.alpha * Math.max(0, ratio - 1)));
    state = "BALANCED";
  }

  const previous = Math.min(Math.max(previousMilli, BASE_MULTIPLIER_MILLI), policy.capMilli);
  const target = Math.min(rawMilli, policy.capMilli);
  const smoothed = Math.round(previous + policy.emaWeight * (target - previous));
  let next = previous + Math.max(-policy.maxStepMilli, Math.min(policy.maxStepMilli, smoothed - previous));
  if (Math.abs(next - previous) < policy.hysteresisMilli) {
    // Inside the band: keep the price stable, but let a small residue settle back to base.
    next = target === BASE_MULTIPLIER_MILLI && next - BASE_MULTIPLIER_MILLI < policy.hysteresisMilli ? BASE_MULTIPLIER_MILLI : previous;
  }
  next = Math.min(Math.max(next, BASE_MULTIPLIER_MILLI), policy.capMilli);
  if (state === "BALANCED" && next > BASE_MULTIPLIER_MILLI) state = "SURGE";
  return { multiplierMilli: next, rawMilli, state, meanDemand, meanSupply };
}
